//! Purely local `SQLite` persistence for P3 delivery evidence, frozen acceptance
//! criteria rules, controlled verification artifacts, versioned delivery reports,
//! build-bound user experience feedback, and backend-authoritative archive state.
//!
//! All tables use the `local_*` prefix and are excluded from `workspace_records`
//! and `sync-engine` so local verification outputs, worktree paths, screenshots,
//! and build-bound feedback never leak across devices.

use std::collections::BTreeSet;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, Row, Sqlite, Transaction};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError as Error};

type Tx<'a> = Transaction<'a, Sqlite>;
type Result<T> = std::result::Result<T, Error>;

const MAX_CONTROLLED_ARTIFACTS_PER_REPO: i64 = 200;
const CONTROLLED_ARTIFACT_RETENTION_DAYS: i64 = 30;
const MAX_EVIDENCE_PER_REPO: i64 = 2000;

/// Frozen per-criterion acceptance rule persisted when a task plan is approved.
#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAcceptanceCriterion {
    pub repo_key: String,
    pub task_id: String,
    pub task_revision: i64,
    pub plan_id: String,
    pub plan_version: i64,
    pub criterion_id: String,
    pub display_order: i64,
    pub statement: String,
    pub method: String,
    pub required_evidence_types_json: String,
    pub owner: String,
    pub applicable_build: String,
    pub requires_independent_reviewer: bool,
    pub definition_digest: String,
    pub frozen_at_ms: i64,
}

/// Append-only native verification evidence record issued by Rust execution events.
#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredVerificationEvidence {
    pub id: String,
    pub repo_key: String,
    pub task_id: String,
    pub task_revision: i64,
    pub plan_id: Option<String>,
    pub plan_version: Option<i64>,
    pub step_id: Option<String>,
    pub run_id: Option<String>,
    pub criterion_id: Option<String>,
    pub criterion_digest: Option<String>,
    pub evidence_type: String,
    pub source_kind: String,
    pub adapter: Option<String>,
    pub status: String,
    pub origin_role: String,
    pub build_id: Option<String>,
    pub head_commit: Option<String>,
    pub fingerprint: Option<String>,
    pub report_digest: Option<String>,
    pub case_ids_json: String,
    pub artifact_ids_json: String,
    pub summary: String,
    pub detail_json: String,
    pub created_at_ms: i64,
}

/// Project-scoped controlled verification artifact metadata (SHA-256 deduplicated).
#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredControlledArtifact {
    pub id: String,
    pub repo_key: String,
    pub plan_id: Option<String>,
    pub plan_version: Option<i64>,
    pub task_id: Option<String>,
    pub kind: String,
    pub mime_type: String,
    pub relative_path: String,
    pub file_name: String,
    pub sha256: String,
    pub byte_size: i64,
    pub created_at_ms: i64,
    pub last_accessed_at_ms: i64,
}

/// Versioned delivery report or imported external claim.
#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredDeliveryReport {
    pub id: String,
    pub repo_key: String,
    pub report_kind: String,
    pub scope_id: String,
    pub revision: i64,
    pub title: String,
    pub language: String,
    pub content_markdown: String,
    pub content_digest: String,
    pub metadata_json: String,
    pub evidence_ids_json: String,
    pub referenced_plan_ids_json: String,
    pub referenced_artifact_ids_json: String,
    pub source_origin: String,
    pub external_verified: bool,
    pub archived: bool,
    pub export_path: Option<String>,
    pub export_digest: Option<String>,
    pub export_version: i64,
    pub exported_at_ms: Option<i64>,
    pub created_at_ms: i64,
}

/// Input payload to persist a new report revision atomically.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewDeliveryReport {
    pub id: String,
    pub repo_key: String,
    pub report_kind: String,
    pub scope_id: String,
    pub title: String,
    pub language: String,
    pub content_markdown: String,
    pub metadata_json: String,
    pub evidence_ids: Vec<String>,
    pub referenced_plan_ids: Vec<String>,
    pub referenced_artifact_ids: Vec<String>,
    pub source_origin: String,
    pub created_at_ms: i64,
}

/// Append-only build-bound and AC-bound user experience feedback record.
#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredProductFeedback {
    pub id: String,
    pub repo_key: String,
    pub task_id: String,
    pub task_revision: i64,
    pub plan_id: Option<String>,
    pub plan_version: Option<i64>,
    pub milestone_id: Option<String>,
    pub build_id: String,
    pub build_digest: String,
    pub head_commit: Option<String>,
    pub criterion_id: Option<String>,
    pub criterion_digest: Option<String>,
    pub aspect: String,
    pub verdict: String,
    pub note: String,
    pub preserve_behavior: bool,
    pub linked_decision_id: Option<String>,
    pub linked_defect_task_id: Option<String>,
    pub evidence_id: Option<String>,
    pub created_at_ms: i64,
}

/// Backend-authoritative task archive state and replacement linkage.
#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredTaskArchiveState {
    pub repo_key: String,
    pub task_id: String,
    pub status: String,
    pub reason: String,
    pub replacement_task_id: Option<String>,
    pub replacement_plan_id: Option<String>,
    pub replacement_plan_version: Option<i64>,
    pub replacement_fingerprint: Option<String>,
    pub verdict_digest: Option<String>,
    pub updated_at_ms: i64,
}

