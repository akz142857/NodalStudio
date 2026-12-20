//! Explicitly confirmed project knowledge, project brief, source provenance,
//! and cross-engine sharing policy. No provider or synchronization jobs write here.

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection};

use crate::{LocalSnapshotStore, SnapshotStoreError};

const MAX_ACTIVE_CONFIRMED_MEMORY_COUNT: i64 = 40;
const MAX_ACTIVE_CONFIRMED_MEMORY_BYTES: usize = 6_144;
const MAX_ACTIVE_SUGGESTION_COUNT: i64 = 20;

#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize)]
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

#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDecisionRecord {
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
    pub source_kind: String,
    pub source_ref: String,
    pub source_digest: Option<String>,
    pub source_locator: Option<String>,
    pub origin_kind: String,
    pub verification_status: String,
    pub verification_note: Option<String>,
    pub revision: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct NewProjectDecision {
    pub id: String,
    pub repository_id: String,
    pub kind: String,
    pub text: String,
    pub scope_path: String,
    pub tags: String,
    pub source_session_id: String,
    pub source_kind: String,
    pub source_ref: String,
    pub source_digest: Option<String>,
    pub source_locator: Option<String>,
    pub origin_kind: String,
    pub supersedes_id: Option<String>,
    pub expected_revision: Option<i64>,
    pub confirmed_at: i64,
}

/// Device-local project brief stored independently of `local_project_memory`
/// so high-level goals and principles do not consume the 40-entry / 6 KiB decision budget.
#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBrief {
    #[serde(skip)]
    pub repository_id: String,
    pub repo_key: Option<String>,
    pub goal: String,
    pub principles: String,
    pub scope_summary: String,
    pub exclusions: String,
    pub revision: i64,
    pub updated_at: i64,
}

/// Device-local cross-engine data sharing policy per project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub struct ProjectSharingPolicy {
    #[serde(skip)]
    pub repository_id: String,
    pub repo_key: Option<String>,
    pub allowed_engines: Vec<String>,
    pub redaction_level: String,
    pub allow_raw_logs: bool,
    pub allow_raw_screenshots: bool,
    pub allow_absolute_paths: bool,
    pub allow_project_docs: bool,
    pub revision: i64,
    pub updated_at: i64,
}

impl ProjectSharingPolicy {
    pub fn default_for(repository_id: impl Into<String>) -> Self {
        Self {
            repository_id: repository_id.into(),
            repo_key: None,
            allowed_engines: Vec::new(),
            redaction_level: "strict".into(),
            allow_raw_logs: false,
            allow_raw_screenshots: false,
            allow_absolute_paths: false,
            allow_project_docs: false,
            revision: 0,
            updated_at: 0,
        }
    }
}

#[derive(Debug, FromRow)]
#[allow(clippy::struct_excessive_bools)]
struct ProjectSharingPolicyRow {
    repository_id: String,
    repo_key: Option<String>,
    allowed_engines_json: String,
    redaction_level: String,
    allow_raw_logs: bool,
    allow_raw_screenshots: bool,
    allow_absolute_paths: bool,
    allow_project_docs: bool,
    revision: i64,
    updated_at: i64,
}

impl From<ProjectSharingPolicyRow> for ProjectSharingPolicy {
    fn from(row: ProjectSharingPolicyRow) -> Self {
        let allowed_engines =
            serde_json::from_str::<Vec<String>>(&row.allowed_engines_json).unwrap_or_default();
        Self {
            repository_id: row.repository_id,
            repo_key: row.repo_key,
            allowed_engines,
            redaction_level: row.redaction_level,
            allow_raw_logs: row.allow_raw_logs,
            allow_raw_screenshots: row.allow_raw_screenshots,
            allow_absolute_paths: row.allow_absolute_paths,
            allow_project_docs: row.allow_project_docs,
            revision: row.revision,
            updated_at: row.updated_at,
        }
    }
}

/// Tracks which project decisions and scope a native session observed so resume
/// can detect revoked or cross-scope material and start a fresh constrained session.
#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectContextSessionBinding {
    pub repository_id: String,
    pub local_session_id: String,
    pub engine: String,
    pub scope_key: String,
    pub context_digest: String,
    pub memory_ids_json: String,
    pub policy_revision: i64,
    pub bound_at: i64,
}

/// Pins the exact decision revisions, brief revision, sharing policy revision, and context
/// digest observed when an approved task revision starts, preventing hot-swapping mid-flight.
#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTaskContextPin {
    #[serde(skip)]
    pub repository_id: String,
    pub task_id: String,
    pub task_revision: i64,
    pub decision_revisions_json: String,
    pub brief_revision: i64,
    pub policy_revision: i64,
    pub context_digest: String,
    pub pinned_at: i64,
}

#[derive(Debug, FromRow)]
struct ConfirmDecisionRow {
    status: String,
    text: String,
    source_session_id: String,
    source_kind: String,
    origin_kind: String,
    source_digest: Option<String>,
    revision: i64,
}

async fn resolve_decision_source_session_in_tx<'a>(
    tx: &mut SqliteConnection,
    input: &'a NewProjectDecision,
) -> Result<&'a str, SnapshotStoreError> {
    if input.source_kind == "session" {
        let available: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM local_agent_sessions
             WHERE repository_id=? AND local_session_id=? AND state<>2)",
        )
        .bind(&input.repository_id)
        .bind(&input.source_session_id)
        .fetch_one(tx)
        .await?;
        if !available {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "The source conversation is unavailable in this project.".into(),
            ));
        }
        return Ok(input.source_session_id.as_str());
    }
    if !input.source_session_id.is_empty() {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "Non-session project decisions must not reference a fabricated session ID.".into(),
        ));
    }
    if input.source_ref.trim().is_empty() {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "Non-session project decisions require a source reference.".into(),
        ));
    }
    Ok("")
}

fn validate_new_decision(input: &NewProjectDecision) -> Result<(), SnapshotStoreError> {
    if !valid_source_kind(&input.source_kind) || !valid_origin_kind(&input.origin_kind) {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "Invalid project decision source or origin classification.".into(),
        ));
    }
    if input.origin_kind == "model_suggestion" && input.supersedes_id.is_some() {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "Unconfirmed model suggestions cannot supersede existing project decisions.".into(),
        ));
    }
    if input.supersedes_id.is_some() && input.expected_revision.is_none_or(|rev| rev < 1) {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "Superseding a project decision requires expected_revision.".into(),
        ));
    }
    Ok(())
}

async fn load_confirm_decision_row_in_tx(
    tx: &mut SqliteConnection,
    repository_id: &str,
    id: &str,
) -> Result<ConfirmDecisionRow, SnapshotStoreError> {
    let row: Option<ConfirmDecisionRow> = sqlx::query_as(
        "SELECT m.status, m.text, m.source_session_id,
                COALESCE(ms.source_kind, 'session') AS source_kind,
                COALESCE(ms.origin_kind, 'user_decision') AS origin_kind,
                ms.source_digest,
                COALESCE(ms.revision, 1) AS revision
         FROM local_project_memory AS m
         LEFT JOIN local_project_memory_sources AS ms
           ON ms.memory_id = m.id AND ms.repository_id = m.repository_id
         WHERE m.repository_id = ? AND m.id = ?",
    )
    .bind(repository_id)
    .bind(id)
    .fetch_optional(tx)
    .await?;
    row.ok_or_else(|| {
        SnapshotStoreError::KnowledgeConflict("The project decision could not be found.".into())
    })
}

async fn supersede_previous_decision_in_tx(
    tx: &mut SqliteConnection,
    input: &NewProjectDecision,
) -> Result<i64, SnapshotStoreError> {
    let Some(prev_id) = input.supersedes_id.as_deref() else {
        return Ok(1);
    };
    if input.origin_kind == "model_suggestion" {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "Unconfirmed model suggestions cannot supersede existing project decisions.".into(),
        ));
    }
    if prev_id.trim().is_empty() {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "The earlier project decision could not be found.".into(),
        ));
    }
    if prev_id == input.id.as_str() {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "A project decision cannot supersede itself.".into(),
        ));
    }
    let Some(expected) = input.expected_revision.filter(|rev| *rev >= 1) else {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "Superseding a project decision requires expected_revision.".into(),
        ));
    };
    let previous: Option<(String, i64)> = sqlx::query_as(
        "SELECT m.status, COALESCE(ms.revision, 1)
         FROM local_project_memory AS m
         LEFT JOIN local_project_memory_sources AS ms
           ON ms.memory_id = m.id AND ms.repository_id = m.repository_id
         WHERE m.repository_id = ? AND m.id = ?",
    )
    .bind(&input.repository_id)
    .bind(prev_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((prev_status, prev_revision)) = previous else {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "The earlier project decision could not be found.".into(),
        ));
    };
    if prev_status != "active" {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "The earlier project decision is no longer active.".into(),
        ));
    }
    if expected != prev_revision {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "The earlier project decision was revised concurrently.".into(),
        ));
    }
    let result = sqlx::query(
        "UPDATE local_project_memory SET status='superseded'
         WHERE repository_id=? AND id=? AND status='active'",
    )
    .bind(&input.repository_id)
    .bind(prev_id)
    .execute(&mut *tx)
    .await?;
    if result.rows_affected() != 1 {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "The earlier project decision is no longer active.".into(),
        ));
    }
    Ok(prev_revision.saturating_add(1))
}

