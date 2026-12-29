//! Device-only native agent conversation identities and their associated workspace runs.
use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
#[cfg(test)]
use sqlx::SqlitePool;
use sqlx::{Sqlite, Transaction};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError};

#[derive(
    Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, sqlx::Type,
)]
#[serde(rename_all = "lowercase")]
#[repr(i64)]
pub enum LocalAgentSessionState {
    #[default]
    Active = 0,
    Archived = 1,
    Deleted = 2,
}

#[derive(Clone, Debug, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentSession {
    pub local_session_id: String,
    pub repository_id: String,
    pub engine: String,
    pub profile: String,
    pub provider_session_id: Option<String>,
    pub source: String,
    pub title: String,
    pub cwd: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_id: Option<String>,
    pub branch: Option<String>,
    pub role_id: Option<String>,
    pub task_id: Option<String>,
    pub compare_run_id: Option<String>,
    /// An opened pipeline review stays restricted even after its run history is pruned.
    #[serde(default)]
    pub pipeline_read_only: bool,
    pub updated_at: i64,
    pub state: LocalAgentSessionState,
}

pub struct SessionUpdate {
    pub session: LocalAgentSession,
    pub run_id: Option<String>,
    pub run_scope_key: Option<String>,
    /// The original native thread is known to have started during this checkout's lifetime.
    pub verified_native_age: bool,
}

#[cfg(test)]
async fn ensure_tables(pool: &SqlitePool) -> Result<(), SnapshotStoreError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    ensure_tables_in(&mut tx).await?;
    tx.commit().await?;
    Ok(())
}

pub(crate) async fn ensure_tables_in(
    tx: &mut Transaction<'_, Sqlite>,
) -> Result<(), SnapshotStoreError> {
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS local_agent_sessions (
            local_session_id TEXT PRIMARY KEY NOT NULL, repository_id TEXT NOT NULL,
            engine TEXT NOT NULL, profile TEXT NOT NULL, provider_session_id TEXT,
            source TEXT NOT NULL, title TEXT NOT NULL, cwd TEXT, worktree_path TEXT, worktree_id TEXT,
            branch TEXT, role_id TEXT, task_id TEXT, compare_run_id TEXT, updated_at INTEGER NOT NULL,
            state INTEGER NOT NULL DEFAULT 0, native_archived INTEGER NOT NULL DEFAULT 0,
            UNIQUE(engine, profile, provider_session_id)
         );
         CREATE INDEX IF NOT EXISTS local_agent_sessions_recent ON local_agent_sessions
            (repository_id, updated_at DESC, local_session_id);
         CREATE INDEX IF NOT EXISTS local_agent_sessions_tree ON local_agent_sessions
            (repository_id, worktree_path, updated_at DESC, local_session_id);
         CREATE INDEX IF NOT EXISTS local_agent_sessions_task ON local_agent_sessions
            (repository_id, task_id, updated_at DESC, local_session_id);
         CREATE INDEX IF NOT EXISTS local_agent_sessions_candidate ON local_agent_sessions(repository_id, role_id, compare_run_id);
         CREATE TABLE IF NOT EXISTS local_agent_session_cursors (
            repository_id TEXT NOT NULL, profile TEXT NOT NULL, target TEXT NOT NULL, cursor TEXT NOT NULL,
            PRIMARY KEY(repository_id, profile, target)
         );
         CREATE TABLE IF NOT EXISTS local_agent_session_links (
            repository_id TEXT NOT NULL, run_id TEXT NOT NULL, run_scope_key TEXT,
            local_session_id TEXT NOT NULL REFERENCES local_agent_sessions(local_session_id),
            PRIMARY KEY(repository_id, run_id)
         );
         CREATE INDEX IF NOT EXISTS local_agent_session_link_session ON local_agent_session_links(local_session_id);
         CREATE TABLE IF NOT EXISTS local_agent_legacy_snapshot (
            version INTEGER PRIMARY KEY, raw_json TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS local_agent_legacy_claims (
            legacy_key TEXT PRIMARY KEY NOT NULL, repository_id TEXT NOT NULL
         );",
    ).execute(&mut **tx).await?;
    let has_identity: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_agent_sessions') WHERE name='worktree_id')")
        .fetch_one(&mut **tx).await?;
    if !has_identity {
        sqlx::query("ALTER TABLE local_agent_sessions ADD COLUMN worktree_id TEXT")
            .execute(&mut **tx)
            .await?;
        sqlx::query("UPDATE local_agent_sessions SET source='history'")
            .execute(&mut **tx)
            .await?;
    }
    let has_state: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_agent_sessions') WHERE name='state')",
    )
    .fetch_one(&mut **tx)
    .await?;
    if !has_state {
        sqlx::query("ALTER TABLE local_agent_sessions ADD COLUMN state INTEGER NOT NULL DEFAULT 0")
            .execute(&mut **tx)
            .await?;
    }
    let has_pipeline_mode: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_agent_sessions') WHERE name='pipeline_read_only')",
    ).fetch_one(&mut **tx).await?;
    if !has_pipeline_mode {
        sqlx::query("ALTER TABLE local_agent_sessions ADD COLUMN pipeline_read_only INTEGER NOT NULL DEFAULT 0")
            .execute(&mut **tx).await?;
        // Older releases opened native conversations without linking the originating run.
        sqlx::query(
            "UPDATE local_agent_sessions AS s SET pipeline_read_only=1
             WHERE s.provider_session_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM local_pipeline_runs r JOIN local_pipeline_plans p USING(plan_id,plan_version)
                WHERE r.writes=0 AND r.engine=s.engine AND p.task_id=s.task_id
                  AND p.worktree_identity=s.worktree_id
                  AND json_valid(r.start_json) AND json_valid(r.result_json)
                  AND json_extract(r.start_json, '$.profile')=s.profile
                  AND json_extract(r.result_json, '$.providerSessionId')=s.provider_session_id
             )"
        ).execute(&mut **tx).await?;
    }
    let has_native_archive: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_agent_sessions') WHERE name='native_archived')")
        .fetch_one(&mut **tx).await?;
    if !has_native_archive {
        sqlx::query("ALTER TABLE local_agent_sessions ADD COLUMN native_archived INTEGER NOT NULL DEFAULT 0")
            .execute(&mut **tx).await?;
    }
    Ok(())
}

fn conflict() -> SnapshotStoreError {
    SnapshotStoreError::ReviewConflict(
        "Native conversation identity conflicts with an existing binding".into(),
    )
}

impl LocalSnapshotStore {
    /// Loads an opaque native page bookmark. An empty target represents project discovery.
    ///
    /// # Errors
    /// Returns a storage error if the cursor cannot be read.
    pub async fn local_agent_cursor(
        &self,
        repository: &str,
        profile: &str,
        target: &str,
    ) -> Result<Option<String>, SnapshotStoreError> {
        Ok(sqlx::query_scalar("SELECT cursor FROM local_agent_session_cursors WHERE repository_id=? AND profile=? AND target=?")
            .bind(repository).bind(profile).bind(target).fetch_optional(&self.pool).await?)
    }