/// Computes lowercase hex SHA-256 digest for any UTF-8 string.
pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Creates all P3 local delivery-evidence tables and indexes inside the schema transaction.
///
/// # Errors
///
/// Returns an error when `SQLite` DDL fails.
#[allow(clippy::too_many_lines)]
pub(crate) async fn ensure_tables_in(tx: &mut Tx<'_>) -> Result<()> {
    for statement in [
        "CREATE TABLE IF NOT EXISTS local_acceptance_criteria (
            repo_key TEXT NOT NULL,
            task_id TEXT NOT NULL,
            task_revision INTEGER NOT NULL,
            plan_id TEXT NOT NULL,
            plan_version INTEGER NOT NULL,
            criterion_id TEXT NOT NULL,
            display_order INTEGER NOT NULL,
            statement TEXT NOT NULL,
            method TEXT NOT NULL,
            required_evidence_types_json TEXT NOT NULL,
            owner TEXT NOT NULL,
            applicable_build TEXT NOT NULL,
            requires_independent_reviewer INTEGER NOT NULL DEFAULT 1,
            definition_digest TEXT NOT NULL,
            frozen_at_ms INTEGER NOT NULL,
            PRIMARY KEY (repo_key, plan_id, plan_version, criterion_id)
        )",
        "CREATE INDEX IF NOT EXISTS local_acceptance_criteria_task_idx
         ON local_acceptance_criteria (repo_key, task_id, task_revision, display_order)",
        "CREATE INDEX IF NOT EXISTS local_acceptance_criteria_plan_idx
         ON local_acceptance_criteria (plan_id, plan_version, display_order)",
        "CREATE TABLE IF NOT EXISTS local_verification_evidence (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            task_id TEXT NOT NULL,
            task_revision INTEGER NOT NULL,
            plan_id TEXT,
            plan_version INTEGER,
            step_id TEXT,
            run_id TEXT,
            criterion_id TEXT,
            criterion_digest TEXT,
            evidence_type TEXT NOT NULL,
            source_kind TEXT NOT NULL,
            adapter TEXT,
            status TEXT NOT NULL,
            origin_role TEXT NOT NULL,
            build_id TEXT,
            head_commit TEXT,
            fingerprint TEXT,
            report_digest TEXT,
            case_ids_json TEXT NOT NULL DEFAULT '[]',
            artifact_ids_json TEXT NOT NULL DEFAULT '[]',
            summary TEXT NOT NULL,
            detail_json TEXT NOT NULL DEFAULT '{}',
            created_at_ms INTEGER NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS local_verification_evidence_plan_idx
         ON local_verification_evidence (repo_key, plan_id, plan_version, created_at_ms DESC)",
        "CREATE INDEX IF NOT EXISTS local_verification_evidence_task_idx
         ON local_verification_evidence (repo_key, task_id, task_revision, created_at_ms DESC)",
        "CREATE INDEX IF NOT EXISTS local_verification_evidence_digest_idx
         ON local_verification_evidence (repo_key, report_digest)",
        "CREATE TABLE IF NOT EXISTS local_controlled_artifacts (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            plan_id TEXT,
            plan_version INTEGER,
            task_id TEXT,
            kind TEXT NOT NULL,
            mime_type TEXT NOT NULL,
            relative_path TEXT NOT NULL,
            file_name TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            byte_size INTEGER NOT NULL,
            created_at_ms INTEGER NOT NULL,
            last_accessed_at_ms INTEGER NOT NULL,
            UNIQUE (repo_key, sha256, kind)
        )",
        "CREATE INDEX IF NOT EXISTS local_controlled_artifacts_repo_time_idx
         ON local_controlled_artifacts (repo_key, created_at_ms DESC)",
        "CREATE INDEX IF NOT EXISTS local_controlled_artifacts_plan_idx
         ON local_controlled_artifacts (repo_key, plan_id)",
        "CREATE TABLE IF NOT EXISTS local_delivery_reports (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            report_kind TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            title TEXT NOT NULL,
            language TEXT NOT NULL,
            content_markdown TEXT NOT NULL,
            content_digest TEXT NOT NULL,
            metadata_json TEXT NOT NULL,
            evidence_ids_json TEXT NOT NULL DEFAULT '[]',
            referenced_plan_ids_json TEXT NOT NULL DEFAULT '[]',
            referenced_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
            source_origin TEXT NOT NULL,
            external_verified INTEGER NOT NULL DEFAULT 0,
            archived INTEGER NOT NULL DEFAULT 0,
            export_path TEXT,
            export_digest TEXT,
            export_version INTEGER NOT NULL DEFAULT 0,
            exported_at_ms INTEGER,
            created_at_ms INTEGER NOT NULL,
            UNIQUE (repo_key, report_kind, scope_id, revision)
        )",
        "CREATE INDEX IF NOT EXISTS local_delivery_reports_repo_idx
         ON local_delivery_reports (repo_key, archived, created_at_ms DESC)",
        "CREATE INDEX IF NOT EXISTS local_delivery_reports_scope_idx
         ON local_delivery_reports (repo_key, scope_id, report_kind, revision DESC)",
        "CREATE TABLE IF NOT EXISTS local_delivery_report_refs (
            report_id TEXT NOT NULL,
            repo_key TEXT NOT NULL,
            ref_kind TEXT NOT NULL,
            ref_id TEXT NOT NULL,
            PRIMARY KEY (report_id, ref_kind, ref_id)
        )",
        "CREATE INDEX IF NOT EXISTS local_delivery_report_refs_lookup_idx
         ON local_delivery_report_refs (repo_key, ref_kind, ref_id)",
        "CREATE TABLE IF NOT EXISTS local_product_feedback (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            task_id TEXT NOT NULL,
            task_revision INTEGER NOT NULL,
            plan_id TEXT,
            plan_version INTEGER,
            milestone_id TEXT,
            build_id TEXT NOT NULL,
            build_digest TEXT NOT NULL,
            head_commit TEXT,
            criterion_id TEXT,
            criterion_digest TEXT,
            aspect TEXT NOT NULL,
            verdict TEXT NOT NULL,
            note TEXT NOT NULL,
            preserve_behavior INTEGER NOT NULL DEFAULT 0,
            linked_decision_id TEXT,
            linked_defect_task_id TEXT,
            evidence_id TEXT,
            created_at_ms INTEGER NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS local_product_feedback_task_idx
         ON local_product_feedback (repo_key, task_id, created_at_ms DESC)",
        "CREATE INDEX IF NOT EXISTS local_product_feedback_build_idx
         ON local_product_feedback (repo_key, build_id, build_digest)",
        "CREATE TABLE IF NOT EXISTS local_task_archive_state (
            repo_key TEXT NOT NULL,
            task_id TEXT NOT NULL,
            status TEXT NOT NULL,
            reason TEXT NOT NULL,
            replacement_task_id TEXT,
            replacement_plan_id TEXT,
            replacement_plan_version INTEGER,
            replacement_fingerprint TEXT,
            verdict_digest TEXT,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (repo_key, task_id)
        )",
    ] {
        sqlx::query(statement).execute(&mut **tx).await?;
    }
    Ok(())
}