async fn enforce_active_decision_budget_in_tx(
    tx: &mut SqliteConnection,
    repository_id: &str,
    origin_kind: &str,
    text_len: usize,
) -> Result<(), SnapshotStoreError> {
    if origin_kind == "model_suggestion" {
        let suggestion_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)
             FROM local_project_memory AS m
             JOIN local_project_memory_sources AS ms
               ON ms.memory_id = m.id AND ms.repository_id = m.repository_id
             WHERE m.repository_id = ? AND m.status = 'active'
               AND ms.origin_kind = 'model_suggestion'",
        )
        .bind(repository_id)
        .fetch_one(tx)
        .await?;
        if suggestion_count >= MAX_ACTIVE_SUGGESTION_COUNT {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "Too many pending model suggestions. Confirm or revoke existing suggestions first."
                    .into(),
            ));
        }
        return Ok(());
    }
    let (count, bytes): (i64, i64) = sqlx::query_as(
        "SELECT COUNT(*), COALESCE(SUM(length(CAST(m.text AS BLOB))), 0)
         FROM local_project_memory AS m
         LEFT JOIN local_project_memory_sources AS ms
           ON ms.memory_id = m.id AND ms.repository_id = m.repository_id
         WHERE m.repository_id = ? AND m.status = 'active'
           AND COALESCE(ms.origin_kind, 'user_decision') <> 'model_suggestion'",
    )
    .bind(repository_id)
    .fetch_one(tx)
    .await?;
    if count >= MAX_ACTIVE_CONFIRMED_MEMORY_COUNT
        || usize::try_from(bytes)
            .unwrap_or(usize::MAX)
            .saturating_add(text_len)
            > MAX_ACTIVE_CONFIRMED_MEMORY_BYTES
    {
        return Err(SnapshotStoreError::KnowledgeConflict(
            "Project memory is full. Revise or revoke an active entry first.".into(),
        ));
    }
    Ok(())
}