    /// Replaces the scoped page bookmark, or clears it at the end of the result set.
    ///
    /// # Errors
    /// Rejects bookmarks from a retired workspace and reports storage errors.
    pub async fn save_webview_agent_cursor(
        &self,
        repository: &str,
        profile: &str,
        target: &str,
        cursor: Option<&str>,
        generation: Option<&str>,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.webview_write(generation).await?;
        if let Some(cursor) = cursor {
            sqlx::query("INSERT INTO local_agent_session_cursors VALUES(?,?,?,?) ON CONFLICT(repository_id,profile,target) DO UPDATE SET cursor=excluded.cursor")
                .bind(repository).bind(profile).bind(target).bind(cursor).execute(&mut *tx).await?;
        } else {
            sqlx::query("DELETE FROM local_agent_session_cursors WHERE repository_id=? AND profile=? AND target=?")
                .bind(repository).bind(profile).bind(target).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Lists a page of task conversations, including historical and external sessions.
    ///
    /// # Errors
    /// Returns a storage error if the index cannot be read.
    pub async fn list_task_local_sessions(
        &self,
        repository: &str,
        task: &str,
        offset: i64,
    ) -> Result<Vec<LocalAgentSession>, SnapshotStoreError> {
        Ok(sqlx::query_as("SELECT * FROM local_agent_sessions WHERE repository_id=? AND task_id=? AND state=0 ORDER BY updated_at DESC,local_session_id LIMIT 50 OFFSET ?")
            .bind(repository).bind(task).bind(offset.max(0)).fetch_all(&self.pool).await?)
    }

    /// Lists one agent's conversations even when newer chats fill the project's first page.
    ///
    /// # Errors
    /// Returns a storage error if the index cannot be read.
    pub async fn list_role_local_sessions(
        &self,
        repository: &str,
        role: &str,
        worktree: Option<&str>,
        offset: i64,
    ) -> Result<Vec<LocalAgentSession>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT * FROM local_agent_sessions WHERE repository_id = ? AND role_id = ?
             AND state=0 AND compare_run_id IS NULL AND (? IS NULL OR worktree_path = ?)
             ORDER BY updated_at DESC, local_session_id LIMIT 50 OFFSET ?",
        )
        .bind(repository)
        .bind(role)
        .bind(worktree)
        .bind(worktree)
        .bind(offset.max(0))
        .fetch_all(&self.pool)
        .await?)
    }

    /// Looks up a candidate by its synthetic role within one repository, including legacy rows.
    ///
    /// # Errors
    /// Returns a storage error if the index cannot be read.
    pub async fn compare_candidate_sessions(
        &self,
        repository: &str,
        comparison: &str,
        role: &str,
    ) -> Result<Vec<LocalAgentSession>, SnapshotStoreError> {
        Ok(sqlx::query_as("SELECT * FROM local_agent_sessions WHERE repository_id=? AND role_id=? AND state=0 AND (compare_run_id=? OR compare_run_id IS NULL) ORDER BY updated_at DESC LIMIT 2")
            .bind(repository).bind(role).bind(comparison).fetch_all(&self.pool).await?)
    }

    /// Returns the device-local binding identified within a repository.
    ///
    /// # Errors
    /// Returns a storage error if the binding cannot be read.
    pub async fn local_agent_session(
        &self,
        repository: &str,
        id: &str,
    ) -> Result<Option<LocalAgentSession>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT * FROM local_agent_sessions WHERE repository_id=? AND local_session_id=? AND state=0",
        )
        .bind(repository)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Finds an active or archived conversation for an explicit archive state change.
    ///
    /// # Errors
    /// Returns a storage error if the record cannot be read.
    pub async fn manageable_local_agent_session(
        &self,
        repository: &str,
        id: &str,
    ) -> Result<Option<LocalAgentSession>, SnapshotStoreError> {
        Ok(sqlx::query_as("SELECT * FROM local_agent_sessions WHERE repository_id=? AND local_session_id=? AND state<>2")
            .bind(repository).bind(id).fetch_optional(&self.pool).await?)
    }

    /// Capture the original web view mapping exactly once, before a later eviction or migration.
    ///
    /// # Errors
    /// Returns a storage error if the original mapping cannot be staged.
    pub async fn snapshot_agent_legacy_map(
        &self,
        raw_json: &str,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query("INSERT OR IGNORE INTO local_agent_legacy_snapshot VALUES (1, ?)")
            .bind(raw_json)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Lists up to 50 conversations in stable reverse activity order.
    ///
    /// # Errors
    /// Returns a storage error if the index cannot be read.
    pub async fn list_local_agent_sessions(
        &self,
        repository: &str,
        worktree: Option<&str>,
        offset: i64,
    ) -> Result<Vec<LocalAgentSession>, SnapshotStoreError> {
        self.list_local_agent_sessions_in_state(
            repository,
            worktree,
            offset,
            LocalAgentSessionState::Active,
        )
        .await
    }

    /// Lists sessions by their local visibility without reading provider data.
    ///
    /// # Errors
    /// Returns a storage error if the index cannot be read.
    pub async fn list_local_agent_sessions_in_state(
        &self,
        repository: &str,
        worktree: Option<&str>,
        offset: i64,
        state: LocalAgentSessionState,
    ) -> Result<Vec<LocalAgentSession>, SnapshotStoreError> {
        let rows = if let Some(tree) = worktree {
            sqlx::query_as(
                "SELECT * FROM local_agent_sessions WHERE repository_id=? AND worktree_path=? AND state=?
                 ORDER BY updated_at DESC, local_session_id LIMIT 50 OFFSET ?",
            )
            .bind(repository)
            .bind(tree)
            .bind(state)
            .bind(offset.max(0))
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query_as(
                "SELECT * FROM local_agent_sessions WHERE repository_id=? AND state=?
                 ORDER BY updated_at DESC, local_session_id LIMIT 50 OFFSET ?",
            )
            .bind(repository)
            .bind(state)
            .bind(offset.max(0))
            .fetch_all(&self.pool)
            .await?
        };
        Ok(rows)
    }

    /// Changes local visibility, retaining deleted identities so discovery cannot recreate them.
    ///
    /// # Errors
    /// Returns an error if the session is missing, already deleted, or the update fails.
    pub async fn set_local_agent_session_state(
        &self,
        repository: &str,
        id: &str,
        state: LocalAgentSessionState,
    ) -> Result<(), SnapshotStoreError> {
        let updated = sqlx::query(
            "UPDATE local_agent_sessions SET state=?, native_archived=0 WHERE repository_id=? AND local_session_id=? AND (state<>2 OR state=?)",
        ).bind(state).bind(repository).bind(id).bind(state).execute(&self.pool).await?;
        if updated.rows_affected() == 0 {
            return Err(conflict());
        }
        Ok(())
    }

    /// Mirrors a successful provider-side archive or restore.
    ///
    /// # Errors
    /// Returns an error if the Codex binding disappeared or the update fails.
    pub async fn set_codex_archive_state(
        &self,
        repository: &str,
        id: &str,
        archived: bool,
    ) -> Result<(), SnapshotStoreError> {
        if update_codex_archive_state(&self.pool, repository, id, archived, true).await? == 0 {
            return Err(conflict());
        }
        Ok(())
    }

    /// Maps run identifiers to local conversations for a single repository.
    ///
    /// # Errors
    /// Returns a storage error if the bindings cannot be read.
    pub async fn local_session_run_links(
        &self,
        repository: &str,
    ) -> Result<BTreeMap<String, String>, SnapshotStoreError> {
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT run_id,local_session_id FROM local_agent_session_links WHERE repository_id = ?",
        )
        .bind(repository)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().collect())
    }

    /// Returns comparison boards proven by candidate run links in another Code project scope.
    ///
    /// # Errors
    /// Returns a storage error if linked comparison records cannot be read.
    pub async fn linked_comparison_payloads(
        &self,
        repository: &str,
        current_scope: &str,
    ) -> Result<Vec<String>, SnapshotStoreError> {
        Ok(sqlx::query_scalar("SELECT w.payload_json FROM workspace_records w WHERE w.entity_type='agent_compare_run'
            AND w.workspace_id='personal' AND w.deleted_at IS NULL AND w.scope_key!=? AND EXISTS (
              SELECT 1 FROM local_agent_sessions s JOIN local_agent_session_links l
              ON l.local_session_id=s.local_session_id AND l.repository_id=s.repository_id
              WHERE s.repository_id=? AND l.run_scope_key=w.scope_key AND (
                s.compare_run_id=w.record_key OR (s.compare_run_id IS NULL AND s.role_id LIKE 'cmp-%' AND EXISTS (
                  SELECT 1 FROM json_each(CASE WHEN json_valid(w.payload_json) THEN w.payload_json ELSE '{}' END,'$.candidates') c
                  WHERE c.type='object' AND json_extract(c.value,'$.sessionId')=s.role_id AND json_extract(c.value,'$.worktreePath')=s.worktree_path
                ))
              )
            ) ORDER BY w.updated_at DESC,w.record_key")
            .bind(current_scope).bind(repository).fetch_all(&self.pool).await?)
    }

    /// Reads a page of linked runs from the Code scope where each was saved.
    ///
    /// # Errors
    /// Returns a storage error if the run records cannot be read.
    pub async fn local_session_run_payloads(
        &self,
        repository: &str,
        session: &str,
        offset: i64,
    ) -> Result<Vec<String>, SnapshotStoreError> {
        Ok(sqlx::query_scalar("SELECT w.payload_json FROM local_agent_session_links l JOIN workspace_records w
            ON w.entity_type='agent_run' AND w.scope_key=l.run_scope_key AND w.record_key=l.run_id AND w.workspace_id='personal'
            WHERE l.repository_id=? AND l.local_session_id=? AND w.deleted_at IS NULL ORDER BY w.created_at DESC,w.record_key LIMIT 50 OFFSET ?")
            .bind(repository).bind(session).bind(offset.max(0)).fetch_all(&self.pool).await?)
    }

    /// Looks up all eligible task conversations, including ones beyond the first list page.
    ///
    /// # Errors
    /// Returns a storage error if the bindings cannot be read.
    pub async fn task_local_agent_sessions(
        &self,
        repository: &str,
        task: &str,
        role: &str,
        worktree: &str,
        exclude_handoffs: bool,
    ) -> Result<Vec<LocalAgentSession>, SnapshotStoreError> {
        Ok(sqlx::query_as("SELECT s.* FROM local_agent_sessions s
            WHERE s.repository_id=? AND s.task_id=? AND s.role_id=? AND s.worktree_path=? AND s.state=0 AND s.source!='history'
              AND (NOT ? OR (s.pipeline_read_only=0 AND NOT EXISTS (SELECT 1 FROM local_agent_handoffs h
                WHERE h.target_session_id=s.local_session_id AND h.repository_id=s.repository_id)))
            ORDER BY s.updated_at DESC")
            .bind(repository).bind(task).bind(role).bind(worktree).bind(exclude_handoffs).fetch_all(&self.pool).await?)
    }

    /// Applies a page of session observations and run bindings atomically.
    ///
    /// # Errors
    /// Returns an error for conflicting identities or failed database writes.
    pub async fn save_local_agent_sessions(
        &self,
        updates: Vec<SessionUpdate>,
    ) -> Result<Vec<LocalAgentSession>, SnapshotStoreError> {
        Self::save_local_agent_sessions_in(self.pool.begin_with("BEGIN IMMEDIATE").await?, updates)
            .await
    }

    /// Apply these session updates only for the originating workspace.
    ///
    /// # Errors
    /// Rejects a retired workspace, invalid bindings or database failures.
    pub async fn save_webview_agent_sessions(
        &self,
        updates: Vec<SessionUpdate>,
        generation: Option<&str>,
    ) -> Result<Vec<LocalAgentSession>, SnapshotStoreError> {
        Self::save_local_agent_sessions_in(self.webview_write(generation).await?, updates).await
    }

    async fn save_local_agent_sessions_in(
        mut tx: Transaction<'_, Sqlite>,
        updates: Vec<SessionUpdate>,
    ) -> Result<Vec<LocalAgentSession>, SnapshotStoreError> {
        let mut saved = Vec::with_capacity(updates.len());
        for update in updates {
            saved.push(save_session(&mut tx, update).await?);
        }
        tx.commit().await?;
        Ok(saved)
    }

    /// Imports a page from the native archive or active listing without clearing local-only archives.
    /// Observations already bound to another repository are skipped.
    ///
    /// # Errors
    /// Rejects retired workspaces, conflicting session identities and failed writes.
    pub async fn observe_codex_archive_page(
        &self,
        updates: Vec<SessionUpdate>,
        archived: bool,
        generation: Option<&str>,
    ) -> Result<(), SnapshotStoreError> {
        self.observe_native_page(updates, Some(archived), generation)
            .await
    }

    /// Imports locally discovered provider sessions, retaining local archive and delete state.
    ///
    /// # Errors
    /// Rejects retired workspaces, conflicting session identities and failed writes.
    pub async fn observe_external_agent_page(
        &self,
        updates: Vec<SessionUpdate>,
        generation: Option<&str>,
    ) -> Result<(), SnapshotStoreError> {
        self.observe_native_page(updates, None, generation).await
    }

    async fn observe_native_page(
        &self,
        updates: Vec<SessionUpdate>,
        codex_archived: Option<bool>,
        generation: Option<&str>,
    ) -> Result<(), SnapshotStoreError> {
        // Even an empty page may hand a continuation cursor back to the caller.
        let mut tx = self.webview_write(generation).await?;
        for mut update in updates {
            let session = &update.session;
            if let Some(provider_id) = &session.provider_session_id {
                // Provider history can outlive the repository at its recorded cwd.
                let belongs_elsewhere: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM local_agent_sessions
                     WHERE engine=? AND profile=? AND provider_session_id=? AND repository_id<>?)",
                )
                .bind(&session.engine)
                .bind(&session.profile)
                .bind(provider_id)
                .bind(&session.repository_id)
                .fetch_one(&mut *tx)
                .await?;
                if belongs_elsewhere {
                    continue;
                }
            }
            if codex_archived == Some(true) {
                update.session.state = LocalAgentSessionState::Archived;
            }
            let saved = save_session(&mut tx, update).await?;
            if let Some(archived) = codex_archived {
                update_codex_archive_state(
                    &mut *tx,
                    &saved.repository_id,
                    &saved.local_session_id,
                    archived,
                    false,
                )
                .await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }

    /// Candidate keys are reconstructed from known path/role/tool tuples, never split.
    ///
    /// # Errors
    /// Returns an error if the claim or session binding cannot be persisted.
    pub async fn claim_legacy_agent_sessions(
        &self,
        candidates: Vec<(String, LocalAgentSession)>,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let raw: Option<String> =
            sqlx::query_scalar("SELECT raw_json FROM local_agent_legacy_snapshot WHERE version=1")
                .fetch_optional(&mut *tx)
                .await?;
        if let Some(map) = raw.and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        {
            let mut matched = Vec::new();
            let mut owners = BTreeMap::new();
            let mut ambiguous = BTreeSet::new();
            for (key, mut row) in candidates {
                let Some(native_id) = map
                    .get(&key)
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let identity = (
                    row.engine.clone(),
                    row.profile.clone(),
                    native_id.to_owned(),
                );
                let owner = (row.worktree_path.clone(), row.role_id.clone());
                if owners
                    .insert(identity.clone(), owner.clone())
                    .is_some_and(|old| old != owner)
                {
                    ambiguous.insert(identity.clone());
                }
                row.provider_session_id = Some(native_id.to_owned());
                matched.push((key, identity, row));
            }
            for (key, identity, row) in matched {
                if ambiguous.contains(&identity) {
                    continue;
                }
                let existing: Option<(String,Option<String>)> = sqlx::query_as("SELECT repository_id,worktree_path FROM local_agent_sessions WHERE engine=? AND profile=? AND provider_session_id=?")
                    .bind(&identity.0).bind(&identity.1).bind(&identity.2).fetch_optional(&mut *tx).await?;
                if existing.is_some_and(|(repo, tree)| {
                    repo != row.repository_id || tree != row.worktree_path
                }) {
                    continue;
                }
                let claimed = sqlx::query("INSERT OR IGNORE INTO local_agent_legacy_claims(legacy_key,repository_id) VALUES (?,?)")
                    .bind(&key).bind(&row.repository_id).execute(&mut *tx).await?;
                if claimed.rows_affected() != 0 {
                    save_session(
                        &mut tx,
                        SessionUpdate {
                            session: row,
                            run_id: None,
                            run_scope_key: None,
                            verified_native_age: false,
                        },
                    )
                    .await?;
                }
            }
        }
        tx.commit().await?;
        Ok(())
    }

    /// Import legacy runs independently of the role's current session or the remaining trees.
    /// A verified native thread can absorb a run only when the thread and path evidence agree.
    ///
    /// # Errors
    /// Returns an error if a historical record or its binding cannot be persisted.
    pub async fn migrate_historical_agent_runs(
        &self,
        updates: Vec<SessionUpdate>,
    ) -> Result<(), SnapshotStoreError> {
        Self::migrate_historical_agent_runs_in(
            self.pool.begin_with("BEGIN IMMEDIATE").await?,
            updates,
        )
        .await
    }

    /// Apply these session updates only for the originating workspace.
    ///
    /// # Errors
    /// Rejects a retired workspace, invalid bindings or database failures.
    pub async fn migrate_webview_agent_runs(
        &self,
        updates: Vec<SessionUpdate>,
        generation: Option<&str>,
    ) -> Result<(), SnapshotStoreError> {
        Self::migrate_historical_agent_runs_in(self.webview_write(generation).await?, updates).await
    }

    async fn migrate_historical_agent_runs_in(
        mut tx: Transaction<'_, Sqlite>,
        updates: Vec<SessionUpdate>,
    ) -> Result<(), SnapshotStoreError> {
        for mut update in updates {
            let Some(run_id) = update.run_id.as_deref() else {
                continue;
            };
            let linked: Option<String> = sqlx::query_scalar(
                "SELECT s.source FROM local_agent_session_links l
                 JOIN local_agent_sessions s ON s.local_session_id=l.local_session_id
                 WHERE l.repository_id=? AND l.run_id=?",
            )
            .bind(&update.session.repository_id)
            .bind(run_id)
            .fetch_optional(&mut *tx)
            .await?;
            if linked.as_ref().is_some_and(|source| {
                source != "history" || update.session.provider_session_id.is_none()
            }) {
                continue;
            }
            if let Some(native_id) = &update.session.provider_session_id {
                let native: Option<LocalAgentSession> = sqlx::query_as("SELECT * FROM local_agent_sessions WHERE engine=? AND profile=? AND provider_session_id=?")
                    .bind(&update.session.engine).bind(&update.session.profile).bind(native_id).fetch_optional(&mut *tx).await?;
                if let Some(existing) = native {
                    let same_repository = existing.repository_id == update.session.repository_id;
                    let compatible_path = update.session.worktree_path.is_none()
                        || update.session.worktree_path == existing.worktree_path;
                    if same_repository && compatible_path {
                        link_run(&mut tx, &existing, run_id, update.run_scope_key.as_deref())
                            .await?;
                        continue;
                    }
                    update.session.worktree_path = None;
                    update.session.cwd = None;
                    update.session.branch = None;
                }
            }
            update.session.provider_session_id = None;
            if linked.is_none() {
                save_session(&mut tx, update).await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }
}

async fn update_codex_archive_state<'executor>(
    executor: impl sqlx::Executor<'executor, Database = Sqlite>,
    repository: &str,
    id: &str,
    archived: bool,
    explicit: bool,
) -> Result<u64, SnapshotStoreError> {
    let state = if archived {
        LocalAgentSessionState::Archived
    } else {
        LocalAgentSessionState::Active
    };
    let updated = sqlx::query("UPDATE local_agent_sessions SET state=?, native_archived=?
        WHERE repository_id=? AND local_session_id=? AND engine='codex' AND provider_session_id IS NOT NULL
        AND (source<>'history' OR (? AND NOT ?)) AND state<>2 AND (? OR ? OR native_archived=1)")
        .bind(state).bind(archived).bind(repository).bind(id).bind(archived).bind(explicit).bind(explicit).bind(archived)
        .execute(executor).await?;
    Ok(updated.rows_affected())
}

async fn link_run(
    tx: &mut Transaction<'_, Sqlite>,
    row: &LocalAgentSession,
    run_id: &str,
    run_scope_key: Option<&str>,
) -> Result<(), SnapshotStoreError> {
    // A view can migrate a newly-created run between persistence of its workspace record
    // and its native session binding. Replace only an unverified, read-only history link.
    let previous: Option<String> = sqlx::query_scalar(
        "SELECT l.local_session_id FROM local_agent_session_links l
         JOIN local_agent_sessions s ON s.local_session_id=l.local_session_id
         WHERE l.repository_id=? AND l.run_id=? AND s.source='history' AND s.local_session_id!=?",
    )
    .bind(&row.repository_id)
    .bind(run_id)
    .bind(&row.local_session_id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(previous) = previous {
        sqlx::query("DELETE FROM local_agent_session_links WHERE repository_id=? AND run_id=? AND local_session_id=?")
            .bind(&row.repository_id).bind(run_id).bind(&previous).execute(&mut **tx).await?;
        sqlx::query("DELETE FROM local_agent_sessions WHERE local_session_id=? AND NOT EXISTS (SELECT 1 FROM local_agent_session_links WHERE local_session_id=?)")
            .bind(&previous).bind(&previous).execute(&mut **tx).await?;
    }
    let result = sqlx::query("INSERT INTO local_agent_session_links(repository_id,run_id,local_session_id,run_scope_key) VALUES (?,?,?,?)
         ON CONFLICT(repository_id,run_id) DO UPDATE SET run_scope_key=COALESCE(excluded.run_scope_key,local_agent_session_links.run_scope_key)
         WHERE local_agent_session_links.local_session_id=excluded.local_session_id
           AND (excluded.run_scope_key IS NULL OR local_agent_session_links.run_scope_key IS NULL
                OR local_agent_session_links.run_scope_key=excluded.run_scope_key)")
        .bind(&row.repository_id).bind(run_id).bind(&row.local_session_id).bind(run_scope_key).execute(&mut **tx).await?;
    if result.rows_affected() == 0 {
        return Err(conflict());
    }
    Ok(())
}

async fn check_observation(
    tx: &mut Transaction<'_, Sqlite>,
    prior: &LocalAgentSession,
    row: &LocalAgentSession,
    discovery: bool,
    has_run: bool,
    verified_native_age: bool,
) -> Result<Option<LocalAgentSession>, SnapshotStoreError> {
    if prior.repository_id != row.repository_id
        || prior.profile != row.profile
        || prior.engine != row.engine
        || (prior.provider_session_id.is_some()
            && row.provider_session_id.is_some()
            && prior.provider_session_id != row.provider_session_id)
    {
        return Err(conflict());
    }
    if prior.source == "history" {
        if discovery || row.source == "legacy" {
            return Ok(Some(prior.clone()));
        }
        return Err(conflict());
    }
    let replaced = prior.worktree_path != row.worktree_path
        || (row.source != "legacy"
            && prior.worktree_id.is_some()
            && prior.worktree_id != row.worktree_id);
    let moved = prior.source != "legacy" && row.source != "legacy" && prior.cwd != row.cwd;
    if discovery && (row.source == "history" || replaced || moved) {
        // Preserve the old ID and evidence so rediscovery can never rebind this thread.
        let mut archived = prior.clone();
        archived.source = "history".into();
        sqlx::query("UPDATE local_agent_sessions SET source='history' WHERE local_session_id=?")
            .bind(&archived.local_session_id)
            .execute(&mut **tx)
            .await?;
        return Ok(Some(archived));
    }
    if replaced || moved {
        return Err(conflict());
    }
    if prior.worktree_id.is_none() && prior.source == "legacy" && !verified_native_age {
        if has_run {
            return Err(conflict());
        }
        return Ok(Some(prior.clone()));
    }
    Ok(None)
}

fn merge_session_metadata(
    mut row: LocalAgentSession,
    prior: LocalAgentSession,
) -> LocalAgentSession {
    row.local_session_id = prior.local_session_id;
    row.provider_session_id = row.provider_session_id.or(prior.provider_session_id);
    row.role_id = row.role_id.or(prior.role_id);
    row.task_id = row.task_id.or(prior.task_id);
    row.state = row.state.max(prior.state);
    row.pipeline_read_only |= prior.pipeline_read_only;
    row.compare_run_id = row.compare_run_id.or(prior.compare_run_id);
    if row.source == "legacy"
        || row.updated_at < prior.updated_at
        || (row.source == "codex" && prior.source == "nodal" && !prior.title.trim().is_empty())
    {
        row.title = prior.title;
    }
    if row.source == "legacy" || (row.source == "nodal" && prior.source == "codex") {
        row.cwd = prior.cwd;
        row.worktree_path = prior.worktree_path;
        row.worktree_id = prior.worktree_id;
    }
    if prior.source == "nodal"
        || row.source == "legacy"
        || (prior.source == "native" && row.source == "nodal")
    {
        row.source = prior.source;
    }
    row.updated_at = row.updated_at.max(prior.updated_at);
    row
}

async fn replace_observed_session(
    tx: &mut Transaction<'_, Sqlite>,
    discarded: &LocalAgentSession,
    retained: &LocalAgentSession,
) -> Result<(), SnapshotStoreError> {
    let from = &discarded.local_session_id;
    let to = &retained.local_session_id;
    sqlx::query("UPDATE local_agent_session_links SET local_session_id=? WHERE local_session_id=?")
        .bind(to)
        .bind(from)
        .execute(&mut **tx)
        .await?;
    sqlx::query("UPDATE local_agent_handoffs SET source_session_id=? WHERE repository_id=? AND source_session_id=?")
        .bind(to).bind(&retained.repository_id).bind(from).execute(&mut **tx).await?;
    sqlx::query(
        "UPDATE local_project_memory SET source_session_id=?
         WHERE repository_id=? AND source_session_id=? AND source_session_id<>''
           AND NOT EXISTS (
             SELECT 1 FROM local_project_memory_sources AS ms
             WHERE ms.memory_id = local_project_memory.id
               AND ms.repository_id = local_project_memory.repository_id
               AND ms.source_kind <> 'session'
           )",
    )
    .bind(to)
    .bind(&retained.repository_id)
    .bind(from)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "UPDATE local_project_memory_sources SET source_ref=?
         WHERE repository_id=? AND source_kind='session' AND source_ref=?",
    )
    .bind(to)
    .bind(&retained.repository_id)
    .bind(from)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "DELETE FROM local_project_context_sessions
         WHERE repository_id=? AND local_session_id=?
           AND EXISTS (
             SELECT 1 FROM local_project_context_sessions
             WHERE repository_id=? AND local_session_id=?
           )",
    )
    .bind(&retained.repository_id)
    .bind(from)
    .bind(&retained.repository_id)
    .bind(to)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "UPDATE local_project_context_sessions SET local_session_id=?
         WHERE repository_id=? AND local_session_id=?",
    )
    .bind(to)
    .bind(&retained.repository_id)
    .bind(from)
    .execute(&mut **tx)
    .await?;
    sqlx::query("DELETE FROM local_agent_sessions WHERE local_session_id=?")
        .bind(from)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn save_session(
    tx: &mut Transaction<'_, Sqlite>,
    update: SessionUpdate,
) -> Result<LocalAgentSession, SnapshotStoreError> {
    let mut row = update.session;
    let mut native: Option<LocalAgentSession> = None;
    if let Some(id) = &row.provider_session_id {
        native = sqlx::query_as("SELECT * FROM local_agent_sessions WHERE engine=? AND profile=? AND provider_session_id=?")
            .bind(&row.engine).bind(&row.profile).bind(id).fetch_optional(&mut **tx).await?;
    }
    let provisional: Option<LocalAgentSession> = if row.local_session_id.is_empty() {
        None
    } else {
        sqlx::query_as("SELECT * FROM local_agent_sessions WHERE local_session_id=?")
            .bind(&row.local_session_id)
            .fetch_optional(&mut **tx)
            .await?
    };
    let discovery = update.run_id.is_none()
        && row.local_session_id.is_empty()
        && matches!(row.source.as_str(), "codex" | "native" | "history")
        && row.provider_session_id.is_some();
    for prior in native.iter().chain(provisional.iter()) {
        if update.run_id.is_some()
            && row.source != "history"
            && prior.state != LocalAgentSessionState::Active
        {
            return Err(conflict());
        }
        if let Some(unchanged) = check_observation(
            tx,
            prior,
            &row,
            discovery,
            update.run_id.is_some(),
            update.verified_native_age,
        )
        .await?
        {
            return Ok(unchanged);
        }
    }
    // A native reader may find a new thread while the originating run is still waiting for its ID.
    if let (Some(observed), Some(provisional)) = (&native, &provisional)
        && observed.local_session_id != provisional.local_session_id
    {
        if provisional.provider_session_id.is_some()
            || observed.worktree_path != provisional.worktree_path
        {
            return Err(conflict());
        }
        let handoff_targets: Vec<String> = sqlx::query_scalar(
            "SELECT target_session_id FROM local_agent_handoffs
             WHERE repository_id=? AND target_session_id IN (?, ?)",
        )
        .bind(&row.repository_id)
        .bind(&observed.local_session_id)
        .bind(&provisional.local_session_id)
        .fetch_all(&mut **tx)
        .await?;
        row.pipeline_read_only |= observed.pipeline_read_only || provisional.pipeline_read_only;
        if handoff_targets.contains(&observed.local_session_id) {
            return Err(conflict());
        }
        if handoff_targets.contains(&provisional.local_session_id) {
            if observed.role_id.is_some()
                || observed.task_id.is_some()
                || observed.compare_run_id.is_some()
                || !matches!(observed.source.as_str(), "codex" | "native")
            {
                return Err(conflict());
            }
            row.state = row.state.max(observed.state);
            replace_observed_session(tx, observed, provisional).await?;
            native = None;
        } else {
            replace_observed_session(tx, provisional, observed).await?;
            row.role_id = row.role_id.or_else(|| provisional.role_id.clone());
            row.task_id = row.task_id.or_else(|| provisional.task_id.clone());
            row.state = row.state.max(provisional.state);
            row.compare_run_id = row
                .compare_run_id
                .or_else(|| provisional.compare_run_id.clone());
        }
    }
    if let Some(prior) = native.or(provisional) {
        row = merge_session_metadata(row, prior);
    } else if row.local_session_id.is_empty() {
        row.local_session_id = Uuid::new_v4().to_string();
    }
    sqlx::query("INSERT INTO local_agent_sessions (local_session_id,repository_id,engine,profile,provider_session_id,source,title,cwd,worktree_path,worktree_id,branch,role_id,task_id,compare_run_id,updated_at,state,pipeline_read_only)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(local_session_id) DO UPDATE SET provider_session_id=excluded.provider_session_id,worktree_id=excluded.worktree_id,
        source=excluded.source,title=excluded.title,cwd=excluded.cwd,worktree_path=excluded.worktree_path,branch=excluded.branch,
        role_id=excluded.role_id,task_id=excluded.task_id,compare_run_id=excluded.compare_run_id,updated_at=excluded.updated_at,state=excluded.state,pipeline_read_only=excluded.pipeline_read_only")
        .bind(&row.local_session_id).bind(&row.repository_id).bind(&row.engine).bind(&row.profile)
        .bind(&row.provider_session_id).bind(&row.source).bind(&row.title).bind(&row.cwd).bind(&row.worktree_path)
        .bind(&row.worktree_id).bind(&row.branch).bind(&row.role_id).bind(&row.task_id).bind(&row.compare_run_id).bind(row.updated_at).bind(row.state).bind(row.pipeline_read_only)
        .execute(&mut **tx).await?;
    if let Some(run_id) = update.run_id {
        link_run(tx, &row, &run_id, update.run_scope_key.as_deref()).await?;
    }
    Ok(row)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: Option<&str>, source: &str) -> LocalAgentSession {
        LocalAgentSession {
            local_session_id: String::new(),
            repository_id: "repo".into(),
            engine: "codex".into(),
            profile: "profile".into(),
            provider_session_id: id.map(str::to_owned),
            source: source.into(),
            title: "Chat".into(),
            cwd: Some("/repo/apps".into()),
            worktree_path: Some("/repo".into()),
            worktree_id: Some("tree-id".into()),
            branch: Some("main".into()),
            role_id: None,
            task_id: None,
            compare_run_id: None,
            pipeline_read_only: false,
            updated_at: 1,
            state: LocalAgentSessionState::Active,
        }
    }

    fn update(row: LocalAgentSession, run: Option<&str>) -> SessionUpdate {
        SessionUpdate {
            session: row,
            run_id: run.map(str::to_owned),
            run_scope_key: Some("original-code-scope".into()),
            verified_native_age: false,
        }
    }

    #[tokio::test]
    async fn agent_session_writes_and_history_pages_cannot_cross_reset() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        db.factory_reset().await.unwrap();
        let generation = db.workspace_reset_generation().await.unwrap().unwrap();
        assert!(matches!(
            db.save_webview_agent_sessions(vec![update(row(Some("old"), "nodal"), None)], None)
                .await,
            Err(SnapshotStoreError::StaleWorkspace)
        ));
        assert!(matches!(
            db.migrate_webview_agent_runs(
                vec![update(row(None, "history"), Some("old-run"))],
                None
            )
            .await,
            Err(SnapshotStoreError::StaleWorkspace)
        ));
        assert!(
            db.list_local_agent_sessions("repo", None, 0)
                .await
                .unwrap()
                .is_empty()
        );
        let saved = db
            .save_webview_agent_sessions(
                vec![update(row(Some("fresh"), "nodal"), None)],
                Some(&generation),
            )
            .await
            .unwrap();
        assert_eq!(saved.len(), 1);
    }

    #[tokio::test]
    async fn upgrade_recovers_read_only_mode_from_the_matching_native_run() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut session = row(Some("review-thread"), "nodal");
        session.task_id = Some("task".into());
        session.role_id = Some("reviewer".into());
        let saved = db
            .save_local_agent_sessions(vec![update(session, None)])
            .await
            .unwrap()
            .remove(0);
        sqlx::raw_sql(r#"
            ALTER TABLE local_agent_sessions DROP COLUMN pipeline_read_only;
            INSERT INTO local_pipeline_plans VALUES ('p',1,'repo','task','/repo','tree-id','{}',0,1);
            INSERT INTO local_pipeline_runs
              (id,plan_id,plan_version,step_id,attempt,engine,writes,dependencies_json,state,start_json,result_json,updated_at_ms)
              VALUES ('r','p',1,'review',1,'codex',0,'[]','completed','{"profile":"profile"}','{"providerSessionId":"review-thread"}',1);
        "#).execute(&db.pool).await.unwrap();
        ensure_tables(&db.pool).await.unwrap();
        assert!(
            db.local_agent_session("repo", &saved.local_session_id)
                .await
                .unwrap()
                .unwrap()
                .pipeline_read_only
        );
        assert!(
            db.task_local_agent_sessions("repo", "task", "reviewer", "/repo", true)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn pipeline_review_restriction_survives_rediscovery_without_a_frontend_run() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut review = row(Some("review-thread"), "nodal");
        review.pipeline_read_only = true;
        let saved = db
            .save_local_agent_sessions(vec![update(review, Some("review"))])
            .await
            .unwrap()
            .remove(0);
        let fresh = row(Some("review-thread"), "codex");
        let rediscovered = db
            .save_local_agent_sessions(vec![update(fresh, None)])
            .await
            .unwrap()
            .remove(0);
        assert_eq!(rediscovered.local_session_id, saved.local_session_id);
        assert!(rediscovered.pipeline_read_only);
        assert!(
            db.local_agent_session("repo", &saved.local_session_id)
                .await
                .unwrap()
                .unwrap()
                .pipeline_read_only
        );
    }

    #[tokio::test]
    async fn discovery_rechecks_the_generation_after_waiting_for_another_sqlite_writer() {
        let root = std::env::temp_dir().join(format!("nodal-discovery-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("local.sqlite");
        let scanner = LocalSnapshotStore::open_path(&path).await.unwrap();
        let writer = LocalSnapshotStore::open_path(&path).await.unwrap();
        for commit in [false, true] {
            let mut reset = writer.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
            LocalSnapshotStore::queue_factory_reset(&mut reset, &[])
                .await
                .unwrap();
            // A plain read still sees the previous generation until commit.
            assert_eq!(scanner.workspace_reset_generation().await.unwrap(), None);
            let thread = if commit {
                "after-commit"
            } else {
                "after-rollback"
            };
            let page = scanner.observe_codex_archive_page(
                vec![update(row(Some(thread), "codex"), None)],
                false,
                None,
            );
            tokio::pin!(page);
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(30), &mut page)
                    .await
                    .is_err()
            );
            if commit {
                reset.commit().await.unwrap();
                assert!(matches!(
                    page.await,
                    Err(SnapshotStoreError::StaleWorkspace)
                ));
            } else {
                reset.rollback().await.unwrap();
                page.await.unwrap();
            }
        }
        let rows = scanner
            .list_local_agent_sessions("repo", None, 0)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].provider_session_id.as_deref(),
            Some("after-rollback")
        );
        scanner.close().await;
        writer.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn delayed_native_pages_cannot_cross_reset_but_reopening_can_rediscover_history() {
        use LocalAgentSessionState::{Active, Archived};
        use tokio::sync::oneshot;

        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        for (engine, archive) in [
            ("codex", Some(false)),
            ("codex", Some(true)),
            ("claude_code", None),
            ("antigravity", None),
        ] {
            let mut native = row(
                Some("thread"),
                if archive.is_some() { "codex" } else { "native" },
            );
            native.engine = engine.into();
            let (started, wait_for_scan) = oneshot::channel();
            let (resume, wait_for_commit) = oneshot::channel();
            let scan = async {
                let generation = db.workspace_reset_generation().await.unwrap();
                let page = vec![update(native.clone(), None)];
                started.send(()).unwrap();
                wait_for_commit.await.unwrap();
                for updates in [page, vec![]] {
                    let result = match archive {
                        Some(archived) => {
                            db.observe_codex_archive_page(updates, archived, generation.as_deref())
                                .await
                        }
                        None => {
                            db.observe_external_agent_page(updates, generation.as_deref())
                                .await
                        }
                    };
                    assert!(matches!(result, Err(SnapshotStoreError::StaleWorkspace)));
                }
            };
            let reset = async {
                wait_for_scan.await.unwrap();
                db.factory_reset().await.unwrap();
                resume.send(()).unwrap();
            };
            tokio::join!(scan, reset);
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM local_agent_sessions")
                .fetch_one(&db.pool)
                .await
                .unwrap();
            assert_eq!(count, 0);

            let current = db.workspace_reset_generation().await.unwrap().unwrap();
            let page = vec![update(native, None)];
            match archive {
                Some(archived) => {
                    db.observe_codex_archive_page(page, archived, Some(&current))
                        .await
                }
                None => db.observe_external_agent_page(page, Some(&current)).await,
            }
            .unwrap();
            let visibility = if archive == Some(true) {
                Archived
            } else {
                Active
            };
            let results = db
                .list_local_agent_sessions_in_state("repo", None, 0, visibility)
                .await
                .unwrap();
            assert_eq!(results.len(), 1);
            assert_eq!(results[0].engine, engine);
            assert_eq!(results[0].provider_session_id.as_deref(), Some("thread"));
        }
    }

    #[tokio::test]
    async fn external_discovery_keeps_local_visibility_and_cannot_rebind_an_existing_session() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut native = row(Some("external-thread"), "native");
        native.engine = "claude_code".into();
        db.observe_external_agent_page(vec![update(native.clone(), None)], None)
            .await
            .unwrap();
        let saved = db
            .list_local_agent_sessions("repo", None, 0)
            .await
            .unwrap()
            .remove(0);
        db.set_local_agent_session_state(
            "repo",
            &saved.local_session_id,
            LocalAgentSessionState::Archived,
        )
        .await
        .unwrap();
        let mut elsewhere = native.clone();
        elsewhere.repository_id = "other-repo".into();
        native.title = "Updated title".into();
        db.observe_external_agent_page(vec![update(elsewhere, None), update(native, None)], None)
            .await
            .unwrap();
        assert!(
            db.list_local_agent_sessions("other-repo", None, 0)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            db.list_local_agent_sessions("repo", None, 0)
                .await
                .unwrap()
                .is_empty()
        );
        let archived = db
            .list_local_agent_sessions_in_state("repo", None, 0, LocalAgentSessionState::Archived)
            .await
            .unwrap();
        assert_eq!(archived[0].local_session_id, saved.local_session_id);
        assert_eq!(archived[0].title, "Updated title");
    }

    #[tokio::test]
    async fn archives_and_restores_without_reviving_deleted_native_sessions() {
        use LocalAgentSessionState::{Active, Archived, Deleted};

        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let native = row(Some("native-thread"), "codex");
        let saved = db
            .save_local_agent_sessions(vec![update(native.clone(), None)])
            .await
            .unwrap()
            .remove(0);
        let id = &saved.local_session_id;
        assert!(
            db.set_local_agent_session_state("other-repo", id, Archived)
                .await
                .is_err()
        );
        db.set_local_agent_session_state("repo", id, Archived)
            .await
            .unwrap();
        db.save_local_agent_sessions(vec![update(native.clone(), None)])
            .await
            .unwrap();
        assert!(
            db.list_local_agent_sessions("repo", None, 0)
                .await
                .unwrap()
                .is_empty()
        );
        let archived = db
            .list_local_agent_sessions_in_state("repo", Some("/repo"), 0, Archived)
            .await
            .unwrap();
        assert_eq!(archived[0].local_session_id, *id);
        db.set_local_agent_session_state("repo", id, Active)
            .await
            .unwrap();
        assert!(db.local_agent_session("repo", id).await.unwrap().is_some());
        db.set_local_agent_session_state("repo", id, Deleted)
            .await
            .unwrap();
        db.save_local_agent_sessions(vec![update(native, None)])
            .await
            .unwrap();
        assert!(db.local_agent_session("repo", id).await.unwrap().is_none());
        assert!(
            db.list_local_agent_sessions_in_state("repo", None, 0, Archived)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            db.set_local_agent_session_state("repo", id, Active)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn mirrors_codex_archive_observations_without_erasing_local_archives() {
        use LocalAgentSessionState::{Active, Archived, Deleted};

        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let native = row(Some("native-thread"), "codex");
        db.observe_codex_archive_page(vec![update(native.clone(), None)], true, None)
            .await
            .unwrap();
        let archived = db
            .list_local_agent_sessions_in_state("repo", None, 0, Archived)
            .await
            .unwrap();
        let id = &archived[0].local_session_id;

        db.observe_codex_archive_page(vec![update(native.clone(), None)], false, None)
            .await
            .unwrap();
        assert_eq!(
            db.local_agent_session("repo", id)
                .await
                .unwrap()
                .unwrap()
                .state,
            Active
        );

        db.set_local_agent_session_state("repo", id, Archived)
            .await
            .unwrap();
        db.observe_codex_archive_page(vec![update(native.clone(), None)], false, None)
            .await
            .unwrap();
        assert_eq!(
            db.manageable_local_agent_session("repo", id)
                .await
                .unwrap()
                .unwrap()
                .state,
            Archived
        );

        db.set_codex_archive_state("repo", id, false).await.unwrap();
        assert!(db.local_agent_session("repo", id).await.unwrap().is_some());
        db.set_local_agent_session_state("repo", id, Deleted)
            .await
            .unwrap();
        db.observe_codex_archive_page(vec![update(native, None)], true, None)
            .await
            .unwrap();
        assert!(
            db.manageable_local_agent_session("repo", id)
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn codex_discovery_keeps_the_rest_of_the_page_when_a_repository_was_replaced() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let original = db
            .save_local_agent_sessions(vec![update(row(Some("old-thread"), "codex"), None)])
            .await
            .unwrap()
            .remove(0);
        let mut stale_observation = row(Some("old-thread"), "history");
        stale_observation.repository_id = "replacement".into();
        let mut new_session = row(Some("new-thread"), "codex");
        new_session.repository_id = "replacement".into();

        assert!(
            db.save_local_agent_sessions(vec![update(stale_observation.clone(), None)])
                .await
                .is_err()
        );
        db.observe_codex_archive_page(
            vec![update(stale_observation, None), update(new_session, None)],
            true,
            None,
        )
        .await
        .unwrap();

        let archived = db
            .list_local_agent_sessions_in_state(
                "replacement",
                None,
                0,
                LocalAgentSessionState::Archived,
            )
            .await
            .unwrap();
        assert_eq!(archived.len(), 1);
        assert_eq!(
            archived[0].provider_session_id.as_deref(),
            Some("new-thread")
        );
        assert!(
            db.local_agent_session("repo", &original.local_session_id)
                .await
                .unwrap()
                .is_some()
        );
    }

    #[tokio::test]
    async fn role_pages_preserve_repository_worktree_and_comparison_boundaries() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut updates = Vec::new();
        for (id, repository, role, tree, comparison) in [
            ("own", "repo", "lead", "/repo", None),
            ("branch", "repo", "lead", "/B", None),
            ("other", "repo", "worker", "/repo", None),
            ("candidate", "repo", "lead", "/repo", Some("board")),
            ("clone", "clone", "lead", "/clone", None),
        ] {
            let mut session = row(Some(id), "nodal");
            session.local_session_id = id.into();
            session.repository_id = repository.into();
            session.role_id = Some(role.into());
            session.worktree_path = Some(tree.into());
            session.compare_run_id = comparison.map(str::to_owned);
            updates.push(update(session, None));
        }
        db.save_local_agent_sessions(updates).await.unwrap();
        let scoped = db
            .list_role_local_sessions("repo", "lead", Some("/repo"), 0)
            .await
            .unwrap();
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].local_session_id, "own");
        let all = db
            .list_role_local_sessions("repo", "lead", None, 0)
            .await
            .unwrap();
        assert_eq!(
            all.iter()
                .map(|s| s.local_session_id.as_str())
                .collect::<Vec<_>>(),
            ["branch", "own"]
        );
    }

    #[tokio::test]
    async fn native_discovery_and_provisional_binding_converge_preserving_links_after_restart() {
        let path = std::env::temp_dir().join(format!("native-{}.sqlite", Uuid::new_v4()));
        let db = LocalSnapshotStore::open_path(&path).await.unwrap();
        let mut native = row(Some("thread"), "codex");
        native.title = "[Nodal Studio Lead Orchestrator Contract]".into();
        let first = db
            .save_local_agent_sessions(vec![update(native.clone(), None)])
            .await
            .unwrap()
            .remove(0);
        let mut draft = row(None, "nodal");
        draft.title = "Inspect this worktree".into();
        draft.role_id = Some("reviewer".into());
        draft.task_id = Some("task".into());
        let mut created = db
            .save_local_agent_sessions(vec![update(draft, Some("run1"))])
            .await
            .unwrap()
            .remove(0);
        created.provider_session_id = Some("thread".into());
        let merged = db
            .save_local_agent_sessions(vec![update(created, Some("run2")), update(native, None)])
            .await
            .unwrap();
        assert!(
            merged
                .iter()
                .all(|s| s.local_session_id == first.local_session_id
                    && s.source == "nodal"
                    && s.title == "Inspect this worktree"
                    && s.role_id.as_deref() == Some("reviewer")
                    && s.task_id.as_deref() == Some("task"))
        );
        db.close().await;
        let reopened = LocalSnapshotStore::open_path(&path).await.unwrap();
        assert_eq!(
            reopened
                .list_local_agent_sessions("repo", None, 0)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            reopened.local_session_run_links("repo").await.unwrap(),
            BTreeMap::from([
                ("run1".into(), first.local_session_id.clone()),
                ("run2".into(), first.local_session_id)
            ])
        );
        assert!(
            reopened
                .list_workspace_records(None, None, false)
                .await
                .unwrap()
                .is_empty()
        );
        reopened.close().await;
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn exact_legacy_keys_are_claimed_once_across_eviction_and_repeated_migration() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let key = r"repository:C:\work:one:review:lead:codex";
        db.snapshot_agent_legacy_map(
            &serde_json::json!({key:"preserved","unopened":"later"}).to_string(),
        )
        .await
        .unwrap();
        db.snapshot_agent_legacy_map("{}").await.unwrap();
        for _ in 0..2 {
            db.claim_legacy_agent_sessions(vec![(key.into(), row(None, "legacy"))])
                .await
                .unwrap();
        }
        let sessions = db.list_local_agent_sessions("repo", None, 0).await.unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(
            sessions[0].provider_session_id.as_deref(),
            Some("preserved")
        );
    }

    #[tokio::test]
    async fn deleted_and_ambiguous_run_evidence_remains_readonly_and_never_inherits_main() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let main = db
            .save_local_agent_sessions(vec![update(row(Some("n1"), "codex"), None)])
            .await
            .unwrap()
            .remove(0);
        let mut deleted = row(None, "history");
        deleted.worktree_path = Some("/removed".into());
        deleted.cwd = deleted.worktree_path.clone();
        let mut unknown = deleted.clone();
        unknown.worktree_path = None;
        unknown.cwd = None;
        let mut conflicting = deleted.clone();
        conflicting.provider_session_id = Some("n1".into());
        let mut confirmed = unknown.clone();
        confirmed.provider_session_id = Some("n1".into());
        for _ in 0..2 {
            db.migrate_historical_agent_runs(vec![
                update(deleted.clone(), Some("old")),
                update(unknown.clone(), Some("unknown")),
                update(conflicting.clone(), Some("conflict")),
                update(confirmed.clone(), Some("known")),
            ])
            .await
            .unwrap();
        }
        let links = db.local_session_run_links("repo").await.unwrap();
        assert_eq!(links["known"], main.local_session_id);
        for (id, path) in [
            ("old", Some("/removed")),
            ("unknown", None),
            ("conflict", None),
        ] {
            let historical = db
                .local_agent_session("repo", &links[id])
                .await
                .unwrap()
                .unwrap();
            assert_eq!(historical.source, "history");
            assert!(historical.provider_session_id.is_none());
            assert_eq!(historical.worktree_path.as_deref(), path);
        }
        // A proven binding wins over a transient history row from a concurrent UI refresh.
        db.save_local_agent_sessions(vec![update(main.clone(), Some("unknown"))])
            .await
            .unwrap();
        assert_eq!(
            db.local_session_run_links("repo").await.unwrap()["unknown"],
            main.local_session_id
        );
    }

    #[tokio::test]
    async fn conflicting_identity_rolls_back_page_without_touching_another_clone_or_profile() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let native = row(Some("n1"), "codex");
        db.save_local_agent_sessions(vec![update(native.clone(), None)])
            .await
            .unwrap();
        let mut other = native.clone();
        other.repository_id = "clone".into();
        assert!(
            db.save_local_agent_sessions(vec![
                update(row(Some("would-have-saved"), "codex"), None),
                update(other.clone(), None)
            ])
            .await
            .is_err()
        );
        assert_eq!(
            db.list_local_agent_sessions("repo", None, 0)
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            db.list_local_agent_sessions("clone", None, 0)
                .await
                .unwrap()
                .is_empty()
        );
        other.profile = "another".into();
        db.save_local_agent_sessions(vec![update(other, None)])
            .await
            .unwrap();
        assert_eq!(
            db.list_local_agent_sessions("clone", None, 0)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn linked_checkout_recovers_only_its_compare_board_and_its_candidate() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut candidate = row(Some("candidate-thread"), "nodal");
        candidate.role_id = Some("candidate-1".into());
        candidate.compare_run_id = Some("comparison".into());
        db.save_local_agent_sessions(vec![update(candidate, Some("run"))])
            .await
            .unwrap();
        let mut legacy = row(None, "history");
        legacy.role_id = Some("cmp-pre-index".into());
        db.save_local_agent_sessions(vec![update(legacy, Some("old-run"))])
            .await
            .unwrap();
        db.upsert_workspace_record(&crate::UpsertWorkspaceRecord {
            id: None,
            entity_type: "agent_compare_run".into(),
            scope_key: "original-code-scope".into(),
            record_key: "old-board".into(),
            workspace_id: None,
            owner_id: None,
            visibility: None,
            status: None,
            external_ref_json: None,
            payload_json: serde_json::json!({"id":"old-board",
                "candidates":[{"sessionId":"cmp-pre-index","worktreePath":"/repo"}]})
            .to_string(),
        })
        .await
        .unwrap();
        for scope in ["original-code-scope", "other-clone"] {
            db.upsert_workspace_record(&crate::UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_compare_run".into(),
                scope_key: scope.into(),
                record_key: "comparison".into(),
                workspace_id: None,
                owner_id: None,
                visibility: None,
                status: None,
                external_ref_json: None,
                payload_json: serde_json::json!({"repoKey":scope}).to_string(),
            })
            .await
            .unwrap();
        }
        let boards = db
            .linked_comparison_payloads("repo", "linked-B")
            .await
            .unwrap();
        assert_eq!(boards.len(), 2);
        assert!(boards.contains(&serde_json::json!({"repoKey":"original-code-scope"}).to_string()));
        assert!(boards.iter().any(|body| body.contains("old-board")));
        assert!(
            db.linked_comparison_payloads("other-repo", "linked-B")
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            db.linked_comparison_payloads("repo", "original-code-scope")
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            db.compare_candidate_sessions("repo", "comparison", "candidate-1")
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            db.compare_candidate_sessions("repo", "unrelated", "candidate-1")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn linked_checkout_loads_only_the_original_code_scope_and_reset_cannot_restage_old_ids() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let saved = db
            .save_local_agent_sessions(vec![update(row(Some("n1"), "nodal"), Some("r"))])
            .await
            .unwrap()
            .remove(0);
        for (scope, body) in [
            ("original-code-scope", "verified"),
            ("unrelated-scope", "other clone"),
        ] {
            db.upsert_workspace_record(&crate::UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_run".into(),
                scope_key: scope.into(),
                record_key: "r".into(),
                workspace_id: None,
                owner_id: None,
                visibility: None,
                status: None,
                external_ref_json: None,
                payload_json: serde_json::json!({"id":"r","responseText":body}).to_string(),
            })
            .await
            .unwrap();
        }
        let payloads = db
            .local_session_run_payloads("repo", &saved.local_session_id, 0)
            .await
            .unwrap();
        assert_eq!(payloads.len(), 1);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&payloads[0]).unwrap()["responseText"],
            "verified"
        );
        assert!(
            db.local_session_run_payloads("unrelated", &saved.local_session_id, 0)
                .await
                .unwrap()
                .is_empty()
        );
        db.factory_reset().await.unwrap();
        db.snapshot_agent_legacy_map(r#"{"old":"should-not-reappear"}"#)
            .await
            .unwrap();
        db.claim_legacy_agent_sessions(vec![("old".into(), row(None, "legacy"))])
            .await
            .unwrap();
        assert!(
            db.list_local_agent_sessions("repo", None, 0)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(db.local_session_run_links("repo").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn legacy_paths_need_original_native_evidence_and_archived_rows_cannot_be_promoted() {
        let dir = std::env::temp_dir().join(format!("nodal-session-schema-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("device.sqlite");
        let db = LocalSnapshotStore::open_path(&path).await.unwrap();
        let mut legacy = row(Some("old"), "legacy");
        legacy.worktree_id = None;
        db.save_local_agent_sessions(vec![update(legacy, None)])
            .await
            .unwrap();
        let mut observed = update(row(Some("old"), "codex"), None);
        let pending = db
            .save_local_agent_sessions(vec![update(observed.session.clone(), None)])
            .await
            .unwrap()
            .remove(0);
        assert!(pending.worktree_id.is_none());
        observed.verified_native_age = true;
        let verified = db
            .save_local_agent_sessions(vec![observed])
            .await
            .unwrap()
            .remove(0);
        assert_eq!(verified.worktree_id.as_deref(), Some("tree-id"));
        sqlx::query("ALTER TABLE local_agent_sessions DROP COLUMN worktree_id")
            .execute(&db.pool)
            .await
            .unwrap();
        db.close().await;
        let db = LocalSnapshotStore::open_path(&path).await.unwrap();
        let archived = db
            .save_local_agent_sessions(vec![update(row(Some("old"), "codex"), None)])
            .await
            .unwrap()
            .remove(0);
        assert_eq!(archived.source, "history");
        assert!(archived.worktree_id.is_none());
        db.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn stale_page_bookmarks_cannot_restore_or_clear_a_new_workspace_cursor() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        for target in ["", "session1"] {
            let before = db.workspace_reset_generation().await.unwrap();
            db.save_webview_agent_cursor("repo", "profile", target, Some("old"), before.as_deref())
                .await
                .unwrap();
            db.factory_reset().await.unwrap();
            assert!(
                db.local_agent_cursor("repo", "profile", target)
                    .await
                    .unwrap()
                    .is_none()
            );
            let current = db.workspace_reset_generation().await.unwrap().unwrap();
            db.save_webview_agent_cursor("repo", "profile", target, Some("fresh"), Some(&current))
                .await
                .unwrap();
            for stale in [Some("old"), None] {
                assert!(matches!(
                    db.save_webview_agent_cursor(
                        "repo",
                        "profile",
                        target,
                        stale,
                        before.as_deref()
                    )
                    .await,
                    Err(SnapshotStoreError::StaleWorkspace)
                ));
                assert_eq!(
                    db.local_agent_cursor("repo", "profile", target)
                        .await
                        .unwrap()
                        .as_deref(),
                    Some("fresh")
                );
            }
            db.save_webview_agent_cursor("repo", "profile", target, None, Some(&current))
                .await
                .unwrap();
            assert!(
                db.local_agent_cursor("repo", "profile", target)
                    .await
                    .unwrap()
                    .is_none()
            );
        }
    }

    #[tokio::test]
    async fn page_bookmarks_are_scoped_to_repository_profile_and_selected_conversation() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        db.save_webview_agent_cursor("repo", "profile", "", Some("discovery-page"), None)
            .await
            .unwrap();
        db.save_webview_agent_cursor("repo", "profile", "session1", Some("history-page"), None)
            .await
            .unwrap();
        for (repo, profile, id) in [
            ("other", "profile", ""),
            ("repo", "other", "session1"),
            ("repo", "profile", "other"),
        ] {
            assert!(
                db.local_agent_cursor(repo, profile, id)
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        assert_eq!(
            db.local_agent_cursor("repo", "profile", "")
                .await
                .unwrap()
                .as_deref(),
            Some("discovery-page")
        );
        assert_eq!(
            db.local_agent_cursor("repo", "profile", "session1")
                .await
                .unwrap()
                .as_deref(),
            Some("history-page")
        );
        db.save_webview_agent_cursor("repo", "profile", "session1", None, None)
            .await
            .unwrap();
        assert!(
            db.local_agent_cursor("repo", "profile", "session1")
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn first_page_and_pagination_over_a_thousand_summaries() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let start = std::time::Instant::now();
        assert!(
            db.list_local_agent_sessions("repo", None, 0)
                .await
                .unwrap()
                .is_empty()
        );
        let empty = start.elapsed();
        for page in 0..20 {
            let updates = (0..50)
                .map(|offset| {
                    let n = page * 50 + offset;
                    let mut s = row(Some(&format!("test-{n}")), "codex");
                    s.updated_at = n;
                    update(s, None)
                })
                .collect();
            db.save_local_agent_sessions(updates).await.unwrap();
        }
        let mut times = Vec::new();
        for _ in 0..50 {
            let start = std::time::Instant::now();
            let page = db
                .list_local_agent_sessions("repo", Some("/repo"), 0)
                .await
                .unwrap();
            times.push(start.elapsed());
            assert_eq!(page.len(), 50);
            assert_eq!(page[0].updated_at, 999);
        }
        times.sort();
        assert_eq!(
            db.list_local_agent_sessions("repo", Some("/repo"), 50)
                .await
                .unwrap()[0]
                .updated_at,
            949
        );
        println!(
            "SQLite first page: empty {empty:?}, 1,000 summaries hot P95 {:?}",
            times[47]
        );
    }

    #[tokio::test]
    async fn archived_history_codex_sessions_stay_archived() {
        use LocalAgentSessionState::Archived;

        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut predating = row(Some("old-archived-thread"), "codex");
        predating.source = "history".into();
        db.observe_codex_archive_page(vec![update(predating, None)], true, None)
            .await
            .unwrap();
        assert!(
            db.list_local_agent_sessions("repo", None, 0)
                .await
                .unwrap()
                .is_empty()
        );
        let archived = db
            .list_local_agent_sessions_in_state("repo", Some("/repo"), 0, Archived)
            .await
            .unwrap();
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0].source, "history");
    }
}