impl LocalSnapshotStore {
    /// Persists frozen per-item acceptance rules for a `(plan_id, plan_version)`.
    ///
    /// Rules are immutable once frozen for a plan version; if the exact same
    /// `(plan_id, plan_version)` already has frozen rules with different digests,
    /// an `OrchestratorConflict` error is returned so approval rules cannot be silently downgraded.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` fails or frozen rules conflict with existing digests.
    pub async fn freeze_acceptance_criteria(
        &self,
        criteria: &[StoredAcceptanceCriterion],
    ) -> Result<()> {
        if criteria.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let first = &criteria[0];
        let existing = sqlx::query_as::<_, StoredAcceptanceCriterion>(
            "SELECT repo_key, task_id, task_revision, plan_id, plan_version, criterion_id,
                    display_order, statement, method, required_evidence_types_json, owner,
                    applicable_build, requires_independent_reviewer, definition_digest, frozen_at_ms
             FROM local_acceptance_criteria
             WHERE repo_key = ?1 AND plan_id = ?2 AND plan_version = ?3
             ORDER BY display_order ASC, criterion_id ASC",
        )
        .bind(&first.repo_key)
        .bind(&first.plan_id)
        .bind(first.plan_version)
        .fetch_all(&mut *tx)
        .await?;

        if !existing.is_empty() {
            let same_set = existing.len() == criteria.len()
                && existing.iter().all(|row| {
                    criteria.iter().any(|item| {
                        item.criterion_id == row.criterion_id
                            && item.definition_digest == row.definition_digest
                    })
                });
            if !same_set {
                return Err(Error::OrchestratorConflict(
                    "Acceptance criteria are already frozen for this approved plan revision and cannot be downgraded or altered without a new plan revision.".into(),
                ));
            }
            tx.commit().await?;
            return Ok(());
        }

        for item in criteria {
            sqlx::query(
                "INSERT INTO local_acceptance_criteria (
                    repo_key, task_id, task_revision, plan_id, plan_version, criterion_id,
                    display_order, statement, method, required_evidence_types_json, owner,
                    applicable_build, requires_independent_reviewer, definition_digest, frozen_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            )
            .bind(&item.repo_key)
            .bind(&item.task_id)
            .bind(item.task_revision)
            .bind(&item.plan_id)
            .bind(item.plan_version)
            .bind(&item.criterion_id)
            .bind(item.display_order)
            .bind(&item.statement)
            .bind(&item.method)
            .bind(&item.required_evidence_types_json)
            .bind(&item.owner)
            .bind(&item.applicable_build)
            .bind(item.requires_independent_reviewer)
            .bind(&item.definition_digest)
            .bind(item.frozen_at_ms)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Loads frozen acceptance criteria for an exact `(repo_key, plan_id, plan_version)`.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn list_acceptance_criteria_for_plan(
        &self,
        repo_key: &str,
        plan_id: &str,
        plan_version: i64,
    ) -> Result<Vec<StoredAcceptanceCriterion>> {
        sqlx::query_as::<_, StoredAcceptanceCriterion>(
            "SELECT repo_key, task_id, task_revision, plan_id, plan_version, criterion_id,
                    display_order, statement, method, required_evidence_types_json, owner,
                    applicable_build, requires_independent_reviewer, definition_digest, frozen_at_ms
             FROM local_acceptance_criteria
             WHERE repo_key = ?1 AND plan_id = ?2 AND plan_version = ?3
             ORDER BY display_order ASC, criterion_id ASC",
        )
        .bind(repo_key)
        .bind(plan_id)
        .bind(plan_version)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Loads frozen acceptance criteria for the latest frozen plan revision of a task.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn list_acceptance_criteria_for_task(
        &self,
        repo_key: &str,
        task_id: &str,
        task_revision: Option<i64>,
    ) -> Result<Vec<StoredAcceptanceCriterion>> {
        if let Some(revision) = task_revision {
            return sqlx::query_as::<_, StoredAcceptanceCriterion>(
                "SELECT repo_key, task_id, task_revision, plan_id, plan_version, criterion_id,
                        display_order, statement, method, required_evidence_types_json, owner,
                        applicable_build, requires_independent_reviewer, definition_digest, frozen_at_ms
                 FROM local_acceptance_criteria
                 WHERE repo_key = ?1 AND task_id = ?2 AND task_revision = ?3
                 ORDER BY plan_version DESC, display_order ASC, criterion_id ASC",
            )
            .bind(repo_key)
            .bind(task_id)
            .bind(revision)
            .fetch_all(&self.pool)
            .await
            .map_err(Into::into);
        }
        sqlx::query_as::<_, StoredAcceptanceCriterion>(
            "SELECT repo_key, task_id, task_revision, plan_id, plan_version, criterion_id,
                    display_order, statement, method, required_evidence_types_json, owner,
                    applicable_build, requires_independent_reviewer, definition_digest, frozen_at_ms
             FROM local_acceptance_criteria
             WHERE repo_key = ?1 AND task_id = ?2
             ORDER BY task_revision DESC, plan_version DESC, display_order ASC, criterion_id ASC",
        )
        .bind(repo_key)
        .bind(task_id)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Appends a backend-issued verification evidence record and applies bounded retention
    /// while never deleting evidence referenced by unarchived delivery reports or active plans.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` persistence fails.
    pub async fn append_verification_evidence(
        &self,
        evidence: &StoredVerificationEvidence,
    ) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query(
            "INSERT INTO local_verification_evidence (
                id, repo_key, task_id, task_revision, plan_id, plan_version, step_id, run_id,
                criterion_id, criterion_digest, evidence_type, source_kind, adapter, status,
                origin_role, build_id, head_commit, fingerprint, report_digest, case_ids_json,
                artifact_ids_json, summary, detail_json, created_at_ms
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                ?9, ?10, ?11, ?12, ?13, ?14,
                ?15, ?16, ?17, ?18, ?19, ?20,
                ?21, ?22, ?23, ?24
             )",
        )
        .bind(&evidence.id)
        .bind(&evidence.repo_key)
        .bind(&evidence.task_id)
        .bind(evidence.task_revision)
        .bind(&evidence.plan_id)
        .bind(evidence.plan_version)
        .bind(&evidence.step_id)
        .bind(&evidence.run_id)
        .bind(&evidence.criterion_id)
        .bind(&evidence.criterion_digest)
        .bind(&evidence.evidence_type)
        .bind(&evidence.source_kind)
        .bind(&evidence.adapter)
        .bind(&evidence.status)
        .bind(&evidence.origin_role)
        .bind(&evidence.build_id)
        .bind(&evidence.head_commit)
        .bind(&evidence.fingerprint)
        .bind(&evidence.report_digest)
        .bind(&evidence.case_ids_json)
        .bind(&evidence.artifact_ids_json)
        .bind(&evidence.summary)
        .bind(&evidence.detail_json)
        .bind(evidence.created_at_ms)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "DELETE FROM local_verification_evidence
             WHERE repo_key = ?1
               AND id NOT IN (
                   SELECT id FROM local_verification_evidence
                   WHERE repo_key = ?1
                   ORDER BY created_at_ms DESC, id DESC
                   LIMIT ?2
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_delivery_report_refs r
                   JOIN local_delivery_reports rep ON rep.id = r.report_id
                   WHERE rep.archived = 0
                     AND r.repo_key = local_verification_evidence.repo_key
                     AND r.ref_kind = 'evidence'
                     AND r.ref_id = local_verification_evidence.id
               )
               AND (
                   plan_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1 FROM local_orchestrator_plans op
                       WHERE op.id = local_verification_evidence.plan_id
                   )
               )",
        )
        .bind(&evidence.repo_key)
        .bind(MAX_EVIDENCE_PER_REPO)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// Loads one verification evidence record scoped to a repository.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn get_verification_evidence(
        &self,
        repo_key: &str,
        evidence_id: &str,
    ) -> Result<Option<StoredVerificationEvidence>> {
        sqlx::query_as::<_, StoredVerificationEvidence>(
            "SELECT id, repo_key, task_id, task_revision, plan_id, plan_version, step_id, run_id,
                    criterion_id, criterion_digest, evidence_type, source_kind, adapter, status,
                    origin_role, build_id, head_commit, fingerprint, report_digest, case_ids_json,
                    artifact_ids_json, summary, detail_json, created_at_ms
             FROM local_verification_evidence
             WHERE repo_key = ?1 AND id = ?2",
        )
        .bind(repo_key)
        .bind(evidence_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Lists verification evidence for a specific plan version (newest first).
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn list_verification_evidence_for_plan(
        &self,
        repo_key: &str,
        plan_id: &str,
        plan_version: Option<i64>,
    ) -> Result<Vec<StoredVerificationEvidence>> {
        sqlx::query_as::<_, StoredVerificationEvidence>(
            "SELECT id, repo_key, task_id, task_revision, plan_id, plan_version, step_id, run_id,
                    criterion_id, criterion_digest, evidence_type, source_kind, adapter, status,
                    origin_role, build_id, head_commit, fingerprint, report_digest, case_ids_json,
                    artifact_ids_json, summary, detail_json, created_at_ms
             FROM local_verification_evidence
             WHERE repo_key = ?1
               AND plan_id = ?2
               AND (?3 IS NULL OR plan_version = ?3)
             ORDER BY created_at_ms DESC, id DESC",
        )
        .bind(repo_key)
        .bind(plan_id)
        .bind(plan_version)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Lists verification evidence for a task across plans (newest first).
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn list_verification_evidence_for_task(
        &self,
        repo_key: &str,
        task_id: &str,
    ) -> Result<Vec<StoredVerificationEvidence>> {
        sqlx::query_as::<_, StoredVerificationEvidence>(
            "SELECT id, repo_key, task_id, task_revision, plan_id, plan_version, step_id, run_id,
                    criterion_id, criterion_digest, evidence_type, source_kind, adapter, status,
                    origin_role, build_id, head_commit, fingerprint, report_digest, case_ids_json,
                    artifact_ids_json, summary, detail_json, created_at_ms
             FROM local_verification_evidence
             WHERE repo_key = ?1 AND task_id = ?2
             ORDER BY created_at_ms DESC, id DESC",
        )
        .bind(repo_key)
        .bind(task_id)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Detects whether a controlled test report digest has already been recorded for a different
    /// run or head commit (replay detection).
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn find_evidence_by_report_digest(
        &self,
        repo_key: &str,
        report_digest: &str,
    ) -> Result<Vec<StoredVerificationEvidence>> {
        sqlx::query_as::<_, StoredVerificationEvidence>(
            "SELECT id, repo_key, task_id, task_revision, plan_id, plan_version, step_id, run_id,
                    criterion_id, criterion_digest, evidence_type, source_kind, adapter, status,
                    origin_role, build_id, head_commit, fingerprint, report_digest, case_ids_json,
                    artifact_ids_json, summary, detail_json, created_at_ms
             FROM local_verification_evidence
             WHERE repo_key = ?1 AND report_digest = ?2
             ORDER BY created_at_ms DESC",
        )
        .bind(repo_key)
        .bind(report_digest)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Registers or deduplicates a controlled verification artifact by `(repo_key, sha256, kind)`
    /// and returns `(stored_artifact, evicted_relative_paths)`.
    ///
    /// Eviction never deletes artifacts referenced by unarchived delivery reports or active milestones.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` fails.
    #[allow(clippy::too_many_lines)]
    pub async fn upsert_controlled_artifact(
        &self,
        artifact: &StoredControlledArtifact,
    ) -> Result<(StoredControlledArtifact, Vec<String>)> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let existing = sqlx::query_as::<_, StoredControlledArtifact>(
            "SELECT id, repo_key, plan_id, plan_version, task_id, kind, mime_type,
                    relative_path, file_name, sha256, byte_size, created_at_ms, last_accessed_at_ms
             FROM local_controlled_artifacts
             WHERE repo_key = ?1 AND sha256 = ?2 AND kind = ?3",
        )
        .bind(&artifact.repo_key)
        .bind(&artifact.sha256)
        .bind(&artifact.kind)
        .fetch_optional(&mut *tx)
        .await?;

        let stored = if let Some(mut found) = existing {
            sqlx::query(
                "UPDATE local_controlled_artifacts
                 SET last_accessed_at_ms = ?1,
                     plan_id = COALESCE(?2, plan_id),
                     plan_version = COALESCE(?3, plan_version),
                     task_id = COALESCE(?4, task_id)
                 WHERE id = ?5",
            )
            .bind(artifact.last_accessed_at_ms)
            .bind(&artifact.plan_id)
            .bind(artifact.plan_version)
            .bind(&artifact.task_id)
            .bind(&found.id)
            .execute(&mut *tx)
            .await?;
            found.last_accessed_at_ms = artifact.last_accessed_at_ms;
            if artifact.plan_id.is_some() {
                found.plan_id.clone_from(&artifact.plan_id);
            }
            if artifact.plan_version.is_some() {
                found.plan_version = artifact.plan_version;
            }
            if artifact.task_id.is_some() {
                found.task_id.clone_from(&artifact.task_id);
            }
            found
        } else {
            sqlx::query(
                "INSERT INTO local_controlled_artifacts (
                    id, repo_key, plan_id, plan_version, task_id, kind, mime_type,
                    relative_path, file_name, sha256, byte_size, created_at_ms, last_accessed_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            )
            .bind(&artifact.id)
            .bind(&artifact.repo_key)
            .bind(&artifact.plan_id)
            .bind(artifact.plan_version)
            .bind(&artifact.task_id)
            .bind(&artifact.kind)
            .bind(&artifact.mime_type)
            .bind(&artifact.relative_path)
            .bind(&artifact.file_name)
            .bind(&artifact.sha256)
            .bind(artifact.byte_size)
            .bind(artifact.created_at_ms)
            .bind(artifact.last_accessed_at_ms)
            .execute(&mut *tx)
            .await?;
            artifact.clone()
        };

        let cutoff_ms = Utc::now().timestamp_millis()
            - CONTROLLED_ARTIFACT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        let evict_rows = sqlx::query(
            "SELECT id, relative_path FROM local_controlled_artifacts
             WHERE repo_key = ?1
               AND id <> ?2
               AND (
                   last_accessed_at_ms < ?3
                   OR id NOT IN (
                       SELECT id FROM local_controlled_artifacts
                       WHERE repo_key = ?1
                       ORDER BY last_accessed_at_ms DESC, id DESC
                       LIMIT ?4
                   )
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_delivery_report_refs r
                   JOIN local_delivery_reports rep ON rep.id = r.report_id
                   WHERE rep.archived = 0
                     AND r.repo_key = local_controlled_artifacts.repo_key
                     AND r.ref_kind = 'artifact'
                     AND r.ref_id = local_controlled_artifacts.id
               )
               AND (
                   plan_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1 FROM local_milestone_tasks mt
                       JOIN local_milestones m ON m.id = mt.milestone_id AND m.repo_key = mt.repo_key
                       WHERE m.cancelled = 0
                         AND mt.repo_key = local_controlled_artifacts.repo_key
                         AND mt.plan_id = local_controlled_artifacts.plan_id
                   )
               )",
        )
        .bind(&artifact.repo_key)
        .bind(&stored.id)
        .bind(cutoff_ms)
        .bind(MAX_CONTROLLED_ARTIFACTS_PER_REPO)
        .fetch_all(&mut *tx)
        .await?;

        let mut evicted_paths = Vec::with_capacity(evict_rows.len());
        for row in evict_rows {
            let id: String = row.try_get("id")?;
            let rel: String = row.try_get("relative_path")?;
            sqlx::query("DELETE FROM local_controlled_artifacts WHERE id = ?1")
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            evicted_paths.push(rel);
        }

        tx.commit().await?;
        Ok((stored, evicted_paths))
    }

    /// Loads a controlled verification artifact scoped to a repository.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn get_controlled_artifact(
        &self,
        repo_key: &str,
        artifact_id: &str,
    ) -> Result<Option<StoredControlledArtifact>> {
        sqlx::query_as::<_, StoredControlledArtifact>(
            "SELECT id, repo_key, plan_id, plan_version, task_id, kind, mime_type,
                    relative_path, file_name, sha256, byte_size, created_at_ms, last_accessed_at_ms
             FROM local_controlled_artifacts
             WHERE repo_key = ?1 AND id = ?2",
        )
        .bind(repo_key)
        .bind(artifact_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Lists controlled verification artifacts for a repository (optionally scoped to a plan).
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn list_controlled_artifacts(
        &self,
        repo_key: &str,
        plan_id: Option<&str>,
    ) -> Result<Vec<StoredControlledArtifact>> {
        sqlx::query_as::<_, StoredControlledArtifact>(
            "SELECT id, repo_key, plan_id, plan_version, task_id, kind, mime_type,
                    relative_path, file_name, sha256, byte_size, created_at_ms, last_accessed_at_ms
             FROM local_controlled_artifacts
             WHERE repo_key = ?1 AND (?2 IS NULL OR plan_id = ?2)
             ORDER BY created_at_ms DESC, id DESC",
        )
        .bind(repo_key)
        .bind(plan_id)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Persists a new revision of a delivery report (or imported external claim) and registers
    /// all plan/artifact/evidence references so LRU cleanup never evicts referenced records while
    /// the report remains unarchived.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` fails.
    #[allow(clippy::too_many_lines)]
    pub async fn create_delivery_report(
        &self,
        input: &NewDeliveryReport,
    ) -> Result<StoredDeliveryReport> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let next_revision: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(revision), 0) + 1
             FROM local_delivery_reports
             WHERE repo_key = ?1 AND report_kind = ?2 AND scope_id = ?3",
        )
        .bind(&input.repo_key)
        .bind(&input.report_kind)
        .bind(&input.scope_id)
        .fetch_one(&mut *tx)
        .await?;

        let content_digest = sha256_hex(&input.content_markdown);
        let evidence_ids: Vec<String> = input
            .evidence_ids
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let plan_ids: Vec<String> = input
            .referenced_plan_ids
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let artifact_ids: Vec<String> = input
            .referenced_artifact_ids
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();

        let evidence_ids_json = serde_json::to_string(&evidence_ids)?;
        let referenced_plan_ids_json = serde_json::to_string(&plan_ids)?;
        let referenced_artifact_ids_json = serde_json::to_string(&artifact_ids)?;

        // Imported external claims can NEVER be marked verified.
        let external_verified = false;
        let id = if input.id.trim().is_empty() {
            format!("rep_{}", Uuid::new_v4().simple())
        } else {
            input.id.clone()
        };

        sqlx::query(
            "INSERT INTO local_delivery_reports (
                id, repo_key, report_kind, scope_id, revision, title, language,
                content_markdown, content_digest, metadata_json,
                evidence_ids_json, referenced_plan_ids_json, referenced_artifact_ids_json,
                source_origin, external_verified, archived, export_path, export_digest,
                export_version, exported_at_ms, created_at_ms
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10,
                ?11, ?12, ?13,
                ?14, ?15, 0, NULL, NULL,
                0, NULL, ?16
             )",
        )
        .bind(&id)
        .bind(&input.repo_key)
        .bind(&input.report_kind)
        .bind(&input.scope_id)
        .bind(next_revision)
        .bind(&input.title)
        .bind(&input.language)
        .bind(&input.content_markdown)
        .bind(&content_digest)
        .bind(&input.metadata_json)
        .bind(&evidence_ids_json)
        .bind(&referenced_plan_ids_json)
        .bind(&referenced_artifact_ids_json)
        .bind(&input.source_origin)
        .bind(external_verified)
        .bind(input.created_at_ms)
        .execute(&mut *tx)
        .await?;

        for (ref_kind, ids) in [
            ("plan", &plan_ids),
            ("artifact", &artifact_ids),
            ("evidence", &evidence_ids),
        ] {
            for ref_id in ids {
                sqlx::query(
                    "INSERT OR IGNORE INTO local_delivery_report_refs (report_id, repo_key, ref_kind, ref_id)
                     VALUES (?1, ?2, ?3, ?4)",
                )
                .bind(&id)
                .bind(&input.repo_key)
                .bind(ref_kind)
                .bind(ref_id)
                .execute(&mut *tx)
                .await?;
            }
        }

        tx.commit().await?;
        Ok(StoredDeliveryReport {
            id,
            repo_key: input.repo_key.clone(),
            report_kind: input.report_kind.clone(),
            scope_id: input.scope_id.clone(),
            revision: next_revision,
            title: input.title.clone(),
            language: input.language.clone(),
            content_markdown: input.content_markdown.clone(),
            content_digest,
            metadata_json: input.metadata_json.clone(),
            evidence_ids_json,
            referenced_plan_ids_json,
            referenced_artifact_ids_json,
            source_origin: input.source_origin.clone(),
            external_verified,
            archived: false,
            export_path: None,
            export_digest: None,
            export_version: 0,
            exported_at_ms: None,
            created_at_ms: input.created_at_ms,
        })
    }

    /// Loads one delivery report scoped to a repository.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn get_delivery_report(
        &self,
        repo_key: &str,
        report_id: &str,
    ) -> Result<Option<StoredDeliveryReport>> {
        sqlx::query_as::<_, StoredDeliveryReport>(
            "SELECT id, repo_key, report_kind, scope_id, revision, title, language,
                    content_markdown, content_digest, metadata_json,
                    evidence_ids_json, referenced_plan_ids_json, referenced_artifact_ids_json,
                    source_origin, external_verified, archived, export_path, export_digest,
                    export_version, exported_at_ms, created_at_ms
             FROM local_delivery_reports
             WHERE repo_key = ?1 AND id = ?2",
        )
        .bind(repo_key)
        .bind(report_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Lists delivery reports for a repository with optional scope/kind/archive filters.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn list_delivery_reports(
        &self,
        repo_key: &str,
        scope_id: Option<&str>,
        report_kind: Option<&str>,
        include_archived: bool,
    ) -> Result<Vec<StoredDeliveryReport>> {
        sqlx::query_as::<_, StoredDeliveryReport>(
            "SELECT id, repo_key, report_kind, scope_id, revision, title, language,
                    content_markdown, content_digest, metadata_json,
                    evidence_ids_json, referenced_plan_ids_json, referenced_artifact_ids_json,
                    source_origin, external_verified, archived, export_path, export_digest,
                    export_version, exported_at_ms, created_at_ms
             FROM local_delivery_reports
             WHERE repo_key = ?1
               AND (?2 IS NULL OR scope_id = ?2)
               AND (?3 IS NULL OR report_kind = ?3)
               AND (?4 = 1 OR archived = 0)
             ORDER BY created_at_ms DESC, revision DESC",
        )
        .bind(repo_key)
        .bind(scope_id)
        .bind(report_kind)
        .bind(i64::from(include_archived))
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Records the latest manual export location, digest, and CAS export version for a report.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` update fails or the report is missing.
    pub async fn record_delivery_report_export(
        &self,
        repo_key: &str,
        report_id: &str,
        export_path: &str,
        export_digest: &str,
        exported_at_ms: i64,
    ) -> Result<StoredDeliveryReport> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let res = sqlx::query(
            "UPDATE local_delivery_reports
             SET export_path = ?1,
                 export_digest = ?2,
                 export_version = export_version + 1,
                 exported_at_ms = ?3
             WHERE repo_key = ?4 AND id = ?5",
        )
        .bind(export_path)
        .bind(export_digest)
        .bind(exported_at_ms)
        .bind(repo_key)
        .bind(report_id)
        .execute(&mut *tx)
        .await?;
        if res.rows_affected() == 0 {
            return Err(Error::OrchestratorConflict(
                "Delivery report was not found in this project.".into(),
            ));
        }
        let updated = sqlx::query_as::<_, StoredDeliveryReport>(
            "SELECT id, repo_key, report_kind, scope_id, revision, title, language,
                    content_markdown, content_digest, metadata_json,
                    evidence_ids_json, referenced_plan_ids_json, referenced_artifact_ids_json,
                    source_origin, external_verified, archived, export_path, export_digest,
                    export_version, exported_at_ms, created_at_ms
             FROM local_delivery_reports
             WHERE repo_key = ?1 AND id = ?2",
        )
        .bind(repo_key)
        .bind(report_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(updated)
    }

    /// Archives or unarchives a delivery report, releasing or re-enabling LRU pinning.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` update fails.
    pub async fn set_delivery_report_archived(
        &self,
        repo_key: &str,
        report_id: &str,
        archived: bool,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE local_delivery_reports SET archived = ?1 WHERE repo_key = ?2 AND id = ?3",
        )
        .bind(archived)
        .bind(repo_key)
        .bind(report_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Appends a build-bound, AC-bound user experience feedback record.
    ///
    /// Historical feedback records are never overwritten across builds.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` persistence fails.
    #[allow(clippy::too_many_lines)]
    pub async fn append_product_feedback(&self, feedback: &StoredProductFeedback) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query(
            "INSERT INTO local_product_feedback (
                id, repo_key, task_id, task_revision, plan_id, plan_version, milestone_id,
                build_id, build_digest, head_commit, criterion_id, criterion_digest,
                aspect, verdict, note, preserve_behavior, linked_decision_id,
                linked_defect_task_id, evidence_id, created_at_ms
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10, ?11, ?12,
                ?13, ?14, ?15, ?16, ?17,
                ?18, ?19, ?20
             )",
        )
        .bind(&feedback.id)
        .bind(&feedback.repo_key)
        .bind(&feedback.task_id)
        .bind(feedback.task_revision)
        .bind(&feedback.plan_id)
        .bind(feedback.plan_version)
        .bind(&feedback.milestone_id)
        .bind(&feedback.build_id)
        .bind(&feedback.build_digest)
        .bind(&feedback.head_commit)
        .bind(&feedback.criterion_id)
        .bind(&feedback.criterion_digest)
        .bind(&feedback.aspect)
        .bind(&feedback.verdict)
        .bind(&feedback.note)
        .bind(feedback.preserve_behavior)
        .bind(&feedback.linked_decision_id)
        .bind(&feedback.linked_defect_task_id)
        .bind(&feedback.evidence_id)
        .bind(feedback.created_at_ms)
        .execute(&mut *tx)
        .await?;
        let mut topic: Option<String> = sqlx::query_scalar(
            "SELECT topic FROM local_lead_requests WHERE repo = ?1 AND task_id = ?2 LIMIT 1",
        )
        .bind(&feedback.repo_key)
        .bind(&feedback.task_id)
        .fetch_optional(&mut *tx)
        .await?
        .filter(|s: &String| !s.trim().is_empty());
        let resolved_milestone_id = if feedback.milestone_id.is_some() {
            feedback.milestone_id.clone()
        } else {
            sqlx::query_scalar(
                "SELECT milestone_id FROM local_milestone_tasks
                 WHERE repo_key = ?1 AND task_id = ?2 LIMIT 1",
            )
            .bind(&feedback.repo_key)
            .bind(&feedback.task_id)
            .fetch_optional(&mut *tx)
            .await?
        };
        if topic.is_none()
            && let Some(ref mid) = resolved_milestone_id
        {
            topic = sqlx::query_scalar(
                "SELECT parent_topic FROM local_milestones WHERE repo_key = ?1 AND id = ?2 LIMIT 1",
            )
            .bind(&feedback.repo_key)
            .bind(mid)
            .fetch_optional(&mut *tx)
            .await?
            .filter(|s: &String| !s.trim().is_empty());
        }
        let root_id = crate::lead_follow_up::resolve_or_register_requirement_root_in(
            &mut tx,
            &feedback.repo_key,
            Some(&feedback.task_id),
            feedback.plan_id.as_deref(),
            topic.as_deref(),
            resolved_milestone_id.as_deref(),
            None,
            feedback.created_at_ms,
        )
        .await?;
        let summary = serde_json::json!({
            "feedbackId": feedback.id,
            "taskId": feedback.task_id,
            "milestoneId": feedback.milestone_id,
            "buildId": feedback.build_id,
            "aspect": feedback.aspect,
            "verdict": feedback.verdict,
            "preserveBehavior": feedback.preserve_behavior,
            "note": feedback.note,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "product_feedback|{}|{}|{}|{}",
            feedback.id, feedback.build_digest, feedback.aspect, feedback.verdict
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &feedback.repo_key,
                repository_id: None,
                object_type: "feedback",
                object_id: &feedback.id,
                revision: feedback.task_revision,
                trigger_kind: "product_feedback",
                priority: crate::lead_follow_up::OutboxPriority::Important,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: Some(&root_id),
                milestone_id: resolved_milestone_id.as_deref(),
                topic: topic.as_deref(),
                task_id: Some(&feedback.task_id),
                plan_id: feedback.plan_id.as_deref(),
                plan_version: feedback.plan_version,
                handled_by_rework: false,
                occurred_at_ms: feedback.created_at_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Updates linkage columns on a feedback record after P1 decision or defect todo creation.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` update fails.
    pub async fn update_product_feedback_links(
        &self,
        repo_key: &str,
        feedback_id: &str,
        linked_decision_id: Option<&str>,
        linked_defect_task_id: Option<&str>,
        evidence_id: Option<&str>,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE local_product_feedback
             SET linked_decision_id = COALESCE(?1, linked_decision_id),
                 linked_defect_task_id = COALESCE(?2, linked_defect_task_id),
                 evidence_id = COALESCE(?3, evidence_id)
             WHERE repo_key = ?4 AND id = ?5",
        )
        .bind(linked_decision_id)
        .bind(linked_defect_task_id)
        .bind(evidence_id)
        .bind(repo_key)
        .bind(feedback_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Lists full build-bound experience feedback history for a task (newest first).
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn list_product_feedback_for_task(
        &self,
        repo_key: &str,
        task_id: &str,
        milestone_id: Option<&str>,
    ) -> Result<Vec<StoredProductFeedback>> {
        sqlx::query_as::<_, StoredProductFeedback>(
            "SELECT id, repo_key, task_id, task_revision, plan_id, plan_version, milestone_id,
                    build_id, build_digest, head_commit, criterion_id, criterion_digest,
                    aspect, verdict, note, preserve_behavior, linked_decision_id,
                    linked_defect_task_id, evidence_id, created_at_ms
             FROM local_product_feedback
             WHERE repo_key = ?1
               AND (task_id = ?2 OR (?3 IS NOT NULL AND milestone_id = ?3))
             ORDER BY created_at_ms DESC, id DESC",
        )
        .bind(repo_key)
        .bind(task_id)
        .bind(milestone_id)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Persists the backend-authoritative archive state for a task.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` persistence fails.
    pub async fn upsert_task_archive_state(&self, state: &StoredTaskArchiveState) -> Result<()> {
        sqlx::query(
            "INSERT INTO local_task_archive_state (
                repo_key, task_id, status, reason, replacement_task_id, replacement_plan_id,
                replacement_plan_version, replacement_fingerprint, verdict_digest, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT (repo_key, task_id) DO UPDATE SET
                status = excluded.status,
                reason = excluded.reason,
                replacement_task_id = excluded.replacement_task_id,
                replacement_plan_id = excluded.replacement_plan_id,
                replacement_plan_version = excluded.replacement_plan_version,
                replacement_fingerprint = excluded.replacement_fingerprint,
                verdict_digest = excluded.verdict_digest,
                updated_at_ms = excluded.updated_at_ms",
        )
        .bind(&state.repo_key)
        .bind(&state.task_id)
        .bind(&state.status)
        .bind(&state.reason)
        .bind(&state.replacement_task_id)
        .bind(&state.replacement_plan_id)
        .bind(state.replacement_plan_version)
        .bind(&state.replacement_fingerprint)
        .bind(&state.verdict_digest)
        .bind(state.updated_at_ms)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Loads backend-authoritative archive states for a repository.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn list_task_archive_states(
        &self,
        repo_key: &str,
    ) -> Result<Vec<StoredTaskArchiveState>> {
        sqlx::query_as::<_, StoredTaskArchiveState>(
            "SELECT repo_key, task_id, status, reason, replacement_task_id, replacement_plan_id,
                    replacement_plan_version, replacement_fingerprint, verdict_digest, updated_at_ms
             FROM local_task_archive_state
             WHERE repo_key = ?1
             ORDER BY updated_at_ms DESC",
        )
        .bind(repo_key)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Loads one task's backend-authoritative archive state.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` query fails.
    pub async fn get_task_archive_state(
        &self,
        repo_key: &str,
        task_id: &str,
    ) -> Result<Option<StoredTaskArchiveState>> {
        sqlx::query_as::<_, StoredTaskArchiveState>(
            "SELECT repo_key, task_id, status, reason, replacement_task_id, replacement_plan_id,
                    replacement_plan_version, replacement_fingerprint, verdict_digest, updated_at_ms
             FROM local_task_archive_state
             WHERE repo_key = ?1 AND task_id = ?2",
        )
        .bind(repo_key)
        .bind(task_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(Into::into)
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use uuid::Uuid;

    use crate::{
        LOCAL_SCHEMA_VERSION, LocalSnapshotStore,
        delivery_evidence::{
            NewDeliveryReport, StoredAcceptanceCriterion, StoredControlledArtifact,
            StoredProductFeedback, StoredTaskArchiveState, StoredVerificationEvidence, sha256_hex,
        },
    };

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn schema_v18_upgrades_from_v17_without_data_loss_and_clears_on_factory_reset() {
        let root = std::env::temp_dir().join(format!("nodal-v18-upgrade-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let db = root.join("local.sqlite");

        // Create current DB, seed an orchestrator plan, roll user_version back to 17, then reopen.
        let initial = LocalSnapshotStore::open_path(&db).await.unwrap();
        initial
            .upsert_orchestrator_plan(
                "plan-keep",
                "repo-v17",
                "/tmp/wt",
                "completed",
                r#"{"version":1}"#,
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:01Z",
            )
            .await
            .unwrap();
        sqlx::query("PRAGMA user_version = 17")
            .execute(&initial.pool)
            .await
            .unwrap();
        initial.close().await;

        let upgraded = LocalSnapshotStore::open_path(&db).await.unwrap();
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&upgraded.pool)
            .await
            .unwrap();
        assert_eq!(version, LOCAL_SCHEMA_VERSION);
        assert!(
            upgraded
                .get_orchestrator_plan("plan-keep")
                .await
                .unwrap()
                .is_some()
        );

        let now = Utc::now().timestamp_millis();
        upgraded
            .freeze_acceptance_criteria(&[StoredAcceptanceCriterion {
                repo_key: "repo-v17".into(),
                task_id: "task-1".into(),
                task_revision: 1,
                plan_id: "plan-keep".into(),
                plan_version: 1,
                criterion_id: "AC-01".into(),
                display_order: 1,
                statement: "CLI exits 0".into(),
                method: "automated_test".into(),
                required_evidence_types_json: r#"["automated_test"]"#.into(),
                owner: "test_runner".into(),
                applicable_build: "any".into(),
                requires_independent_reviewer: true,
                definition_digest: sha256_hex("AC-01|automated_test"),
                frozen_at_ms: now,
            }])
            .await
            .unwrap();
        upgraded
            .append_verification_evidence(&StoredVerificationEvidence {
                id: "ev_1".into(),
                repo_key: "repo-v17".into(),
                task_id: "task-1".into(),
                task_revision: 1,
                plan_id: Some("plan-keep".into()),
                plan_version: Some(1),
                step_id: Some("verify".into()),
                run_id: Some("run-1".into()),
                criterion_id: Some("AC-01".into()),
                criterion_digest: Some(sha256_hex("AC-01|automated_test")),
                evidence_type: "automated_test".into(),
                source_kind: "native_test_runner".into(),
                adapter: Some("cargo_test".into()),
                status: "passed".into(),
                origin_role: "test_runner".into(),
                build_id: Some("fp-1".into()),
                head_commit: Some("abc123".into()),
                fingerprint: Some("fp-1".into()),
                report_digest: Some(sha256_hex("report-body")),
                case_ids_json: r#"["test_ok"]"#.into(),
                artifact_ids_json: r#"["art_1"]"#.into(),
                summary: "1 passed".into(),
                detail_json: "{}".into(),
                created_at_ms: now,
            })
            .await
            .unwrap();
        let (art, _) = upgraded
            .upsert_controlled_artifact(&StoredControlledArtifact {
                id: "art_1".into(),
                repo_key: "repo-v17".into(),
                plan_id: Some("plan-keep".into()),
                plan_version: Some(1),
                task_id: Some("task-1".into()),
                kind: "test_report".into(),
                mime_type: "text/plain".into(),
                relative_path: "repo-v17/art_1.log".into(),
                file_name: "art_1.log".into(),
                sha256: sha256_hex("report-body"),
                byte_size: 128,
                created_at_ms: now,
                last_accessed_at_ms: now,
            })
            .await
            .unwrap();
        assert_eq!(art.id, "art_1");

        let report = upgraded
            .create_delivery_report(&NewDeliveryReport {
                id: "rep_1".into(),
                repo_key: "repo-v17".into(),
                report_kind: "delivery_report".into(),
                scope_id: "task-1".into(),
                title: "Delivery".into(),
                language: "zh-CN".into(),
                content_markdown: "# Delivery\n".into(),
                metadata_json: "{}".into(),
                evidence_ids: vec!["ev_1".into()],
                referenced_plan_ids: vec!["plan-keep".into()],
                referenced_artifact_ids: vec!["art_1".into()],
                source_origin: "native_generated".into(),
                created_at_ms: now,
            })
            .await
            .unwrap();
        assert_eq!(report.revision, 1);

        upgraded
            .append_product_feedback(&StoredProductFeedback {
                id: "fb_1".into(),
                repo_key: "repo-v17".into(),
                task_id: "task-1".into(),
                task_revision: 1,
                plan_id: Some("plan-keep".into()),
                plan_version: Some(1),
                milestone_id: None,
                build_id: "build-1".into(),
                build_digest: "fp-1".into(),
                head_commit: Some("abc123".into()),
                criterion_id: Some("AC-01".into()),
                criterion_digest: Some(sha256_hex("AC-01|automated_test")),
                aspect: "overall".into(),
                verdict: "accepted".into(),
                note: "Feels solid".into(),
                preserve_behavior: true,
                linked_decision_id: None,
                linked_defect_task_id: None,
                evidence_id: Some("ev_1".into()),
                created_at_ms: now,
            })
            .await
            .unwrap();
        upgraded
            .upsert_task_archive_state(&StoredTaskArchiveState {
                repo_key: "repo-v17".into(),
                task_id: "task-1".into(),
                status: "active".into(),
                reason: "pending".into(),
                replacement_task_id: None,
                replacement_plan_id: None,
                replacement_plan_version: None,
                replacement_fingerprint: None,
                verdict_digest: None,
                updated_at_ms: now,
            })
            .await
            .unwrap();

        let usage = upgraded.storage_usage().await.unwrap();
        assert!(usage.semantic_bytes > 0);
        assert!(
            upgraded
                .verify_verification_source_exists("repo-v17", "/tmp/wt", "fb_1")
                .await
                .unwrap()
        );
        assert!(
            upgraded
                .verify_verification_source_exists("repo-v17", "/tmp/wt", "ev_1")
                .await
                .unwrap()
        );

        upgraded.factory_reset().await.unwrap();
        assert!(
            upgraded
                .list_delivery_reports("repo-v17", None, None, true)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            upgraded
                .list_acceptance_criteria_for_plan("repo-v17", "plan-keep", 1)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            upgraded
                .list_verification_evidence_for_task("repo-v17", "task-1")
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            upgraded
                .list_product_feedback_for_task("repo-v17", "task-1", None)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            upgraded
                .list_task_archive_states("repo-v17")
                .await
                .unwrap()
                .is_empty()
        );

        upgraded.close().await;
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn unarchived_delivery_report_protects_plans_and_artifacts_from_lru_until_archived() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-lru";
        let now_dt = Utc::now();
        let now = now_dt.timestamp_millis();
        let pinned_ts = (now_dt - chrono::Duration::days(1)).to_rfc3339();

        // Seed a plan and specialist artifact within the 30-day window so the initial insert does
        // not self-evict before the delivery report pins them.
        store
            .upsert_orchestrator_plan(
                "plan-pinned",
                repo,
                "/tmp/wt",
                "completed",
                r#"{"version":1}"#,
                &pinned_ts,
                &pinned_ts,
            )
            .await
            .unwrap();
        store
            .upsert_orchestrator_artifact(
                "art-pinned",
                repo,
                Some("plan-pinned"),
                Some("review"),
                "del-pinned",
                r#"{"ok":true}"#,
                &pinned_ts,
            )
            .await
            .unwrap();

        let report = store
            .create_delivery_report(&NewDeliveryReport {
                id: "rep-pin".into(),
                repo_key: repo.into(),
                report_kind: "delivery_report".into(),
                scope_id: "task-pin".into(),
                title: "Pinned Delivery".into(),
                language: "en".into(),
                content_markdown: "# Pinned".into(),
                metadata_json: "{}".into(),
                evidence_ids: vec![],
                referenced_plan_ids: vec!["plan-pinned".into()],
                referenced_artifact_ids: vec!["art-pinned".into()],
                source_origin: "native_generated".into(),
                created_at_ms: now,
            })
            .await
            .unwrap();

        // Overflow plan LRU (50 per repo) and artifact LRU (50 per repo) with newer records.
        for idx in 0..55_i64 {
            let ts = (now_dt + chrono::Duration::seconds(idx + 1)).to_rfc3339();
            store
                .upsert_orchestrator_plan(
                    &format!("plan-new-{idx}"),
                    repo,
                    "/tmp/wt",
                    "completed",
                    r#"{"version":1}"#,
                    &ts,
                    &ts,
                )
                .await
                .unwrap();
            store
                .upsert_orchestrator_artifact(
                    &format!("art-new-{idx}"),
                    repo,
                    Some(&format!("plan-new-{idx}")),
                    Some("review"),
                    &format!("del-{idx}"),
                    r#"{"ok":true}"#,
                    &ts,
                )
                .await
                .unwrap();
        }

        // Both pinned records MUST survive LRU eviction while report is unarchived.
        assert!(
            store
                .get_orchestrator_plan("plan-pinned")
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            store
                .get_orchestrator_artifact("art-pinned")
                .await
                .unwrap()
                .is_some()
        );

        // Once the report is archived, the next LRU cycle is allowed to evict them.
        assert!(
            store
                .set_delivery_report_archived(repo, &report.id, true)
                .await
                .unwrap()
        );
        let trigger_ts = (now_dt + chrono::Duration::seconds(120)).to_rfc3339();
        store
            .upsert_orchestrator_plan(
                "plan-trigger",
                repo,
                "/tmp/wt",
                "completed",
                r#"{"version":1}"#,
                &trigger_ts,
                &trigger_ts,
            )
            .await
            .unwrap();
        store
            .upsert_orchestrator_artifact(
                "art-trigger",
                repo,
                Some("plan-trigger"),
                Some("review"),
                "del-trigger",
                r#"{"ok":true}"#,
                &trigger_ts,
            )
            .await
            .unwrap();

        assert!(
            store
                .get_orchestrator_plan("plan-pinned")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .get_orchestrator_artifact("art-pinned")
                .await
                .unwrap()
                .is_none()
        );
    }
}