async fn resolve_repo_key_for_repository_in(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    repository_id: &str,
) -> Result<String, SnapshotStoreError> {
    let from_policy: Option<String> = sqlx::query_scalar(
        "SELECT repo_key FROM local_project_sharing_policy
         WHERE repository_id = ?1 AND repo_key IS NOT NULL AND repo_key <> ''",
    )
    .bind(repository_id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(rk) = from_policy {
        return Ok(rk);
    }
    let from_brief: Option<String> = sqlx::query_scalar(
        "SELECT repo_key FROM local_project_briefs
         WHERE repository_id = ?1 AND repo_key IS NOT NULL AND repo_key <> ''",
    )
    .bind(repository_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(from_brief.unwrap_or_else(|| repository_id.to_owned()))
}

fn valid_source_kind(kind: &str) -> bool {
    matches!(
        kind,
        "session" | "discussion" | "document" | "verification" | "manual"
    )
}

fn valid_origin_kind(kind: &str) -> bool {
    matches!(
        kind,
        "user_decision" | "verified_result" | "model_suggestion"
    )
}

fn valid_verification_status(status: &str) -> bool {
    matches!(status, "verified" | "needs_review" | "missing")
}

pub(crate) async fn ensure_tables(conn: &mut SqliteConnection) -> Result<(), SnapshotStoreError> {
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS local_project_memory (
            id TEXT NOT NULL PRIMARY KEY, repository_id TEXT NOT NULL, kind TEXT NOT NULL,
            text TEXT NOT NULL, scope_path TEXT NOT NULL, tags TEXT NOT NULL, source_session_id TEXT NOT NULL,
            confirmed_at INTEGER NOT NULL, supersedes_id TEXT,
            status TEXT NOT NULL CHECK(status IN ('active', 'superseded', 'revoked'))
        );
        CREATE INDEX IF NOT EXISTS local_project_memory_scope
          ON local_project_memory(repository_id, status, scope_path);
        CREATE TABLE IF NOT EXISTS local_project_memory_sources (
            memory_id TEXT NOT NULL PRIMARY KEY,
            repository_id TEXT NOT NULL,
            source_kind TEXT NOT NULL CHECK(source_kind IN ('session', 'discussion', 'document', 'verification', 'manual')),
            source_ref TEXT NOT NULL,
            source_digest TEXT,
            source_locator TEXT,
            origin_kind TEXT NOT NULL DEFAULT 'user_decision'
              CHECK(origin_kind IN ('user_decision', 'verified_result', 'model_suggestion')),
            verification_status TEXT NOT NULL DEFAULT 'verified'
              CHECK(verification_status IN ('verified', 'needs_review', 'missing')),
            verification_note TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL,
            FOREIGN KEY (memory_id) REFERENCES local_project_memory(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS local_project_memory_sources_repo
          ON local_project_memory_sources(repository_id, source_kind, verification_status);
        CREATE TABLE IF NOT EXISTS local_project_briefs (
            repository_id TEXT NOT NULL PRIMARY KEY,
            repo_key TEXT,
            goal TEXT NOT NULL DEFAULT '',
            principles TEXT NOT NULL DEFAULT '',
            scope_summary TEXT NOT NULL DEFAULT '',
            exclusions TEXT NOT NULL DEFAULT '',
            revision INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS local_project_sharing_policy (
            repository_id TEXT NOT NULL PRIMARY KEY,
            repo_key TEXT,
            allowed_engines_json TEXT NOT NULL DEFAULT '[]',
            redaction_level TEXT NOT NULL DEFAULT 'strict'
              CHECK(redaction_level IN ('strict', 'standard')),
            allow_raw_logs INTEGER NOT NULL DEFAULT 0,
            allow_raw_screenshots INTEGER NOT NULL DEFAULT 0,
            allow_absolute_paths INTEGER NOT NULL DEFAULT 0,
            allow_project_docs INTEGER NOT NULL DEFAULT 0,
            revision INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS local_project_context_sessions (
            repository_id TEXT NOT NULL,
            local_session_id TEXT NOT NULL,
            engine TEXT NOT NULL,
            scope_key TEXT NOT NULL,
            context_digest TEXT NOT NULL,
            memory_ids_json TEXT NOT NULL DEFAULT '[]',
            policy_revision INTEGER NOT NULL DEFAULT 0,
            bound_at INTEGER NOT NULL,
            PRIMARY KEY(repository_id, local_session_id)
        );
        CREATE TABLE IF NOT EXISTS local_project_task_context_pins (
            repository_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            task_revision INTEGER NOT NULL,
            decision_revisions_json TEXT NOT NULL,
            brief_revision INTEGER NOT NULL DEFAULT 0,
            policy_revision INTEGER NOT NULL DEFAULT 0,
            context_digest TEXT NOT NULL,
            pinned_at INTEGER NOT NULL,
            PRIMARY KEY(repository_id, task_id, task_revision)
        );",
    )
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
        Ok(sqlx::query_as(
            "SELECT
                memory.id,
                memory.repository_id,
                memory.kind,
                memory.text,
                memory.scope_path,
                memory.tags,
                memory.source_session_id,
                CASE
                  WHEN COALESCE(ms.source_kind, 'session') = 'session'
                    AND source.local_session_id IS NOT NULL
                    AND COALESCE(ms.verification_status, 'verified') = 'verified' THEN 1
                  WHEN COALESCE(ms.source_kind, 'session') <> 'session'
                    AND COALESCE(ms.verification_status, 'verified') = 'verified' THEN 1
                  ELSE 0
                END AS source_available,
                memory.status,
                memory.supersedes_id,
                memory.confirmed_at
              FROM local_project_memory AS memory
              LEFT JOIN local_project_memory_sources AS ms
                ON ms.memory_id = memory.id AND ms.repository_id = memory.repository_id
              LEFT JOIN local_agent_sessions AS source
                ON source.local_session_id = memory.source_session_id
                AND source.repository_id = memory.repository_id
                AND source.state <> 2
              WHERE memory.repository_id = ?
                AND (
                  ? = 0
                  OR (
                    memory.status = 'active'
                    AND COALESCE(ms.origin_kind, 'user_decision') <> 'model_suggestion'
                    AND COALESCE(ms.verification_status, 'verified') = 'verified'
                    AND (
                      COALESCE(ms.source_kind, 'session') <> 'session'
                      OR source.local_session_id IS NOT NULL
                    )
                  )
                )
              ORDER BY memory.confirmed_at DESC, memory.id",
        )
        .bind(repository_id)
        .bind(active_only)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Reads project decisions joined with companion provenance, origin classification,
    /// verification state, and revision metadata.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the records cannot be read.
    pub async fn list_project_decisions(
        &self,
        repository_id: &str,
        active_only: bool,
    ) -> Result<Vec<ProjectDecisionRecord>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT
                memory.id,
                memory.repository_id,
                memory.kind,
                memory.text,
                memory.scope_path,
                memory.tags,
                memory.source_session_id,
                CASE
                  WHEN COALESCE(ms.source_kind, 'session') = 'session'
                    AND source.local_session_id IS NOT NULL
                    AND COALESCE(ms.verification_status, 'verified') = 'verified' THEN 1
                  WHEN COALESCE(ms.source_kind, 'session') <> 'session'
                    AND COALESCE(ms.verification_status, 'verified') = 'verified' THEN 1
                  ELSE 0
                END AS source_available,
                memory.status,
                memory.supersedes_id,
                memory.confirmed_at,
                COALESCE(ms.source_kind, 'session') AS source_kind,
                COALESCE(ms.source_ref, memory.source_session_id) AS source_ref,
                ms.source_digest AS source_digest,
                ms.source_locator AS source_locator,
                COALESCE(ms.origin_kind, 'user_decision') AS origin_kind,
                CASE
                  WHEN COALESCE(ms.source_kind, 'session') = 'session'
                    AND source.local_session_id IS NULL
                    AND COALESCE(ms.verification_status, 'verified') = 'verified' THEN 'missing'
                  ELSE COALESCE(ms.verification_status, 'verified')
                END AS verification_status,
                ms.verification_note AS verification_note,
                COALESCE(ms.revision, 1) AS revision,
                COALESCE(ms.updated_at, memory.confirmed_at) AS updated_at
              FROM local_project_memory AS memory
              LEFT JOIN local_project_memory_sources AS ms
                ON ms.memory_id = memory.id AND ms.repository_id = memory.repository_id
              LEFT JOIN local_agent_sessions AS source
                ON source.local_session_id = memory.source_session_id
                AND source.repository_id = memory.repository_id
                AND source.state <> 2
              WHERE memory.repository_id = ?
                AND (
                  ? = 0
                  OR (
                    memory.status = 'active'
                    AND COALESCE(ms.origin_kind, 'user_decision') <> 'model_suggestion'
                    AND COALESCE(ms.verification_status, 'verified') = 'verified'
                    AND (
                      COALESCE(ms.source_kind, 'session') <> 'session'
                      OR source.local_session_id IS NOT NULL
                    )
                  )
                )
              ORDER BY memory.confirmed_at DESC, memory.id",
        )
        .bind(repository_id)
        .bind(active_only)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Confirms one session-sourced decision and, for a revision, preserves the replaced record.
    /// Legacy compatibility entry point: superseding is restricted to revision 1 so callers
    /// cannot bypass P1 optimistic concurrency checks on revised decisions.
    ///
    /// # Errors
    /// Returns a conflict if the previous record changed or if the active memory budget is full.
    pub async fn insert_project_memory(
        &self,
        entry: &ProjectMemoryEntry,
    ) -> Result<(), SnapshotStoreError> {
        let decision = NewProjectDecision {
            id: entry.id.clone(),
            repository_id: entry.repository_id.clone(),
            kind: entry.kind.clone(),
            text: entry.text.clone(),
            scope_path: entry.scope_path.clone(),
            tags: entry.tags.clone(),
            source_session_id: entry.source_session_id.clone(),
            source_kind: "session".into(),
            source_ref: entry.source_session_id.clone(),
            source_digest: None,
            source_locator: None,
            origin_kind: "user_decision".into(),
            supersedes_id: entry.supersedes_id.clone(),
            expected_revision: entry.supersedes_id.as_ref().map(|_| 1),
            confirmed_at: entry.confirmed_at,
        };
        let _ = self.insert_project_decision(&decision).await?;
        Ok(())
    }

    /// Inserts a session-sourced or non-session project decision with companion provenance
    /// and mandatory atomic CAS check on the superseded entry's revision.
    ///
    /// # Errors
    /// Returns a conflict if the source is invalid, a `model_suggestion` attempts to supersede,
    /// `expected_revision` is missing or mismatches, the superseded decision is no longer active,
    /// or the active memory budget is full.
    #[allow(clippy::too_many_lines)]
    pub async fn insert_project_decision(
        &self,
        input: &NewProjectDecision,
    ) -> Result<ProjectDecisionRecord, SnapshotStoreError> {
        validate_new_decision(input)?;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let stored_session_id = resolve_decision_source_session_in_tx(&mut tx, input).await?;
        let next_revision = supersede_previous_decision_in_tx(&mut tx, input).await?;
        enforce_active_decision_budget_in_tx(
            &mut tx,
            &input.repository_id,
            &input.origin_kind,
            input.text.len(),
        )
        .await?;

        sqlx::query(
            "INSERT INTO local_project_memory
             (id, repository_id, kind, text, scope_path, tags, source_session_id, confirmed_at, supersedes_id, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')",
        )
        .bind(&input.id)
        .bind(&input.repository_id)
        .bind(&input.kind)
        .bind(&input.text)
        .bind(&input.scope_path)
        .bind(&input.tags)
        .bind(stored_session_id)
        .bind(input.confirmed_at)
        .bind(&input.supersedes_id)
        .execute(&mut *tx)
        .await?;

        let source_ref = if input.source_ref.trim().is_empty() {
            stored_session_id
        } else {
            input.source_ref.trim()
        };
        sqlx::query(
            "INSERT INTO local_project_memory_sources
             (memory_id, repository_id, source_kind, source_ref, source_digest, source_locator,
              origin_kind, verification_status, verification_note, revision, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'verified', NULL, ?, ?)",
        )
        .bind(&input.id)
        .bind(&input.repository_id)
        .bind(&input.source_kind)
        .bind(source_ref)
        .bind(&input.source_digest)
        .bind(&input.source_locator)
        .bind(&input.origin_kind)
        .bind(next_revision)
        .bind(input.confirmed_at)
        .execute(&mut *tx)
        .await?;

        let repo_key = resolve_repo_key_for_repository_in(&mut tx, &input.repository_id).await?;
        let summary = serde_json::json!({
            "decisionId": input.id,
            "repositoryId": input.repository_id,
            "kind": input.kind,
            "originKind": input.origin_kind,
            "revision": next_revision,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "decision_saved|{}|{}|{}",
            input.repository_id, input.id, next_revision
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &repo_key,
                repository_id: Some(&input.repository_id),
                object_type: "decision",
                object_id: &input.id,
                revision: next_revision,
                trigger_kind: "decision_saved",
                priority: crate::lead_follow_up::OutboxPriority::Important,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: None,
                topic: None,
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: input.confirmed_at,
            },
        )
        .await?;

        tx.commit().await?;
        Ok(ProjectDecisionRecord {
            id: input.id.clone(),
            repository_id: input.repository_id.clone(),
            kind: input.kind.clone(),
            text: input.text.clone(),
            scope_path: input.scope_path.clone(),
            tags: input.tags.clone(),
            source_session_id: stored_session_id.to_owned(),
            source_available: true,
            status: "active".into(),
            supersedes_id: input.supersedes_id.clone(),
            confirmed_at: input.confirmed_at,
            source_kind: input.source_kind.clone(),
            source_ref: source_ref.to_owned(),
            source_digest: input.source_digest.clone(),
            source_locator: input.source_locator.clone(),
            origin_kind: input.origin_kind.clone(),
            verification_status: "verified".into(),
            verification_note: None,
            revision: next_revision,
            updated_at: input.confirmed_at,
        })
    }

    /// Explicitly confirms a `model_suggestion` candidate as a `user_decision`, or re-verifies
    /// a `needs_review` active decision back to `verified` with mandatory atomic CAS on revision.
    ///
    /// # Errors
    /// Returns a conflict if `expected_revision` is missing or mismatches, the entry is missing
    /// or inactive, or confirming it would exceed the active memory budget.
    #[allow(clippy::too_many_lines)]
    pub async fn confirm_project_decision(
        &self,
        repository_id: &str,
        id: &str,
        expected_revision: Option<i64>,
        new_source_digest: Option<&str>,
        updated_at: i64,
    ) -> Result<ProjectDecisionRecord, SnapshotStoreError> {
        let Some(expected) = expected_revision.filter(|rev| *rev >= 1) else {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "Confirming a project decision requires expected_revision.".into(),
            ));
        };
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let ConfirmDecisionRow {
            status,
            text,
            source_session_id: session_id,
            source_kind,
            origin_kind,
            source_digest: existing_digest,
            revision,
        } = load_confirm_decision_row_in_tx(&mut tx, repository_id, id).await?;
        if status != "active" {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "Only active entries can be confirmed.".into(),
            ));
        }
        if expected != revision {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "The project decision was updated concurrently.".into(),
            ));
        }
        if origin_kind == "model_suggestion" {
            enforce_active_decision_budget_in_tx(
                &mut tx,
                repository_id,
                "user_decision",
                text.len(),
            )
            .await?;
        }
        let next_origin = if origin_kind == "model_suggestion" {
            "user_decision"
        } else {
            origin_kind.as_str()
        };
        let next_revision = revision.saturating_add(1);
        let digest = new_source_digest.map(str::to_owned).or(existing_digest);
        sqlx::query(
            "INSERT INTO local_project_memory_sources
             (memory_id, repository_id, source_kind, source_ref, source_digest, source_locator,
              origin_kind, verification_status, verification_note, revision, updated_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?, 'verified', NULL, ?, ?)
             ON CONFLICT(memory_id) DO UPDATE SET
               origin_kind = excluded.origin_kind,
               source_digest = COALESCE(excluded.source_digest, local_project_memory_sources.source_digest),
               verification_status = 'verified',
               verification_note = NULL,
               revision = excluded.revision,
               updated_at = excluded.updated_at",
        )
        .bind(id)
        .bind(repository_id)
        .bind(&source_kind)
        .bind(if session_id.is_empty() { "manual" } else { session_id.as_str() })
        .bind(&digest)
        .bind(next_origin)
        .bind(next_revision)
        .bind(updated_at)
        .execute(&mut *tx)
        .await?;
        let repo_key = resolve_repo_key_for_repository_in(&mut tx, repository_id).await?;
        let summary = serde_json::json!({
            "decisionId": id,
            "repositoryId": repository_id,
            "revision": next_revision,
            "originKind": next_origin,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "decision_confirmed|{repository_id}|{id}|{next_revision}"
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &repo_key,
                repository_id: Some(repository_id),
                object_type: "decision",
                object_id: id,
                revision: next_revision,
                trigger_kind: "decision_confirmed",
                priority: crate::lead_follow_up::OutboxPriority::Important,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: None,
                topic: None,
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: updated_at,
            },
        )
        .await?;
        tx.commit().await?;

        self.list_project_decisions(repository_id, false)
            .await?
            .into_iter()
            .find(|item| item.id == id)
            .ok_or_else(|| {
                SnapshotStoreError::KnowledgeConflict(
                    "The confirmed project decision could not be reloaded.".into(),
                )
            })
    }

    /// Marks an active decision's companion verification status (for example `needs_review`
    /// when a referenced document is modified, renamed, or deleted). Never deletes the entry.
    ///
    /// # Errors
    /// Returns a `SQLite` error or conflict if the status value is invalid.
    pub async fn mark_project_decision_verification(
        &self,
        repository_id: &str,
        id: &str,
        verification_status: &str,
        note: Option<&str>,
        updated_at: i64,
    ) -> Result<bool, SnapshotStoreError> {
        if !valid_verification_status(verification_status) {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "Invalid verification status.".into(),
            ));
        }
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let existing: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT m.source_session_id, ms.verification_status
             FROM local_project_memory AS m
             LEFT JOIN local_project_memory_sources AS ms
               ON ms.memory_id = m.id AND ms.repository_id = m.repository_id
             WHERE m.repository_id = ? AND m.id = ? AND m.status = 'active'",
        )
        .bind(repository_id)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((session_id, current_status)) = existing else {
            tx.rollback().await?;
            return Ok(false);
        };
        if current_status.as_deref() == Some(verification_status) && note.is_none() {
            tx.rollback().await?;
            return Ok(false);
        }
        sqlx::query(
            "INSERT INTO local_project_memory_sources
             (memory_id, repository_id, source_kind, source_ref, source_digest, source_locator,
              origin_kind, verification_status, verification_note, revision, updated_at)
             VALUES (?, ?, 'session', ?, NULL, NULL, 'user_decision', ?, ?, 1, ?)
             ON CONFLICT(memory_id) DO UPDATE SET
               verification_status = excluded.verification_status,
               verification_note = excluded.verification_note,
               updated_at = excluded.updated_at",
        )
        .bind(id)
        .bind(repository_id)
        .bind(&session_id)
        .bind(verification_status)
        .bind(note)
        .bind(updated_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(true)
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
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let affected = sqlx::query(
            "UPDATE local_project_memory SET status='revoked'
             WHERE repository_id=? AND id=? AND status='active'",
        )
        .bind(repository_id)
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if affected > 0 {
            let now_ms = chrono::Utc::now().timestamp_millis();
            let repo_key = resolve_repo_key_for_repository_in(&mut tx, repository_id).await?;
            let summary = serde_json::json!({
                "decisionId": id,
                "repositoryId": repository_id,
                "status": "revoked",
            })
            .to_string();
            let digest = crate::lead_follow_up::sha256_hex(&format!(
                "decision_revoked|{repository_id}|{id}|{now_ms}"
            ));
            crate::lead_follow_up::emit_outbox_event_in(
                &mut tx,
                &crate::lead_follow_up::NewLeadOutboxEvent {
                    repo_key: &repo_key,
                    repository_id: Some(repository_id),
                    object_type: "decision",
                    object_id: id,
                    revision: now_ms,
                    trigger_kind: "decision_revoked",
                    priority: crate::lead_follow_up::OutboxPriority::Critical,
                    evidence_digest: &digest,
                    scope_json: "{}",
                    summary_json: &summary,
                    root_requirement_id: None,
                    milestone_id: None,
                    topic: None,
                    task_id: None,
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: now_ms,
                },
            )
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Reads the independent project brief for a repository, if one has been saved.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the brief cannot be read.
    pub async fn get_project_brief(
        &self,
        repository_id: &str,
    ) -> Result<Option<ProjectBrief>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT repository_id, repo_key, goal, principles, scope_summary, exclusions, revision, updated_at
             FROM local_project_briefs
             WHERE repository_id = ?",
        )
        .bind(repository_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Saves the independent project brief with atomic CAS on `expected_revision`.
    ///
    /// # Errors
    /// Returns a conflict if another writer updated the brief concurrently.
    pub async fn save_project_brief(
        &self,
        brief: &ProjectBrief,
        expected_revision: Option<i64>,
    ) -> Result<ProjectBrief, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let current_rev: Option<i64> =
            sqlx::query_scalar("SELECT revision FROM local_project_briefs WHERE repository_id = ?")
                .bind(&brief.repository_id)
                .fetch_optional(&mut *tx)
                .await?;
        let observed = current_rev.unwrap_or(0);
        if expected_revision.is_some_and(|expected| expected != observed) {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "The project brief was updated concurrently.".into(),
            ));
        }
        let next_revision = observed.saturating_add(1);
        sqlx::query(
            "INSERT INTO local_project_briefs
             (repository_id, repo_key, goal, principles, scope_summary, exclusions, revision, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(repository_id) DO UPDATE SET
               repo_key = COALESCE(excluded.repo_key, local_project_briefs.repo_key),
               goal = excluded.goal,
               principles = excluded.principles,
               scope_summary = excluded.scope_summary,
               exclusions = excluded.exclusions,
               revision = excluded.revision,
               updated_at = excluded.updated_at",
        )
        .bind(&brief.repository_id)
        .bind(&brief.repo_key)
        .bind(&brief.goal)
        .bind(&brief.principles)
        .bind(&brief.scope_summary)
        .bind(&brief.exclusions)
        .bind(next_revision)
        .bind(brief.updated_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(ProjectBrief {
            revision: next_revision,
            ..brief.clone()
        })
    }

    /// Reads the project-level cross-engine sharing policy, or returns restrictive defaults.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the policy cannot be read.
    pub async fn get_project_sharing_policy(
        &self,
        repository_id: &str,
    ) -> Result<ProjectSharingPolicy, SnapshotStoreError> {
        let row: Option<ProjectSharingPolicyRow> = sqlx::query_as(
            "SELECT repository_id, repo_key, allowed_engines_json, redaction_level,
                    allow_raw_logs, allow_raw_screenshots, allow_absolute_paths,
                    allow_project_docs, revision, updated_at
             FROM local_project_sharing_policy
             WHERE repository_id = ?",
        )
        .bind(repository_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map_or_else(
            || ProjectSharingPolicy::default_for(repository_id),
            Into::into,
        ))
    }

    /// Saves the project-level cross-engine sharing policy with atomic CAS on `expected_revision`.
    ///
    /// # Errors
    /// Returns a conflict if the redaction level is invalid or another writer updated the policy.
    #[allow(clippy::too_many_lines)]
    pub async fn save_project_sharing_policy(
        &self,
        policy: &ProjectSharingPolicy,
        expected_revision: Option<i64>,
    ) -> Result<ProjectSharingPolicy, SnapshotStoreError> {
        if !matches!(policy.redaction_level.as_str(), "strict" | "standard") {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "Unsupported sharing policy redaction level.".into(),
            ));
        }
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let current_rev: Option<i64> = sqlx::query_scalar(
            "SELECT revision FROM local_project_sharing_policy WHERE repository_id = ?",
        )
        .bind(&policy.repository_id)
        .fetch_optional(&mut *tx)
        .await?;
        let observed = current_rev.unwrap_or(0);
        if expected_revision.is_some_and(|expected| expected != observed) {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "The project sharing policy was updated concurrently.".into(),
            ));
        }
        let next_revision = observed.saturating_add(1);
        let allowed_json = serde_json::to_string(&policy.allowed_engines)?;
        sqlx::query(
            "INSERT INTO local_project_sharing_policy
             (repository_id, repo_key, allowed_engines_json, redaction_level,
              allow_raw_logs, allow_raw_screenshots, allow_absolute_paths,
              allow_project_docs, revision, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(repository_id) DO UPDATE SET
               repo_key = COALESCE(excluded.repo_key, local_project_sharing_policy.repo_key),
               allowed_engines_json = excluded.allowed_engines_json,
               redaction_level = excluded.redaction_level,
               allow_raw_logs = excluded.allow_raw_logs,
               allow_raw_screenshots = excluded.allow_raw_screenshots,
               allow_absolute_paths = excluded.allow_absolute_paths,
               allow_project_docs = excluded.allow_project_docs,
               revision = excluded.revision,
               updated_at = excluded.updated_at",
        )
        .bind(&policy.repository_id)
        .bind(&policy.repo_key)
        .bind(&allowed_json)
        .bind(&policy.redaction_level)
        .bind(policy.allow_raw_logs)
        .bind(policy.allow_raw_screenshots)
        .bind(policy.allow_absolute_paths)
        .bind(policy.allow_project_docs)
        .bind(next_revision)
        .bind(policy.updated_at)
        .execute(&mut *tx)
        .await?;
        let repo_key = policy
            .repo_key
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(resolve_repo_key_for_repository_in(&mut tx, &policy.repository_id).await?);
        let summary = serde_json::json!({
            "repositoryId": policy.repository_id,
            "revision": next_revision,
            "allowedEngines": policy.allowed_engines,
            "redactionLevel": policy.redaction_level,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "sharing_policy|{}|{}|{}",
            policy.repository_id, next_revision, allowed_json
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &repo_key,
                repository_id: Some(&policy.repository_id),
                object_type: "policy",
                object_id: &policy.repository_id,
                revision: next_revision,
                trigger_kind: "sharing_policy_changed",
                priority: crate::lead_follow_up::OutboxPriority::Critical,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: None,
                topic: None,
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: policy.updated_at,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(ProjectSharingPolicy {
            revision: next_revision,
            ..policy.clone()
        })
    }

    /// Records which project decisions, scope, and sharing policy revision a native session saw.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the binding cannot be saved.
    pub async fn record_project_context_session(
        &self,
        binding: &ProjectContextSessionBinding,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            "INSERT INTO local_project_context_sessions
             (repository_id, local_session_id, engine, scope_key, context_digest,
              memory_ids_json, policy_revision, bound_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(repository_id, local_session_id) DO UPDATE SET
               engine = excluded.engine,
               scope_key = excluded.scope_key,
               context_digest = excluded.context_digest,
               memory_ids_json = excluded.memory_ids_json,
               policy_revision = excluded.policy_revision,
               bound_at = excluded.bound_at",
        )
        .bind(&binding.repository_id)
        .bind(&binding.local_session_id)
        .bind(&binding.engine)
        .bind(&binding.scope_key)
        .bind(&binding.context_digest)
        .bind(&binding.memory_ids_json)
        .bind(binding.policy_revision)
        .bind(binding.bound_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Reads the stored project context binding for a native session.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the binding cannot be read.
    pub async fn get_project_context_session(
        &self,
        repository_id: &str,
        local_session_id: &str,
    ) -> Result<Option<ProjectContextSessionBinding>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT repository_id, local_session_id, engine, scope_key, context_digest,
                    memory_ids_json, policy_revision, bound_at
             FROM local_project_context_sessions
             WHERE repository_id = ? AND local_session_id = ?",
        )
        .bind(repository_id)
        .bind(local_session_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Checks whether a native session still holds revoked, superseded, needs-review,
    /// cross-scope, context-drifted, or policy-drifted material. Returns `Some(reason)` when
    /// a fresh constrained session must be started instead of resuming.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the session binding or referenced memories cannot be checked.
    pub async fn check_project_context_session_invalidated(
        &self,
        repository_id: &str,
        local_session_id: &str,
        current_scope_key: &str,
        current_policy_revision: i64,
        current_context_digest: Option<&str>,
    ) -> Result<Option<String>, SnapshotStoreError> {
        let Some(binding) = self
            .get_project_context_session(repository_id, local_session_id)
            .await?
        else {
            return Ok(None);
        };
        if binding.policy_revision != current_policy_revision {
            return Ok(Some("policy_changed".into()));
        }
        // Strict scope comparison: an empty scope must never bypass a non-empty bound scope.
        if binding.scope_key != current_scope_key {
            return Ok(Some("scope_changed".into()));
        }
        if let Some(digest) = current_context_digest
            && !digest.is_empty()
            && binding.context_digest != digest
        {
            return Ok(Some("context_changed".into()));
        }
        let has_invalid_memory: bool = sqlx::query_scalar(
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
        .bind(&binding.memory_ids_json)
        .bind(repository_id)
        .fetch_one(&self.pool)
        .await?;
        if has_invalid_memory {
            return Ok(Some("memory_revoked".into()));
        }
        Ok(None)
    }

    /// Atomically pins the project context snapshot for an approved `(task_id, task_revision)`
    /// on first dispatch, or verifies that a subsequent step still matches the pinned snapshot.
    /// Returns `Some(reason)` when decisions, brief, sharing policy, or context digest changed
    /// after approval so running tasks never hot-swap context without re-approval.
    ///
    /// # Errors
    /// Returns a `SQLite` error if the pin cannot be read or written.
    pub async fn pin_or_verify_project_task_context(
        &self,
        pin: &ProjectTaskContextPin,
    ) -> Result<Option<String>, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let existing: Option<ProjectTaskContextPin> = sqlx::query_as(
            "SELECT repository_id, task_id, task_revision, decision_revisions_json,
                    brief_revision, policy_revision, context_digest, pinned_at
             FROM local_project_task_context_pins
             WHERE repository_id = ? AND task_id = ? AND task_revision = ?",
        )
        .bind(&pin.repository_id)
        .bind(&pin.task_id)
        .bind(pin.task_revision)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(pinned) = existing {
            tx.commit().await?;
            if pinned.policy_revision != pin.policy_revision {
                return Ok(Some("policy_changed".into()));
            }
            if pinned.brief_revision != pin.brief_revision {
                return Ok(Some("brief_changed".into()));
            }
            if pinned.decision_revisions_json != pin.decision_revisions_json {
                return Ok(Some("decisions_changed".into()));
            }
            if pinned.context_digest != pin.context_digest {
                return Ok(Some("context_changed".into()));
            }
            return Ok(None);
        }
        sqlx::query(
            "INSERT INTO local_project_task_context_pins
             (repository_id, task_id, task_revision, decision_revisions_json,
              brief_revision, policy_revision, context_digest, pinned_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&pin.repository_id)
        .bind(&pin.task_id)
        .bind(pin.task_revision)
        .bind(&pin.decision_revisions_json)
        .bind(pin.brief_revision)
        .bind(pin.policy_revision)
        .bind(&pin.context_digest)
        .bind(pin.pinned_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(None)
    }

    /// Verifies that a personal, non-deleted discussion or proposal record exists in the exact
    /// same project (`scope_key == JSON.stringify([repo_key, project_root])`), excluding UI
    /// navigation records and preventing cross-project spoofing by identically named repos.
    ///
    /// # Errors
    /// Returns a `SQLite` or serialization error if `workspace_records` cannot be queried.
    pub async fn verify_discussion_source_exists(
        &self,
        repo_key: &str,
        project_root: &str,
        source_ref: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let repo_key = repo_key.trim();
        let project_root = project_root.trim();
        let trimmed = source_ref.trim();
        if repo_key.is_empty()
            || project_root.is_empty()
            || trimmed.is_empty()
            || trimmed == "navigation"
        {
            return Ok(false);
        }
        let expected_scope_key = serde_json::to_string(&[repo_key, project_root])?;
        Ok(sqlx::query_scalar(
            "SELECT EXISTS (
               SELECT 1 FROM workspace_records
               WHERE entity_type IN ('agent_discussion', 'agent_proposal')
                 AND workspace_id = 'personal'
                 AND visibility = 'personal'
                 AND deleted_at IS NULL
                 AND scope_key = ?1
                 AND record_key <> 'navigation'
                 AND (
                   record_key = ?2
                   OR (json_valid(payload_json) AND json_extract(payload_json, '$.topic') = ?2)
                 )
             )",
        )
        .bind(&expected_scope_key)
        .bind(trimmed)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Verifies that a completed pipeline run or persisted orchestrator artifact exists for the
    /// exact same project (`repo_key` + `project_root` / worktree binding). Orchestrator plans
    /// themselves are NOT verification results and are intentionally rejected.
    ///
    /// # Errors
    /// Returns a `SQLite` error if local verification tables cannot be queried.
    pub async fn verify_verification_source_exists(
        &self,
        repo_key: &str,
        project_root: &str,
        source_ref: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let repo_key = repo_key.trim();
        let project_root = project_root.trim();
        let trimmed = source_ref.trim();
        if repo_key.is_empty() || project_root.is_empty() || trimmed.is_empty() {
            return Ok(false);
        }
        Ok(sqlx::query_scalar(
            "SELECT
               EXISTS (
                 SELECT 1
                 FROM local_pipeline_runs AS r
                 JOIN local_pipeline_plans AS p
                   ON p.plan_id = r.plan_id AND p.plan_version = r.plan_version
                 WHERE r.id = ?1
                   AND r.state = 'completed'
                   AND p.repo_key = ?2
                   AND (
                     p.worktree_path = ?3
                     OR (json_valid(p.execution_json) AND json_extract(p.execution_json, '$.projectPath') = ?3)
                   )
               )
               OR EXISTS (
                 SELECT 1
                 FROM local_orchestrator_artifacts AS a
                 WHERE a.id = ?1
                   AND a.repo_key = ?2
                   AND (
                     (
                       a.plan_id IS NULL
                       AND (
                         NOT json_valid(a.payload_json)
                         OR json_extract(a.payload_json, '$.worktreePath') IS NULL
                         OR json_extract(a.payload_json, '$.worktreePath') = ?3
                       )
                     )
                     OR EXISTS (
                       SELECT 1 FROM local_pipeline_plans AS p
                       WHERE p.plan_id = a.plan_id
                         AND p.repo_key = ?2
                         AND (
                           p.worktree_path = ?3
                           OR (json_valid(p.execution_json) AND json_extract(p.execution_json, '$.projectPath') = ?3)
                         )
                     )
                     OR EXISTS (
                       SELECT 1 FROM local_orchestrator_plans AS op
                       WHERE op.id = a.plan_id
                         AND op.repo_key = ?2
                         AND op.worktree_path = ?3
                     )
                   )
               )
               OR EXISTS (
                 SELECT 1 FROM local_verification_evidence AS ev
                 WHERE ev.id = ?1
                   AND ev.repo_key = ?2
               )
               OR EXISTS (
                 SELECT 1 FROM local_product_feedback AS fb
                 WHERE fb.id = ?1
                   AND fb.repo_key = ?2
               )",
        )
        .bind(trimmed)
        .bind(repo_key)
        .bind(project_root)
        .fetch_one(&self.pool)
        .await?)
    }
}

#[cfg(test)]
mod tests {
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use uuid::Uuid;

    use crate::{
        LOCAL_SCHEMA_VERSION, LocalSnapshotStore, SnapshotStoreError,
        agent_handoffs::LocalAgentHandoff,
        local_agent_sessions::{LocalAgentSession, LocalAgentSessionState, SessionUpdate},
        project_memory::{
            NewProjectDecision, ProjectBrief, ProjectContextSessionBinding, ProjectMemoryEntry,
            ProjectSharingPolicy, ProjectTaskContextPin,
        },
    };

    struct TempDirGuard(std::path::PathBuf);

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn handoff_pack(repository_id: &str, memory_ids: &str) -> LocalAgentHandoff {
        LocalAgentHandoff {
            id: format!("h-{}", Uuid::new_v4()),
            repository_id: repository_id.to_owned(),
            source_session_id: "src-1".into(),
            target_session_id: None,
            target_engine: "claude_code".into(),
            task_id: "task-1".into(),
            task_revision: 1,
            task_repo_key: "rk".into(),
            read_only: true,
            worktree_id: "wt".into(),
            head_commit: Some("abc".into()),
            fingerprint: "fp".into(),
            schema_version: 1,
            content: "handoff body".into(),
            memory_ids: memory_ids.to_owned(),
            checkpoint_signature: "sig".into(),
            memory_revoked: false,
            state: "draft".into(),
            created_at: 100,
        }
    }

    fn sample_decision(
        id: &str,
        repository_id: &str,
        text: &str,
        supersedes_id: Option<&str>,
        expected_revision: Option<i64>,
    ) -> NewProjectDecision {
        NewProjectDecision {
            id: id.to_owned(),
            repository_id: repository_id.to_owned(),
            kind: "decision".to_owned(),
            text: text.to_owned(),
            scope_path: String::new(),
            tags: "p1".to_owned(),
            source_session_id: String::new(),
            source_kind: "discussion".to_owned(),
            source_ref: "topic-filters".to_owned(),
            source_digest: None,
            source_locator: Some("turn-1".to_owned()),
            origin_kind: "user_decision".to_owned(),
            supersedes_id: supersedes_id.map(str::to_owned),
            expected_revision,
            confirmed_at: 1_700_000_000_000,
        }
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p1_a3_dual_connection_concurrent_cas_supersede_has_single_winner() {
        let dir = TempDirGuard::new("nodal-p1-cas");
        let db_path = dir.0.join("local.sqlite3");

        let store_a = LocalSnapshotStore::open_path(&db_path)
            .await
            .expect("open store A");
        let store_b = LocalSnapshotStore::open_path(&db_path)
            .await
            .expect("open store B");

        let repo = "repo-cas-1";
        let mut active = store_a
            .insert_project_decision(&sample_decision(
                "dec-0",
                repo,
                "Preserve filters",
                None,
                None,
            ))
            .await
            .expect("seed decision");
        assert_eq!(active.revision, 1);

        // 12 concurrent rounds across two separate SQLite connections competing on the same revision.
        for round in 1..=12_i64 {
            let expected = active.revision;
            let parent_id = active.id.clone();
            let candidate_a = sample_decision(
                &format!("dec-{round}-a"),
                repo,
                &format!("Revision {round} from A"),
                Some(&parent_id),
                Some(expected),
            );
            let candidate_b = sample_decision(
                &format!("dec-{round}-b"),
                repo,
                &format!("Revision {round} from B"),
                Some(&parent_id),
                Some(expected),
            );
            let (res_a, res_b) = tokio::join!(
                store_a.insert_project_decision(&candidate_a),
                store_b.insert_project_decision(&candidate_b),
            );
            let winner = match (res_a, res_b) {
                (Ok(win), Err(SnapshotStoreError::KnowledgeConflict(_)))
                | (Err(SnapshotStoreError::KnowledgeConflict(_)), Ok(win)) => win,
                other => panic!(
                    "round {round}: expected exactly 1 CAS winner and 1 conflict, got {other:?}"
                ),
            };
            assert_eq!(winner.revision, expected + 1);
            assert_eq!(winner.supersedes_id.as_deref(), Some(parent_id.as_str()));
            active = winner;
        }

        let all = store_a
            .list_project_decisions(repo, false)
            .await
            .expect("list all decisions");
        let active_items: Vec<_> = all.iter().filter(|d| d.status == "active").collect();
        let superseded_items: Vec<_> = all.iter().filter(|d| d.status == "superseded").collect();
        assert_eq!(active_items.len(), 1);
        assert_eq!(active_items[0].id, active.id);
        assert_eq!(active_items[0].revision, 13);
        assert_eq!(superseded_items.len(), 12);

        // Dual-connection CAS on ProjectBrief and ProjectSharingPolicy.
        let brief_v1 = store_a
            .save_project_brief(
                &ProjectBrief {
                    repository_id: repo.to_owned(),
                    repo_key: Some("repo-key".into()),
                    goal: "Initial goal".into(),
                    principles: "Strict safety".into(),
                    scope_summary: "Desktop".into(),
                    exclusions: "No deploy".into(),
                    revision: 0,
                    updated_at: 100,
                },
                None,
            )
            .await
            .expect("save initial brief");
        assert_eq!(brief_v1.revision, 1);
        let brief_a = ProjectBrief {
            goal: "Goal A".into(),
            updated_at: 200,
            ..brief_v1.clone()
        };
        let brief_b = ProjectBrief {
            goal: "Goal B".into(),
            updated_at: 201,
            ..brief_v1.clone()
        };
        let (b1, b2) = tokio::join!(
            store_a.save_project_brief(&brief_a, Some(1)),
            store_b.save_project_brief(&brief_b, Some(1)),
        );
        assert!(matches!(
            (b1, b2),
            (Ok(_), Err(SnapshotStoreError::KnowledgeConflict(_)))
                | (Err(SnapshotStoreError::KnowledgeConflict(_)), Ok(_))
        ));

        let pol_v1 = store_a
            .save_project_sharing_policy(
                &ProjectSharingPolicy {
                    allowed_engines: vec!["codex".into()],
                    updated_at: 100,
                    ..ProjectSharingPolicy::default_for(repo)
                },
                None,
            )
            .await
            .expect("save initial policy");
        assert_eq!(pol_v1.revision, 1);
        let pol_a = ProjectSharingPolicy {
            allowed_engines: vec!["codex".into(), "claude_code".into()],
            updated_at: 200,
            ..pol_v1.clone()
        };
        let pol_b = ProjectSharingPolicy {
            allowed_engines: vec!["codex".into(), "antigravity".into()],
            updated_at: 201,
            ..pol_v1.clone()
        };
        let (p1, p2) = tokio::join!(
            store_a.save_project_sharing_policy(&pol_a, Some(1)),
            store_b.save_project_sharing_policy(&pol_b, Some(1)),
        );
        assert!(matches!(
            (p1, p2),
            (Ok(_), Err(SnapshotStoreError::KnowledgeConflict(_)))
                | (Err(SnapshotStoreError::KnowledgeConflict(_)), Ok(_))
        ));

        store_a.pool.close().await;
        store_b.pool.close().await;
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p1_a5_legacy_v15_upgrade_preserves_memories_handoffs_and_validates_vacuum_backup() {
        let dir = TempDirGuard::new("nodal-p1-v15");
        let db_path = dir.0.join("model.sqlite3");
        let options = SqliteConnectOptions::new()
            .filename(&db_path)
            .create_if_missing(true);
        let legacy_pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .expect("create legacy v15 sqlite");

        // Construct a realistic v15 schema with sessions, memories (active, deleted-source, revoked, superseded),
        // and handoffs, WITHOUT the new v16 tables.
        sqlx::raw_sql(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE local_agent_sessions (
                 local_session_id TEXT PRIMARY KEY NOT NULL,
                 repository_id TEXT NOT NULL,
                 engine TEXT NOT NULL,
                 profile TEXT NOT NULL,
                 provider_session_id TEXT,
                 source TEXT NOT NULL,
                 title TEXT NOT NULL,
                 cwd TEXT,
                 worktree_path TEXT,
                 worktree_id TEXT,
                 branch TEXT,
                 role_id TEXT,
                 task_id TEXT,
                 compare_run_id TEXT,
                 pipeline_read_only INTEGER NOT NULL DEFAULT 0,
                 updated_at INTEGER NOT NULL,
                 state INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE local_project_memory (
                 id TEXT PRIMARY KEY NOT NULL,
                 repository_id TEXT NOT NULL,
                 kind TEXT NOT NULL,
                 text TEXT NOT NULL,
                 scope_path TEXT NOT NULL,
                 tags TEXT NOT NULL,
                 source_session_id TEXT NOT NULL,
                 status TEXT NOT NULL CHECK(status IN ('active', 'superseded', 'revoked')),
                 supersedes_id TEXT,
                 confirmed_at INTEGER NOT NULL
             );
             CREATE TABLE local_agent_handoffs (
                 id TEXT PRIMARY KEY NOT NULL,
                 repository_id TEXT NOT NULL,
                 source_session_id TEXT NOT NULL,
                 target_session_id TEXT UNIQUE,
                 target_engine TEXT NOT NULL,
                 task_id TEXT NOT NULL,
                 task_revision INTEGER NOT NULL,
                 task_repo_key TEXT NOT NULL,
                 read_only INTEGER NOT NULL,
                 worktree_id TEXT NOT NULL,
                 head_commit TEXT,
                 fingerprint TEXT NOT NULL,
                 schema_version INTEGER NOT NULL,
                 content TEXT NOT NULL,
                 memory_ids TEXT NOT NULL,
                 checkpoint_signature TEXT NOT NULL,
                 state TEXT NOT NULL CHECK(state IN ('draft', 'uncertain', 'acknowledged')),
                 created_at INTEGER NOT NULL
             );
             INSERT INTO local_agent_sessions
               (local_session_id, repository_id, engine, profile, source, title, updated_at, state)
             VALUES
               ('sess-live', 'repo-legacy', 'codex', 'default', 'nodal', 'Live', 100, 0),
               ('sess-deleted', 'repo-legacy', 'codex', 'default', 'nodal', 'Deleted', 90, 2);
             INSERT INTO local_project_memory
               (id, repository_id, kind, text, scope_path, tags, source_session_id, status, supersedes_id, confirmed_at)
             VALUES
               ('mem-active', 'repo-legacy', 'decision', 'Keep pagination', '', '', 'sess-live', 'active', NULL, 100),
               ('mem-orphan', 'repo-legacy', 'decision', 'Old session rule', '', '', 'sess-deleted', 'active', NULL, 95),
               ('mem-revoked', 'repo-legacy', 'constraint', 'Revoked rule', '', '', 'sess-live', 'revoked', NULL, 90),
               ('mem-sup', 'repo-legacy', 'decision', 'Superseded rule', '', '', 'sess-live', 'superseded', NULL, 80);
             INSERT INTO local_agent_handoffs
               (id, repository_id, source_session_id, target_engine, task_id, task_revision, task_repo_key,
                read_only, worktree_id, head_commit, fingerprint, schema_version, content, memory_ids,
                checkpoint_signature, state, created_at)
             VALUES
               ('h-ok', 'repo-legacy', 'sess-live', 'claude_code', 't1', 1, 'k1', 1, 'wt1', 'abc', 'fp1', 1, 'ok', '[\"mem-active\"]', 'sig1', 'draft', 100),
               ('h-revoked', 'repo-legacy', 'sess-live', 'claude_code', 't1', 1, 'k1', 1, 'wt1', 'abc', 'fp1', 1, 'bad', '[\"mem-revoked\"]', 'sig2', 'draft', 101),
               ('h-orphan', 'repo-legacy', 'sess-live', 'claude_code', 't1', 1, 'k1', 1, 'wt1', 'abc', 'fp1', 1, 'bad', '[\"mem-orphan\"]', 'sig3', 'draft', 102);
             PRAGMA user_version = 15;",
        )
        .execute(&legacy_pool)
        .await
        .expect("seed legacy v15 database");
        legacy_pool.close().await;

        let store = LocalSnapshotStore::open_path(&db_path)
            .await
            .expect("upgrade legacy v15 db to v16");

        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&store.pool)
            .await
            .expect("read user_version");
        assert_eq!(version, LOCAL_SCHEMA_VERSION);

        // Verify pre-v15 VACUUM INTO backup exists and passes PRAGMA quick_check.
        let backup_path = db_path.with_extension("pre-v15.bak");
        assert!(backup_path.exists(), "expected pre-v15 backup file");
        let backup_pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&backup_path)
                    .read_only(true),
            )
            .await
            .expect("open pre-v15 backup");
        let quick_check: String = sqlx::query_scalar("PRAGMA quick_check")
            .fetch_one(&backup_pool)
            .await
            .expect("run PRAGMA quick_check on backup");
        assert_eq!(quick_check, "ok");
        backup_pool.close().await;

        // Legacy memory visibility and deleted-session semantics remain unchanged.
        let active_legacy = store
            .list_project_memory("repo-legacy", true)
            .await
            .expect("list active legacy memory");
        assert_eq!(active_legacy.len(), 1);
        assert_eq!(active_legacy[0].id, "mem-active");
        assert!(active_legacy[0].source_available);

        let all_decisions = store
            .list_project_decisions("repo-legacy", false)
            .await
            .expect("list all upgraded decisions");
        let orphan = all_decisions.iter().find(|d| d.id == "mem-orphan").unwrap();
        assert!(!orphan.source_available);
        assert_eq!(orphan.source_kind, "session");
        assert_eq!(orphan.origin_kind, "user_decision");

        // Legacy handoff revocation checks stay exact.
        assert!(
            !store
                .handoff_has_revoked_memory(&handoff_pack("repo-legacy", r#"["mem-active"]"#))
                .await
                .unwrap()
        );
        assert!(
            store
                .handoff_has_revoked_memory(&handoff_pack("repo-legacy", r#"["mem-revoked"]"#))
                .await
                .unwrap()
        );
        assert!(
            store
                .handoff_has_revoked_memory(&handoff_pack("repo-legacy", r#"["mem-orphan"]"#))
                .await
                .unwrap()
        );

        store.pool.close().await;
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p1_a5_non_session_decisions_never_fake_sessions_and_work_with_handoffs_and_session_replace()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-nonsess";

        // Insert a non-session decision (discussion source, empty source_session_id).
        let doc_dec = store
            .insert_project_decision(&NewProjectDecision {
                id: "dec-doc".into(),
                repository_id: repo.into(),
                kind: "constraint".into(),
                text: "Preserve export sorting".into(),
                scope_path: "src/export".into(),
                tags: "export".into(),
                source_session_id: String::new(),
                source_kind: "document".into(),
                source_ref: "docs/EXPORT.md".into(),
                source_digest: Some("sha-1".into()),
                source_locator: Some("L10".into()),
                origin_kind: "user_decision".into(),
                supersedes_id: None,
                expected_revision: None,
                confirmed_at: 100,
            })
            .await
            .expect("insert non-session decision");
        assert!(doc_dec.source_available);
        assert_eq!(doc_dec.source_session_id, "");

        // Zero fake rows in local_agent_sessions.
        let session_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM local_agent_sessions WHERE repository_id = ?")
                .bind(repo)
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(session_count, 0);

        // Verified non-session decision is accepted by handoff_has_revoked_memory & claim_agent_handoff.
        assert!(
            !store
                .handoff_has_revoked_memory(&handoff_pack(repo, r#"["dec-doc"]"#))
                .await
                .unwrap()
        );

        let target = LocalAgentSession {
            local_session_id: "target-1".into(),
            repository_id: repo.into(),
            engine: "claude_code".into(),
            profile: "default".into(),
            provider_session_id: None,
            source: "nodal".into(),
            title: "Handoff target".into(),
            cwd: None,
            worktree_path: None,
            worktree_id: None,
            branch: None,
            role_id: None,
            task_id: None,
            compare_run_id: None,
            pipeline_read_only: false,
            updated_at: 100,
            state: LocalAgentSessionState::Active,
        };
        let handoff = LocalAgentHandoff {
            id: "handoff-1".into(),
            repository_id: repo.into(),
            source_session_id: "src-1".into(),
            target_session_id: None,
            target_engine: "claude_code".into(),
            task_id: "task-1".into(),
            task_revision: 1,
            task_repo_key: "rk".into(),
            read_only: true,
            worktree_id: "wt".into(),
            head_commit: Some("abc".into()),
            fingerprint: "fp".into(),
            schema_version: 1,
            content: "handoff body".into(),
            memory_ids: r#"["dec-doc"]"#.into(),
            checkpoint_signature: "sig".into(),
            memory_revoked: false,
            state: "draft".into(),
            created_at: 100,
        };
        store.insert_agent_handoff(&handoff).await.unwrap();
        assert!(
            store
                .bind_agent_handoff_target(&handoff, &target)
                .await
                .unwrap()
        );
        assert!(
            store
                .claim_agent_handoff(&handoff, "target-1")
                .await
                .unwrap()
        );

        // Marking non-session decision needs_review causes handoff_has_revoked_memory to flag it.
        assert!(
            store
                .mark_project_decision_verification(
                    repo,
                    "dec-doc",
                    "needs_review",
                    Some("source_digest_changed"),
                    200,
                )
                .await
                .unwrap()
        );
        assert!(
            store
                .handoff_has_revoked_memory(&handoff_pack(repo, r#"["dec-doc"]"#))
                .await
                .unwrap()
        );

        // Unconfirmed model_suggestion is also rejected by handoff_has_revoked_memory.
        let suggestion = store
            .insert_project_decision(&NewProjectDecision {
                id: "dec-sugg".into(),
                repository_id: repo.into(),
                kind: "convention".into(),
                text: "Unconfirmed model suggestion".into(),
                scope_path: String::new(),
                tags: String::new(),
                source_session_id: String::new(),
                source_kind: "manual".into(),
                source_ref: "agent".into(),
                source_digest: None,
                source_locator: None,
                origin_kind: "model_suggestion".into(),
                supersedes_id: None,
                expected_revision: None,
                confirmed_at: 210,
            })
            .await
            .unwrap();
        assert!(
            store
                .handoff_has_revoked_memory(&handoff_pack(
                    repo,
                    &format!(r#"["{}"]"#, suggestion.id)
                ))
                .await
                .unwrap()
        );

        // Session replacement updates session-sourced decisions and context session bindings
        // without ever touching non-session decisions.
        let mut sess_old = target.clone();
        sess_old.local_session_id = "sess-old".into();
        sess_old.provider_session_id = Some("prov-1".into());
        store
            .save_local_agent_sessions(vec![SessionUpdate {
                session: sess_old,
                run_id: None,
                run_scope_key: None,
                verified_native_age: true,
            }])
            .await
            .unwrap();
        store
            .insert_project_decision(&NewProjectDecision {
                id: "dec-sess".into(),
                repository_id: repo.into(),
                kind: "decision".into(),
                text: "Session decision".into(),
                scope_path: String::new(),
                tags: String::new(),
                source_session_id: "sess-old".into(),
                source_kind: "session".into(),
                source_ref: "sess-old".into(),
                source_digest: None,
                source_locator: None,
                origin_kind: "user_decision".into(),
                supersedes_id: None,
                expected_revision: None,
                confirmed_at: 220,
            })
            .await
            .unwrap();
        store
            .record_project_context_session(&ProjectContextSessionBinding {
                repository_id: repo.into(),
                local_session_id: "sess-old".into(),
                engine: "claude_code".into(),
                scope_key: "src/export".into(),
                context_digest: "ctx-1".into(),
                memory_ids_json: r#"["dec-sess"]"#.into(),
                policy_revision: 0,
                bound_at: 220,
            })
            .await
            .unwrap();

        let mut sess_new = target.clone();
        sess_new.local_session_id = "sess-new".into();
        sess_new.provider_session_id = Some("prov-1".into());
        sess_new.updated_at = 300;
        store
            .save_local_agent_sessions(vec![SessionUpdate {
                session: sess_new,
                run_id: None,
                run_scope_key: None,
                verified_native_age: true,
            }])
            .await
            .unwrap();

        let after = store.list_project_decisions(repo, false).await.unwrap();
        let after_doc = after.iter().find(|d| d.id == "dec-doc").unwrap();
        assert_eq!(after_doc.source_session_id, "");
        assert_eq!(after_doc.source_kind, "document");
        assert_eq!(after_doc.source_ref, "docs/EXPORT.md");
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p1_a5_brief_does_not_consume_memory_budget_and_factory_reset_clears_p1_tables() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-budget";

        // Save a ~6 KiB ProjectBrief independently of local_project_memory.
        let big = "a".repeat(1_500);
        store
            .save_project_brief(
                &ProjectBrief {
                    repository_id: repo.into(),
                    repo_key: Some("rk".into()),
                    goal: big.clone(),
                    principles: big.clone(),
                    scope_summary: big.clone(),
                    exclusions: big,
                    revision: 0,
                    updated_at: 100,
                },
                None,
            )
            .await
            .expect("save large brief");

        store
            .save_project_sharing_policy(
                &ProjectSharingPolicy {
                    allowed_engines: vec!["codex".into(), "claude_code".into()],
                    updated_at: 100,
                    ..ProjectSharingPolicy::default_for(repo)
                },
                None,
            )
            .await
            .expect("save sharing policy");

        // All 40 decision slots remain available for local_project_memory!
        for idx in 0..40_usize {
            store
                .insert_project_decision(&sample_decision(
                    &format!("m-{idx}"),
                    repo,
                    &format!("Rule #{idx}: keep behavior"),
                    None,
                    None,
                ))
                .await
                .expect("40 confirmed decisions should fit without brief crowding");
        }
        // 41st decision hits the 40-entry limit.
        let overflow = store
            .insert_project_decision(&sample_decision("m-40", repo, "Rule #40", None, None))
            .await;
        assert!(matches!(
            overflow,
            Err(SnapshotStoreError::KnowledgeConflict(_))
        ));

        // Session invalidation checks revoke, scope (including empty-scope anti-bypass),
        // context digest drift, and policy drift.
        store
            .record_project_context_session(&ProjectContextSessionBinding {
                repository_id: repo.into(),
                local_session_id: "s-1".into(),
                engine: "codex".into(),
                scope_key: "packages/billing".into(),
                context_digest: "d1".into(),
                memory_ids_json: r#"["m-0"]"#.into(),
                policy_revision: 1,
                bound_at: 100,
            })
            .await
            .unwrap();
        assert_eq!(
            store
                .check_project_context_session_invalidated(
                    repo,
                    "s-1",
                    "packages/billing",
                    1,
                    Some("d1"),
                )
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .check_project_context_session_invalidated(repo, "s-1", "", 1, Some("d1"))
                .await
                .unwrap()
                .as_deref(),
            Some("scope_changed")
        );
        assert_eq!(
            store
                .check_project_context_session_invalidated(
                    repo,
                    "s-1",
                    "packages/auth",
                    1,
                    Some("d1"),
                )
                .await
                .unwrap()
                .as_deref(),
            Some("scope_changed")
        );
        assert_eq!(
            store
                .check_project_context_session_invalidated(
                    repo,
                    "s-1",
                    "packages/billing",
                    1,
                    Some("d2"),
                )
                .await
                .unwrap()
                .as_deref(),
            Some("context_changed")
        );
        assert_eq!(
            store
                .check_project_context_session_invalidated(
                    repo,
                    "s-1",
                    "packages/billing",
                    2,
                    Some("d1"),
                )
                .await
                .unwrap()
                .as_deref(),
            Some("policy_changed")
        );
        store.revoke_project_memory(repo, "m-0").await.unwrap();
        assert_eq!(
            store
                .check_project_context_session_invalidated(
                    repo,
                    "s-1",
                    "packages/billing",
                    1,
                    Some("d1"),
                )
                .await
                .unwrap()
                .as_deref(),
            Some("memory_revoked")
        );

        // Task context pinning prevents hot-swapping decisions or policy into an already-approved task revision.
        let pin_v1 = ProjectTaskContextPin {
            repository_id: repo.into(),
            task_id: "task-pin-1".into(),
            task_revision: 1,
            decision_revisions_json: r#"[["m-1",1,null]]"#.into(),
            brief_revision: 1,
            policy_revision: 1,
            context_digest: "ctx-1".into(),
            pinned_at: 100,
        };
        assert_eq!(
            store
                .pin_or_verify_project_task_context(&pin_v1)
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .pin_or_verify_project_task_context(&pin_v1)
                .await
                .unwrap(),
            None
        );
        let pin_changed_dec = ProjectTaskContextPin {
            decision_revisions_json: r#"[["m-1",2,null]]"#.into(),
            ..pin_v1.clone()
        };
        assert_eq!(
            store
                .pin_or_verify_project_task_context(&pin_changed_dec)
                .await
                .unwrap()
                .as_deref(),
            Some("decisions_changed")
        );
        let pin_reapproved = ProjectTaskContextPin {
            task_revision: 2,
            ..pin_changed_dec
        };
        assert_eq!(
            store
                .pin_or_verify_project_task_context(&pin_reapproved)
                .await
                .unwrap(),
            None
        );

        let usage_before = store.storage_usage().await.unwrap();
        assert!(usage_before.semantic_bytes >= 6_000);
        assert!(usage_before.settings_bytes > 0);

        store.factory_reset().await.unwrap();
        let usage_after = store.storage_usage().await.unwrap();
        assert_eq!(usage_after.semantic_bytes, 0);
        assert_eq!(usage_after.settings_bytes, 0);
        assert_eq!(
            store
                .pin_or_verify_project_task_context(&pin_v1)
                .await
                .unwrap(),
            None
        );
        assert!(
            store
                .list_project_decisions(repo, false)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(store.get_project_brief(repo).await.unwrap().is_none());
        assert_eq!(
            store
                .get_project_sharing_policy(repo)
                .await
                .unwrap()
                .revision,
            0
        );
        assert!(
            store
                .get_project_context_session(repo, "s-1")
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn p1_02_model_suggestion_cannot_supersede_or_self_promote() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p1-02-candidate";

        let seed = store
            .insert_project_decision(&sample_decision(
                "dec-keep",
                repo,
                "Keep payment idempotency",
                None,
                None,
            ))
            .await
            .expect("seed active user decision");
        assert_eq!(seed.revision, 1);

        // Candidate suggestion attempting to supersede an active decision MUST fail with or without revision.
        for candidate_rev in [Some(1), None] {
            let mut candidate = sample_decision(
                "sugg-hijack",
                repo,
                "Candidate trying to replace user rule",
                Some("dec-keep"),
                candidate_rev,
            );
            candidate.origin_kind = "model_suggestion".into();
            assert!(matches!(
                store.insert_project_decision(&candidate).await,
                Err(SnapshotStoreError::KnowledgeConflict(_))
            ));
        }

        // Old decision and history must remain completely intact after rejected transactions.
        let history = store.list_project_decisions(repo, false).await.unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].id, "dec-keep");
        assert_eq!(history[0].status, "active");
        assert_eq!(history[0].origin_kind, "user_decision");
        assert_eq!(history[0].revision, 1);
        assert_eq!(history[0].supersedes_id, None);

        // Standalone model_suggestion is stored, never auto-injected, and never self-promotes.
        let mut standalone = sample_decision("sugg-only", repo, "Candidate suggestion", None, None);
        standalone.origin_kind = "model_suggestion".into();
        let stored_sugg = store.insert_project_decision(&standalone).await.unwrap();
        assert_eq!(stored_sugg.origin_kind, "model_suggestion");
        assert_eq!(stored_sugg.revision, 1);

        let active_only = store.list_project_decisions(repo, true).await.unwrap();
        assert_eq!(active_only.len(), 1);
        assert_eq!(active_only[0].id, "dec-keep");
        assert!(
            store
                .handoff_has_revoked_memory(&handoff_pack(repo, r#"["sugg-only"]"#))
                .await
                .unwrap()
        );

        // User confirmation MUST require matching expected_revision (missing or wrong revision fails).
        for bad_rev in [None, Some(0), Some(2)] {
            assert!(matches!(
                store
                    .confirm_project_decision(repo, "sugg-only", bad_rev, None, 200)
                    .await,
                Err(SnapshotStoreError::KnowledgeConflict(_))
            ));
            let unchanged = store
                .list_project_decisions(repo, false)
                .await
                .unwrap()
                .into_iter()
                .find(|item| item.id == "sugg-only")
                .unwrap();
            assert_eq!(unchanged.origin_kind, "model_suggestion");
            assert_eq!(unchanged.revision, 1);
        }

        // Explicit confirmation with matching expected_revision promotes candidate -> user_decision.
        let promoted = store
            .confirm_project_decision(repo, "sugg-only", Some(1), None, 210)
            .await
            .unwrap();
        assert_eq!(promoted.origin_kind, "user_decision");
        assert_eq!(promoted.verification_status, "verified");
        assert_eq!(promoted.revision, 2);
        assert_eq!(
            store
                .list_project_decisions(repo, true)
                .await
                .unwrap()
                .len(),
            2
        );

        // Replaying the old revision after promotion is rejected.
        assert!(matches!(
            store
                .confirm_project_decision(repo, "sugg-only", Some(1), None, 220)
                .await,
            Err(SnapshotStoreError::KnowledgeConflict(_))
        ));
    }

    async fn seed_active_session(store: &LocalSnapshotStore, repo: &str, session_id: &str) {
        store
            .save_local_agent_sessions(vec![SessionUpdate {
                session: LocalAgentSession {
                    local_session_id: session_id.into(),
                    repository_id: repo.into(),
                    engine: "codex".into(),
                    profile: "default".into(),
                    provider_session_id: None,
                    source: "nodal".into(),
                    title: "Primary session".into(),
                    cwd: None,
                    worktree_path: None,
                    worktree_id: None,
                    branch: None,
                    role_id: None,
                    task_id: None,
                    compare_run_id: None,
                    pipeline_read_only: false,
                    updated_at: 100,
                    state: LocalAgentSessionState::Active,
                },
                run_id: None,
                run_scope_key: None,
                verified_native_age: false,
            }])
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn p1_02_supersede_requires_matching_expected_revision() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p1-02-cas";

        let initial = store
            .insert_project_decision(&sample_decision(
                "dec-v1",
                repo,
                "Original rule v1",
                None,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(initial.revision, 1);

        // Superseding via P1 API without expected_revision OR with wrong revision MUST fail.
        for bad_rev in [None, Some(0), Some(2)] {
            let attempt = sample_decision(
                "dec-bad",
                repo,
                "Invalid revision supersede",
                Some("dec-v1"),
                bad_rev,
            );
            assert!(matches!(
                store.insert_project_decision(&attempt).await,
                Err(SnapshotStoreError::KnowledgeConflict(_))
            ));
            let history = store.list_project_decisions(repo, false).await.unwrap();
            assert_eq!(history.len(), 1);
            assert_eq!(history[0].id, "dec-v1");
            assert_eq!(history[0].status, "active");
            assert_eq!(history[0].revision, 1);
        }

        // Superseding with matching expected_revision succeeds and preserves history cleanly.
        let revised = store
            .insert_project_decision(&sample_decision(
                "dec-v2",
                repo,
                "Updated rule v2",
                Some("dec-v1"),
                Some(1),
            ))
            .await
            .unwrap();
        assert_eq!(revised.status, "active");
        assert_eq!(revised.revision, 2);
        assert_eq!(revised.supersedes_id.as_deref(), Some("dec-v1"));

        let history = store.list_project_decisions(repo, false).await.unwrap();
        assert_eq!(history.len(), 2);
        let replaced = history.iter().find(|item| item.id == "dec-v1").unwrap();
        let current = history.iter().find(|item| item.id == "dec-v2").unwrap();
        assert_eq!(replaced.status, "superseded");
        assert_eq!(replaced.revision, 1);
        assert_eq!(current.status, "active");
        assert_eq!(current.revision, 2);
    }

    #[tokio::test]
    async fn p1_02_legacy_insert_project_memory_keeps_v1_compat_without_bypassing_cas() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p1-02-legacy";
        seed_active_session(&store, repo, "sess-1").await;

        let legacy_first = ProjectMemoryEntry {
            id: "legacy-v1".into(),
            repository_id: repo.into(),
            kind: "decision".into(),
            text: "Legacy v1 rule".into(),
            scope_path: String::new(),
            tags: String::new(),
            source_session_id: "sess-1".into(),
            source_available: true,
            status: "active".into(),
            supersedes_id: None,
            confirmed_at: 100,
        };
        store.insert_project_memory(&legacy_first).await.unwrap();

        let legacy_next = ProjectMemoryEntry {
            id: "legacy-v2".into(),
            supersedes_id: Some("legacy-v1".into()),
            text: "Legacy v2 replacement".into(),
            confirmed_at: 200,
            ..legacy_first.clone()
        };
        store.insert_project_memory(&legacy_next).await.unwrap();

        // Attempting to supersede rev-2 via legacy insert_project_memory MUST fail (no CAS bypass).
        let bypass = ProjectMemoryEntry {
            id: "legacy-bypass".into(),
            supersedes_id: Some("legacy-v2".into()),
            text: "Attempted legacy bypass on v2".into(),
            confirmed_at: 300,
            ..legacy_first
        };
        assert!(matches!(
            store.insert_project_memory(&bypass).await,
            Err(SnapshotStoreError::KnowledgeConflict(_))
        ));

        let history = store.list_project_decisions(repo, false).await.unwrap();
        assert_eq!(history.len(), 2);
        let first_row = history.iter().find(|item| item.id == "legacy-v1").unwrap();
        let second_row = history.iter().find(|item| item.id == "legacy-v2").unwrap();
        assert_eq!(first_row.status, "superseded");
        assert_eq!(first_row.revision, 1);
        assert_eq!(second_row.status, "active");
        assert_eq!(second_row.revision, 2);
    }
}
