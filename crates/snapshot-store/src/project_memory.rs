//! Explicitly confirmed project knowledge. No provider or synchronization jobs write here.

use serde::Serialize;
use sqlx::{FromRow, SqliteConnection};

use crate::{LocalSnapshotStore, SnapshotStoreError};

#[derive(Debug, FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMemoryEntry {
    pub id: String,
    #[serde(skip)]
    pub repository_id: String,
    pub kind: String,
    pub text: String,
    pub scope_path: String,
    pub tags: String,
    pub source_session_id: String,
    pub source_available: bool,
    pub status: String,
    pub supersedes_id: Option<String>,
    pub confirmed_at: i64,
}

pub(crate) async fn ensure_tables(conn: &mut SqliteConnection) -> Result<(), SnapshotStoreError> {
    sqlx::raw_sql("CREATE TABLE IF NOT EXISTS local_project_memory (
        id TEXT NOT NULL PRIMARY KEY, repository_id TEXT NOT NULL, kind TEXT NOT NULL,
        text TEXT NOT NULL, scope_path TEXT NOT NULL, tags TEXT NOT NULL, source_session_id TEXT NOT NULL,
        confirmed_at INTEGER NOT NULL, supersedes_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('active', 'superseded', 'revoked'))
    );
    CREATE INDEX IF NOT EXISTS local_project_memory_scope ON local_project_memory(repository_id, status, scope_path);")
        .execute(conn)
        .await?;
    Ok(())
}

impl LocalSnapshotStore {
    /// Reads confirmed entries including inactive history when requested.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the records cannot be read.
    pub async fn list_project_memory(
        &self,
        repository_id: &str,
        active_only: bool,
    ) -> Result<Vec<ProjectMemoryEntry>, SnapshotStoreError> {
        Ok(sqlx::query_as("SELECT memory.*, source.local_session_id IS NOT NULL AS source_available
          FROM local_project_memory AS memory LEFT JOIN local_agent_sessions AS source
            ON source.local_session_id=memory.source_session_id AND source.repository_id=memory.repository_id AND source.state<>2
          WHERE memory.repository_id=? AND (?=0 OR (memory.status='active' AND source.local_session_id IS NOT NULL))
          ORDER BY memory.confirmed_at DESC, memory.id")
            .bind(repository_id).bind(active_only).fetch_all(&self.pool).await?)
    }

    /// Confirms one decision and, for a revision, preserves the replaced record.
    ///
    /// # Errors
    /// Returns a conflict if the previous record changed or if the active memory budget is full.
    pub async fn insert_project_memory(
        &self,
        entry: &ProjectMemoryEntry,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        // A session may be deleted between the command's lookup and this write.
        let available: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM local_agent_sessions
             WHERE repository_id=? AND local_session_id=? AND state<>2)",
        )
        .bind(&entry.repository_id)
        .bind(&entry.source_session_id)
        .fetch_one(&mut *tx)
        .await?;
        if !available {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "The source conversation is unavailable in this project.".into(),
            ));
        }
        if let Some(id) = &entry.supersedes_id {
            let result = sqlx::query("UPDATE local_project_memory SET status='superseded' WHERE repository_id=? AND id=? AND status='active'")
                .bind(&entry.repository_id).bind(id).execute(&mut *tx).await?;
            if result.rows_affected() != 1 {
                return Err(SnapshotStoreError::KnowledgeConflict(
                    "The earlier project decision is no longer active.".into(),
                ));
            }
        }
        let (count, bytes): (i64, i64) = sqlx::query_as("SELECT COUNT(*), COALESCE(SUM(length(CAST(text AS BLOB))), 0) FROM local_project_memory WHERE repository_id=? AND status='active'")
            .bind(&entry.repository_id).fetch_one(&mut *tx).await?;
        if count >= 40
            || usize::try_from(bytes)
                .unwrap_or(usize::MAX)
                .saturating_add(entry.text.len())
                > 6_144
        {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "Project memory is full. Revise or revoke an active entry first.".into(),
            ));
        }
        sqlx::query("INSERT INTO local_project_memory (id, repository_id, kind, text, scope_path, tags, source_session_id, confirmed_at, supersedes_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')")
            .bind(&entry.id).bind(&entry.repository_id).bind(&entry.kind).bind(&entry.text)
            .bind(&entry.scope_path).bind(&entry.tags).bind(&entry.source_session_id)
            .bind(entry.confirmed_at).bind(&entry.supersedes_id).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Revokes an entry immediately without dropping its audit history.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the entry cannot be updated.
    pub async fn revoke_project_memory(
        &self,
        repository_id: &str,
        id: &str,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query("UPDATE local_project_memory SET status='revoked' WHERE repository_id=? AND id=? AND status='active'")
            .bind(repository_id).bind(id).execute(&self.pool).await?;
        Ok(())
    }
}
