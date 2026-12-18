//! Device-local handoff records. These tables are outside the workspace record sync path.

use serde::Serialize;
use sqlx::{FromRow, SqliteConnection};

use crate::{LocalSnapshotStore, SnapshotStoreError, local_agent_sessions::LocalAgentSession};

#[derive(Debug, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentHandoff {
    pub id: String,
    #[serde(skip)]
    pub repository_id: String,
    pub source_session_id: String,
    pub target_session_id: Option<String>,
    pub target_engine: String,
    pub task_id: String,
    pub task_revision: i64,
    #[serde(skip)]
    pub task_repo_key: String,
    pub read_only: bool,
    #[serde(skip)]
    pub worktree_id: String,
    pub head_commit: Option<String>,
    pub fingerprint: String,
    pub schema_version: i64,
    pub content: String,
    #[serde(skip)]
    pub memory_ids: String,
    #[serde(skip)]
    pub checkpoint_signature: String,
    #[sqlx(skip)]
    pub memory_revoked: bool,
    pub state: String,
    pub created_at: i64,
}

pub(crate) async fn ensure_tables(conn: &mut SqliteConnection) -> Result<(), SnapshotStoreError> {
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS local_agent_handoffs (
            id TEXT PRIMARY KEY NOT NULL, repository_id TEXT NOT NULL,
            source_session_id TEXT NOT NULL, target_session_id TEXT UNIQUE,
            target_engine TEXT NOT NULL, task_id TEXT NOT NULL, task_revision INTEGER NOT NULL,
            task_repo_key TEXT NOT NULL, read_only INTEGER NOT NULL,
            worktree_id TEXT NOT NULL, head_commit TEXT, fingerprint TEXT NOT NULL,
            schema_version INTEGER NOT NULL, content TEXT NOT NULL,
            memory_ids TEXT NOT NULL, checkpoint_signature TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('draft', 'uncertain', 'acknowledged')),
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS local_agent_handoffs_source
          ON local_agent_handoffs(repository_id, source_session_id, created_at DESC);",
    )
    .execute(conn)
    .await?;
    Ok(())
}

impl LocalSnapshotStore {
    /// Finds the immutable delivery associated with this target conversation.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the binding cannot be read.
    pub async fn target_agent_handoff(
        &self,
        repository_id: &str,
        target_id: &str,
    ) -> Result<Option<LocalAgentHandoff>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT * FROM local_agent_handoffs WHERE repository_id=? AND target_session_id=?",
        )
        .bind(repository_id)
        .bind(target_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Looks up the handoff policy for a provider session even when the caller omits its local binding.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the policy cannot be read.
    pub async fn provider_agent_handoff(
        &self,
        engine: &str,
        profile: &str,
        provider_id: &str,
    ) -> Result<Option<LocalAgentHandoff>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT h.* FROM local_agent_sessions s JOIN local_agent_handoffs h
             ON h.target_session_id=s.local_session_id AND h.repository_id=s.repository_id
             WHERE s.engine=? AND s.profile=? AND s.provider_session_id=?",
        )
        .bind(engine)
        .bind(profile)
        .bind(provider_id)
        .fetch_optional(&self.pool)
        .await?)
    }
    /// Saves a reviewed snapshot before launching any agent.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the snapshot cannot be saved.
    pub async fn insert_agent_handoff(
        &self,
        handoff: &LocalAgentHandoff,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query("INSERT INTO local_agent_handoffs (id, repository_id, source_session_id, target_engine, task_id, task_revision, task_repo_key, read_only, worktree_id, head_commit, fingerprint, schema_version, content, memory_ids, checkpoint_signature, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)")
            .bind(&handoff.id).bind(&handoff.repository_id).bind(&handoff.source_session_id)
            .bind(&handoff.target_engine).bind(&handoff.task_id).bind(handoff.task_revision)
            .bind(&handoff.task_repo_key).bind(handoff.read_only)
            .bind(&handoff.worktree_id).bind(&handoff.head_commit).bind(&handoff.fingerprint)
            .bind(handoff.schema_version).bind(&handoff.content).bind(&handoff.memory_ids)
            .bind(&handoff.checkpoint_signature).bind(handoff.created_at)
            .execute(&self.pool).await?;
        Ok(())
    }

    /// Loads a snapshot only in the repository that owns it.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the snapshot cannot be read.
    pub async fn agent_handoff(
        &self,
        repository_id: &str,
        id: &str,
    ) -> Result<Option<LocalAgentHandoff>, SnapshotStoreError> {
        Ok(
            sqlx::query_as("SELECT * FROM local_agent_handoffs WHERE repository_id=? AND id=?")
                .bind(repository_id)
                .bind(id)
                .fetch_optional(&self.pool)
                .await?,
        )
    }

    /// Returns the latest handoff from a source, or the handoff that created a target.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the associated handoff cannot be read.
    pub async fn session_agent_handoff(
        &self,
        repository_id: &str,
        session_id: &str,
    ) -> Result<Option<LocalAgentHandoff>, SnapshotStoreError> {
        Ok(sqlx::query_as("SELECT * FROM local_agent_handoffs WHERE repository_id=? AND (source_session_id=? OR target_session_id=?) ORDER BY (target_session_id IS ?) DESC, created_at DESC, id DESC LIMIT 1")
            .bind(repository_id).bind(session_id).bind(session_id).bind(session_id).fetch_optional(&self.pool).await?)
    }

    /// Links a blank target session once. A repeated confirmation reads the same target.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the target session and its binding cannot be saved together.
    pub async fn bind_agent_handoff_target(
        &self,
        handoff: &LocalAgentHandoff,
        target: &LocalAgentSession,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query("UPDATE local_agent_handoffs SET target_session_id=? WHERE id=? AND repository_id=? AND state='draft' AND target_session_id IS NULL")
            .bind(&target.local_session_id).bind(&handoff.id).bind(&handoff.repository_id)
            .execute(&mut *tx).await?;
        if result.rows_affected() == 0 {
            return Ok(false);
        }
        sqlx::query("INSERT INTO local_agent_sessions (local_session_id, repository_id, engine, profile, source, title, cwd, worktree_path, worktree_id, branch, role_id, task_id, updated_at, state) VALUES (?, ?, ?, ?, 'nodal', ?, ?, ?, ?, ?, ?, ?, ?, 0)")
            .bind(&target.local_session_id).bind(&target.repository_id).bind(&target.engine).bind(&target.profile)
            .bind(&target.title).bind(&target.cwd).bind(&target.worktree_path).bind(&target.worktree_id)
            .bind(&target.branch).bind(&target.role_id).bind(&target.task_id).bind(target.updated_at)
            .execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(true)
    }

    /// Reserves the send immediately before starting the CLI. A crash leaves it eligible for inspection.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the delivery state cannot be changed.
    pub async fn claim_agent_handoff(
        &self,
        handoff: &LocalAgentHandoff,
        target: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let result = sqlx::query(
            "UPDATE local_agent_handoffs SET state='uncertain'
             WHERE id=? AND repository_id=? AND target_session_id=? AND state='draft'
               AND NOT EXISTS (
                 SELECT 1 FROM json_each(local_agent_handoffs.memory_ids) AS entry
                 WHERE NOT EXISTS (
                   SELECT 1 FROM local_project_memory AS m
                   LEFT JOIN local_project_memory_sources AS ms
                     ON ms.memory_id = m.id AND ms.repository_id = m.repository_id
                   LEFT JOIN local_agent_sessions AS source
                     ON source.local_session_id = m.source_session_id
                     AND source.repository_id = m.repository_id
                     AND source.state <> 2
                   WHERE m.id = entry.value
                     AND m.repository_id = local_agent_handoffs.repository_id
                     AND m.status = 'active'
                     AND COALESCE(ms.origin_kind, 'user_decision') <> 'model_suggestion'
                     AND COALESCE(ms.verification_status, 'verified') = 'verified'
                     AND (
                       COALESCE(ms.source_kind, 'session') <> 'session'
                       OR source.local_session_id IS NOT NULL
                     )
                 )
               )",
        )
        .bind(&handoff.id)
        .bind(&handoff.repository_id)
        .bind(target)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// Restores a draft after the process launcher confirmed that it could not start the CLI.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the reservation cannot be released.
    pub async fn release_unlaunched_handoff(
        &self,
        handoff: &LocalAgentHandoff,
        target: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let result = sqlx::query(
            "UPDATE local_agent_handoffs SET state='draft'
             WHERE id=? AND repository_id=? AND target_session_id=? AND state='uncertain'",
        )
        .bind(&handoff.id)
        .bind(&handoff.repository_id)
        .bind(target)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// Reports whether the snapshot includes a superseded or revoked decision.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the referenced decisions cannot be checked.
    pub async fn handoff_has_revoked_memory(
        &self,
        handoff: &LocalAgentHandoff,
    ) -> Result<bool, SnapshotStoreError> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS (
               SELECT 1 FROM json_each(?) AS entry
               WHERE NOT EXISTS (
                 SELECT 1 FROM local_project_memory AS m
                 LEFT JOIN local_project_memory_sources AS ms
                   ON ms.memory_id = m.id AND ms.repository_id = m.repository_id
                 LEFT JOIN local_agent_sessions AS source
                   ON source.local_session_id = m.source_session_id
                   AND source.repository_id = m.repository_id
                   AND source.state <> 2
                 WHERE m.id = entry.value
                   AND m.repository_id = ?
                   AND m.status = 'active'
                   AND COALESCE(ms.origin_kind, 'user_decision') <> 'model_suggestion'
                   AND COALESCE(ms.verification_status, 'verified') = 'verified'
                   AND (
                     COALESCE(ms.source_kind, 'session') <> 'session'
                     OR source.local_session_id IS NOT NULL
                   )
               )
             )",
        )
        .bind(&handoff.memory_ids)
        .bind(&handoff.repository_id)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Records that the provider reported a completed turn.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the receipt cannot be saved.
    pub async fn acknowledge_agent_handoff(
        &self,
        handoff: &LocalAgentHandoff,
        provider_id: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let result = sqlx::query(
            "UPDATE local_agent_handoffs SET state='acknowledged'
             WHERE id=? AND repository_id=? AND state='uncertain'
               AND EXISTS (SELECT 1 FROM local_agent_sessions s
                 WHERE s.local_session_id=local_agent_handoffs.target_session_id
                   AND s.repository_id=local_agent_handoffs.repository_id AND s.provider_session_id=?)",
        )
        .bind(&handoff.id)
        .bind(&handoff.repository_id)
        .bind(provider_id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{local_agent_sessions::LocalAgentSessionState, project_memory::ProjectMemoryEntry};

    fn pack(id: &str, memory_ids: &str) -> LocalAgentHandoff {
        LocalAgentHandoff {
            id: id.into(),
            repository_id: "repo".into(),
            source_session_id: "source".into(),
            target_session_id: None,
            target_engine: "claude_code".into(),
            task_id: "task".into(),
            task_revision: 1,
            task_repo_key: "code".into(),
            read_only: true,
            worktree_id: "tree".into(),
            head_commit: Some("head".into()),
            fingerprint: "diff".into(),
            schema_version: 1,
            content: "immutable preview".into(),
            memory_ids: memory_ids.into(),
            checkpoint_signature: "checkpoint".into(),
            memory_revoked: false,
            state: "draft".into(),
            created_at: 1,
        }
    }

    fn target(id: &str) -> LocalAgentSession {
        LocalAgentSession {
            local_session_id: id.into(),
            repository_id: "repo".into(),
            engine: "claude_code".into(),
            profile: "profile".into(),
            provider_session_id: None,
            source: "nodal".into(),
            title: "Task".into(),
            cwd: Some("/repo".into()),
            worktree_path: Some("/repo".into()),
            worktree_id: Some("tree".into()),
            branch: None,
            role_id: None,
            task_id: Some("task".into()),
            compare_run_id: None,
            updated_at: 2,
            pipeline_read_only: false,
            state: LocalAgentSessionState::Active,
        }
    }

    async fn claim_after_unlaunched_attempt(store: &LocalSnapshotStore) {
        let record = pack("handoff", "[]");
        store.insert_agent_handoff(&record).await.unwrap();
        assert!(
            store
                .agent_handoff("other", "handoff")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .bind_agent_handoff_target(&record, &target("target"))
                .await
                .unwrap()
        );
        assert!(
            !store
                .bind_agent_handoff_target(&record, &target("duplicate"))
                .await
                .unwrap()
        );
        assert!(
            !store
                .claim_agent_handoff(&record, "duplicate")
                .await
                .unwrap()
        );
        assert!(store.claim_agent_handoff(&record, "target").await.unwrap());
        assert!(
            !store
                .release_unlaunched_handoff(&record, "duplicate")
                .await
                .unwrap()
        );
        assert!(
            store
                .release_unlaunched_handoff(&record, "target")
                .await
                .unwrap()
        );
        assert_eq!(
            store
                .target_agent_handoff("repo", "target")
                .await
                .unwrap()
                .unwrap()
                .state,
            "draft"
        );
        assert!(store.claim_agent_handoff(&record, "target").await.unwrap());
    }

    #[tokio::test]
    async fn handoff_persists_once_and_preserves_uncertain_delivery_on_reopen() {
        let directory =
            std::env::temp_dir().join(format!("nodal-handoff-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let path = format!("sqlite://{}?mode=rwc", directory.join("test.db").display());
        let store = LocalSnapshotStore::open(&path).await.unwrap();
        claim_after_unlaunched_attempt(&store).await;
        drop(store);

        let store = LocalSnapshotStore::open(&path).await.unwrap();
        let reopened = store
            .target_agent_handoff("repo", "target")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reopened.state, "uncertain");
        assert_eq!(reopened.content, "immutable preview");
        assert!(
            !store
                .claim_agent_handoff(&reopened, "target")
                .await
                .unwrap()
        );
        assert!(
            !store
                .acknowledge_agent_handoff(&reopened, "native-1")
                .await
                .unwrap()
        );
        let mut session = target("target");
        session.provider_session_id = Some("native-1".into());
        store
            .save_local_agent_sessions(vec![crate::local_agent_sessions::SessionUpdate {
                session,
                run_id: None,
                run_scope_key: None,
                verified_native_age: false,
            }])
            .await
            .unwrap();
        assert!(
            store
                .acknowledge_agent_handoff(&reopened, "native-1")
                .await
                .unwrap()
        );
        assert!(
            !store
                .release_unlaunched_handoff(&reopened, "target")
                .await
                .unwrap()
        );
        assert_eq!(
            store
                .target_agent_handoff("repo", "target")
                .await
                .unwrap()
                .unwrap()
                .state,
            "acknowledged"
        );
        let mut new_draft = pack("new-draft", "[]");
        new_draft.created_at = reopened.created_at + 1;
        store.insert_agent_handoff(&new_draft).await.unwrap();
        assert_eq!(
            store
                .session_agent_handoff("repo", "source")
                .await
                .unwrap()
                .unwrap()
                .id,
            new_draft.id
        );
        assert_eq!(
            store
                .session_agent_handoff("repo", "target")
                .await
                .unwrap()
                .unwrap()
                .id,
            reopened.id
        );
        store.pool.close().await;
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn native_discovery_keeps_handoff_binding_and_excludes_it_from_delegation() {
        use crate::local_agent_sessions::SessionUpdate;
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let pack = pack("handoff", "[]");
        let mut receiving = target("target");
        receiving.role_id = Some("reviewer".into());
        store.insert_agent_handoff(&pack).await.unwrap();
        assert!(
            store
                .bind_agent_handoff_target(&pack, &receiving)
                .await
                .unwrap()
        );
        assert!(store.claim_agent_handoff(&pack, "target").await.unwrap());
        let mut observation = target("discovered");
        observation.source = "native".into();
        observation.task_id = None;
        observation.provider_session_id = Some("native-1".into());
        store
            .save_local_agent_sessions(vec![SessionUpdate {
                session: observation,
                run_id: None,
                run_scope_key: None,
                verified_native_age: true,
            }])
            .await
            .unwrap();
        receiving.provider_session_id = Some("native-1".into());
        let merged = store
            .save_local_agent_sessions(vec![SessionUpdate {
                session: receiving,
                run_id: None,
                run_scope_key: None,
                verified_native_age: true,
            }])
            .await
            .unwrap();
        assert_eq!(merged[0].local_session_id, "target");
        let bound = store
            .provider_agent_handoff("claude_code", "profile", "native-1")
            .await
            .unwrap()
            .unwrap();
        assert!(bound.read_only);
        assert_eq!(bound.id, "handoff");
        assert!(
            store
                .local_agent_session("repo", "discovered")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .provider_agent_handoff("claude_code", "another-profile", "native-1")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            !store
                .task_local_agent_sessions("repo", "task", "reviewer", "/repo", false)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            store
                .task_local_agent_sessions("repo", "task", "reviewer", "/repo", true)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn revoked_memory_invalidates_unsent_handoff_and_future_retrieval() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        store
            .save_local_agent_sessions(vec![crate::local_agent_sessions::SessionUpdate {
                session: target("source"),
                run_id: None,
                run_scope_key: None,
                verified_native_age: false,
            }])
            .await
            .unwrap();
        let entry = ProjectMemoryEntry {
            id: "memory".into(),
            repository_id: "repo".into(),
            kind: "constraint".into(),
            text: "Keep the v1 API".into(),
            scope_path: "src".into(),
            tags: String::new(),
            source_session_id: "source".into(),
            source_available: true,
            status: "active".into(),
            supersedes_id: None,
            confirmed_at: 0,
        };
        store.insert_project_memory(&entry).await.unwrap();
        let replacement = ProjectMemoryEntry {
            id: "replacement".into(),
            supersedes_id: Some(entry.id.clone()),
            source_session_id: "missing".into(),
            ..entry
        };
        assert!(matches!(
            store.insert_project_memory(&replacement).await,
            Err(SnapshotStoreError::KnowledgeConflict(_))
        ));
        assert_eq!(
            store.list_project_memory("repo", true).await.unwrap()[0].id,
            "memory"
        );
        let record = pack("handoff", r#"["memory"]"#);
        store.insert_agent_handoff(&record).await.unwrap();
        assert!(
            store
                .bind_agent_handoff_target(&record, &target("target"))
                .await
                .unwrap()
        );
        assert!(!store.handoff_has_revoked_memory(&record).await.unwrap());
        store.revoke_project_memory("repo", "memory").await.unwrap();
        assert!(
            store
                .list_project_memory("repo", true)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store.list_project_memory("repo", false).await.unwrap()[0].status,
            "revoked"
        );
        assert!(store.handoff_has_revoked_memory(&record).await.unwrap());
        assert!(!store.claim_agent_handoff(&record, "target").await.unwrap());
    }
}
