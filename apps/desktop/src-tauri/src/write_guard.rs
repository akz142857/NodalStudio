//! Unified backend write guard, process-scoped global database read-only gate,
//! and purely local write-audit helpers.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use schema_model::{ConnectionEnvironment, DataSourceProfile, DatabaseType};
use serde::{Deserialize, Serialize};
use settings_model::OrganizationPolicy;
use snapshot_store::{LocalSnapshotStore, WriteAuditLogEntry};
use tauri::State;
use uuid::Uuid;

use crate::{AppState, SourceInput, safe_store_error};

pub const GLOBAL_READ_ONLY_MESSAGE: &str = "Global database read-only mode is enabled. Unlock it for this session in the top bar or Settings to run write operations.";

pub const POLICY_READ_ONLY_MESSAGE: &str =
    "Database write operations are disabled by organization policy.";

pub const READ_ONLY_LOCK_MESSAGE: &str = "This connection is locked in read-only mode. Disable the read-only lock in connection settings to run write operations.";

pub const SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE: &str = "Select a specific database before running this operation; server-level connections without a target database are not allowed.";

pub const WRITE_IN_PROGRESS_MESSAGE: &str = "Another write operation is already running for this data source. Wait for it to finish before retrying.";

pub const DEFAULT_STATEMENT_PREVIEW_MAX_CHARS: usize = 2_000;

#[derive(Debug, Clone, Copy)]
struct GlobalReadOnlyInner {
    revision: u64,
    locked: bool,
    unlock_expires_at: Option<DateTime<Utc>>,
    unlock_deadline: Option<Instant>,
}

/// Process-scoped in-memory global database read-only gate.
///
/// Production startup initializes this to `true` (locked) and never persists an
/// unlocked state to disk, so every restart automatically returns to global
/// read-only mode. Supports optional timed unlock that automatically re-locks
/// once the expiration timestamp passes.
#[derive(Clone, Debug)]
pub(crate) struct GlobalReadOnlyState {
    policy: Arc<Mutex<GlobalReadOnlyInner>>,
    audit_failures: tokio::sync::broadcast::Sender<Uuid>,
}

impl GlobalReadOnlyState {
    #[must_use]
    pub(crate) fn new(locked: bool) -> Self {
        Self {
            policy: Arc::new(Mutex::new(GlobalReadOnlyInner {
                revision: 0,
                locked,
                unlock_expires_at: None,
                unlock_deadline: None,
            })),
            audit_failures: tokio::sync::broadcast::channel(32).0,
        }
    }

    pub(crate) fn forward_audit_failures(&self, app: tauri::AppHandle) {
        use tauri::Emitter;
        use tokio::sync::broadcast::error::RecvError;
        let mut failures = self.audit_failures.subscribe();
        tauri::async_runtime::spawn(async move {
            loop {
                match failures.recv().await {
                    Ok(id) => {
                        let _ = app.emit_to("main", "nodalstudio-audit-failed", id);
                    }
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => break,
                }
            }
        });
    }

    fn read_snapshot(&self) -> GlobalReadOnlyInner {
        let mut guard = self
            .policy
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let expired_by_wall_clock = guard
            .unlock_expires_at
            .is_some_and(|expires| expires <= Utc::now());
        let expired_by_monotonic = guard
            .unlock_deadline
            .is_some_and(|deadline| deadline <= Instant::now());
        if !guard.locked && (expired_by_wall_clock || expired_by_monotonic) {
            guard.revision = guard.revision.wrapping_add(1);
            guard.locked = true;
            guard.unlock_expires_at = None;
            guard.unlock_deadline = None;
        }
        *guard
    }

    #[must_use]
    pub(crate) fn snapshot(&self) -> (bool, Option<DateTime<Utc>>) {
        let snap = self.read_snapshot();
        (snap.locked, snap.unlock_expires_at)
    }

    #[must_use]
    #[allow(dead_code)]
    pub(crate) fn is_locked(&self) -> bool {
        self.read_snapshot().locked
    }

    #[must_use]
    #[allow(dead_code)]
    pub(crate) fn unlock_expires_at(&self) -> Option<DateTime<Utc>> {
        self.read_snapshot().unlock_expires_at
    }

    pub(crate) fn set_locked(&self, locked: bool) {
        self.set_state(locked, None);
    }

    pub(crate) fn set_state(&self, locked: bool, unlock_expires_at: Option<DateTime<Utc>>) {
        let unlock_deadline = if locked {
            None
        } else {
            unlock_expires_at.map(|expires| {
                let remaining = (expires - Utc::now()).to_std().unwrap_or(Duration::ZERO);
                Instant::now() + remaining
            })
        };
        let mut guard = self
            .policy
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.revision = guard.revision.wrapping_add(1);
        guard.locked = locked;
        guard.unlock_expires_at = if locked { None } else { unlock_expires_at };
        guard.unlock_deadline = unlock_deadline;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalReadOnlyStatus {
    pub enabled: bool,
    pub enforced_by_policy: bool,
    pub policy_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unlock_expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GlobalWriteBlockReason {
    PolicyEnforced,
    GlobalReadOnly,
}

impl GlobalWriteBlockReason {
    #[must_use]
    pub const fn message(self) -> &'static str {
        match self {
            Self::PolicyEnforced => POLICY_READ_ONLY_MESSAGE,
            Self::GlobalReadOnly => GLOBAL_READ_ONLY_MESSAGE,
        }
    }

    #[must_use]
    pub const fn error_code(self) -> &'static str {
        match self {
            Self::PolicyEnforced => "policyReadOnlyEnforced",
            Self::GlobalReadOnly => "globalReadOnlyEnabled",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetGlobalReadOnlyInput {
    pub enabled: bool,
    #[serde(default)]
    pub duration_minutes: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTargetFingerprint {
    pub source_id: Uuid,
    pub database_type: DatabaseType,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub profile_updated_at: DateTime<Utc>,
}

impl WriteTargetFingerprint {
    #[must_use]
    pub fn matches_profile(&self, profile: &DataSourceProfile) -> bool {
        profile.id == self.source_id
            && profile.database_type == self.database_type
            && profile.host == self.host
            && profile.port == self.port
            && profile.database == self.database
            && profile.username == self.username
            && profile.updated_at == self.profile_updated_at
    }
}

/// Loads the active organization policy, resetting expired policies to local defaults.
pub(crate) async fn active_organization_policy(
    store: &LocalSnapshotStore,
) -> Result<OrganizationPolicy, String> {
    let mut policy = store
        .get_organization_policy()
        .await
        .map_err(safe_store_error)?;
    if policy.expires_at.as_deref().is_some_and(|value| {
        DateTime::parse_from_rfc3339(value).is_ok_and(|expires| expires <= Utc::now())
    }) {
        policy = OrganizationPolicy::default();
    }
    Ok(policy)
}

pub(crate) async fn current_global_read_only_status(
    state: &AppState,
) -> Result<GlobalReadOnlyStatus, String> {
    let policy = active_organization_policy(&state.store).await?;
    if policy.force_database_read_only {
        state.global_read_only.set_locked(true);
        return Ok(GlobalReadOnlyStatus {
            enabled: true,
            enforced_by_policy: true,
            policy_source: Some(policy.source),
            unlock_expires_at: None,
        });
    }
    let (enabled, unlock_expires_at) = state.global_read_only.snapshot();
    Ok(GlobalReadOnlyStatus {
        enabled,
        enforced_by_policy: false,
        policy_source: None,
        unlock_expires_at,
    })
}

#[cfg(test)]
pub(crate) async fn set_global_read_only_state(
    state: &AppState,
    enabled: bool,
) -> Result<GlobalReadOnlyStatus, String> {
    set_global_read_only_state_with_duration(state, enabled, None).await
}

pub(crate) async fn set_global_read_only_state_with_duration(
    state: &AppState,
    enabled: bool,
    duration_minutes: Option<u32>,
) -> Result<GlobalReadOnlyStatus, String> {
    let policy = active_organization_policy(&state.store).await?;
    if policy.force_database_read_only {
        state.global_read_only.set_locked(true);
        if !enabled {
            return Err(POLICY_READ_ONLY_MESSAGE.to_owned());
        }
        return Ok(GlobalReadOnlyStatus {
            enabled: true,
            enforced_by_policy: true,
            policy_source: Some(policy.source),
            unlock_expires_at: None,
        });
    }
    let unlock_expires_at = if enabled {
        None
    } else {
        duration_minutes.map(|mins| {
            let bounded = i64::from(mins.clamp(1, 480));
            Utc::now() + chrono::Duration::minutes(bounded)
        })
    };
    state.global_read_only.set_state(enabled, unlock_expires_at);
    Ok(GlobalReadOnlyStatus {
        enabled,
        enforced_by_policy: false,
        policy_source: None,
        unlock_expires_at,
    })
}

pub(crate) async fn check_global_write_allowed(
    state: &AppState,
) -> Result<Result<(), GlobalWriteBlockReason>, String> {
    let status = current_global_read_only_status(state).await?;
    if status.enforced_by_policy {
        return Ok(Err(GlobalWriteBlockReason::PolicyEnforced));
    }
    if status.enabled {
        return Ok(Err(GlobalWriteBlockReason::GlobalReadOnly));
    }
    Ok(Ok(()))
}

pub async fn ensure_global_write_allowed(state: &AppState) -> Result<(), String> {
    match check_global_write_allowed(state).await? {
        Ok(()) => Ok(()),
        Err(reason) => Err(reason.message().to_owned()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EffectiveProfileSafety {
    pub environment: Option<ConnectionEnvironment>,
    pub read_only_lock: bool,
}

#[must_use]
pub const fn environment_restrictiveness(env: Option<ConnectionEnvironment>) -> u8 {
    match env {
        None => 0,
        Some(ConnectionEnvironment::Development) => 1,
        Some(ConnectionEnvironment::Staging) => 2,
        Some(ConnectionEnvironment::Production) => 3,
    }
}

/// Merges child and optional parent server safety settings using the strictest effective
/// policy: `read_only_lock` is OR'd and `environment` takes the most restrictive level
/// (`Production` > `Staging` > `Development` > `None`).
#[must_use]
pub fn merge_profile_safety(
    profile: &DataSourceProfile,
    parent: Option<&DataSourceProfile>,
) -> EffectiveProfileSafety {
    let Some(parent) = parent else {
        return EffectiveProfileSafety {
            environment: profile.environment,
            read_only_lock: profile.read_only_lock,
        };
    };
    let read_only_lock = profile.read_only_lock || parent.read_only_lock;
    let environment = match (profile.environment, parent.environment) {
        (None, parent_env) => parent_env,
        (child_env, None) => child_env,
        (child_env, parent_env) => {
            if environment_restrictiveness(parent_env) >= environment_restrictiveness(child_env) {
                parent_env
            } else {
                child_env
            }
        }
    };
    EffectiveProfileSafety {
        environment,
        read_only_lock,
    }
}

/// Resolves the effective safety policy for a profile by loading its parent server profile
/// (when `server_source_id` is set) and merging parent and child protections.
pub async fn resolve_effective_safety(
    store: &LocalSnapshotStore,
    profile: &DataSourceProfile,
) -> Result<EffectiveProfileSafety, String> {
    let parent = if let Some(parent_id) = profile.server_source_id {
        // An unresolved parent cannot supply its lock or production policy.
        let parent = store
            .get_data_source(parent_id)
            .await
            .map_err(safe_store_error)?
            .ok_or_else(|| "The parent server connection is missing. Reopen the database from its server before writing.".to_owned())?;
        Some(parent)
    } else {
        None
    };
    Ok(merge_profile_safety(profile, parent.as_ref()))
}

pub fn ensure_profile_writable(profile: &DataSourceProfile) -> Result<(), String> {
    if profile.read_only_lock {
        return Err(READ_ONLY_LOCK_MESSAGE.to_owned());
    }
    Ok(())
}

pub async fn ensure_effective_profile_writable(
    store: &LocalSnapshotStore,
    profile: &DataSourceProfile,
) -> Result<EffectiveProfileSafety, String> {
    let effective = resolve_effective_safety(store, profile).await?;
    if effective.read_only_lock {
        return Err(READ_ONLY_LOCK_MESSAGE.to_owned());
    }
    Ok(effective)
}

pub fn ensure_database_scoped_profile(profile: &DataSourceProfile) -> Result<(), String> {
    if profile.is_server_connection() || profile.database.trim().is_empty() {
        return Err(SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE.to_owned());
    }
    Ok(())
}

pub async fn verify_network_write_allowed(
    state: &AppState,
    target: &WriteTargetFingerprint,
) -> Result<DataSourceProfile, String> {
    ensure_global_write_allowed(state).await?;
    let profile = state
        .store
        .get_data_source(target.source_id)
        .await
        .map_err(safe_store_error)?
        .filter(|profile| target.matches_profile(profile))
        .ok_or_else(|| {
            "The selected database connection changed. Review the statement again.".to_owned()
        })?;
    ensure_effective_profile_writable(&state.store, &profile).await?;
    ensure_database_scoped_profile(&profile)?;
    Ok(profile)
}

pub async fn verify_source_write_allowed(
    state: &AppState,
    source_id: Uuid,
) -> Result<DataSourceProfile, String> {
    ensure_global_write_allowed(state).await?;
    let profile = state
        .store
        .get_data_source(source_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "The selected data source no longer exists.".to_owned())?;
    ensure_effective_profile_writable(&state.store, &profile).await?;
    Ok(profile)
}

/// A write may wait for credentials, a tunnel and a pool. Revalidate at
/// dispatch. After dispatch the driver owns the transaction and its outcome.
#[derive(Clone, Copy)]
pub(crate) struct WriteAdmission {
    revision: u64,
    pub(crate) safety: EffectiveProfileSafety,
}

impl WriteAdmission {
    pub(crate) async fn capture(
        state: &AppState,
        profile: &DataSourceProfile,
    ) -> Result<Self, String> {
        let gate = state.global_read_only.read_snapshot();
        if gate.locked {
            return Err(GLOBAL_READ_ONLY_MESSAGE.into());
        }
        let safety = ensure_effective_profile_writable(&state.store, profile).await?;
        Ok(Self {
            revision: gate.revision,
            safety,
        })
    }

    pub(crate) async fn recheck(
        self,
        state: &AppState,
        original: &DataSourceProfile,
    ) -> Result<(), String> {
        let latest = state
            .store
            .get_data_source(original.id)
            .await
            .map_err(safe_store_error)?
            .ok_or_else(|| "The selected data source no longer exists.".to_owned())?;
        let safety = ensure_effective_profile_writable(&state.store, &latest).await?;
        // Organization policy can change independently of the in-memory switch.
        ensure_global_write_allowed(state).await?;
        let gate = state.global_read_only.read_snapshot();
        if gate.locked
            || gate.revision != self.revision
            || &latest != original
            || safety != self.safety
        {
            return Err(
                "Write permissions or the database connection changed. Review the operation again."
                    .into(),
            );
        }
        Ok(())
    }
}

pub async fn record_write_audit(state: &AppState, entry: WriteAuditLogEntry) {
    record_operation_audit(state, entry.id, entry).await;
}

pub(crate) async fn record_operation_audit(
    state: &AppState,
    operation: Uuid,
    entry: WriteAuditLogEntry,
) {
    // Never turn a committed write into a retryable error or send SQL to the UI.
    if state.store.save_write_audit_log(&entry).await.is_err() {
        let _ = state.global_read_only.audit_failures.send(operation);
    }
}

#[must_use]
pub fn truncate_statement_preview(sql: &str, max_chars: usize) -> String {
    let trimmed = sql.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_owned();
    }
    let mut preview: String = trimmed.chars().take(max_chars).collect();
    preview.push('…');
    preview
}

#[must_use]
pub fn format_table_save_summary(
    table: &str,
    inserted: usize,
    updated: usize,
    deleted: usize,
) -> String {
    format!("Table {table}: +{inserted} / ~{updated} / -{deleted}")
}

#[tauri::command]
pub async fn get_global_database_read_only(
    state: State<'_, AppState>,
) -> Result<GlobalReadOnlyStatus, String> {
    current_global_read_only_status(&state).await
}

#[tauri::command]
pub async fn set_global_database_read_only(
    input: SetGlobalReadOnlyInput,
    state: State<'_, AppState>,
) -> Result<GlobalReadOnlyStatus, String> {
    set_global_read_only_state_with_duration(&state, input.enabled, input.duration_minutes).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteAuditLogInput {
    pub source_id: Uuid,
    pub limit: Option<u32>,
}

#[tauri::command]
pub async fn list_write_audit_log(
    input: WriteAuditLogInput,
    state: State<'_, AppState>,
) -> Result<Vec<WriteAuditLogEntry>, String> {
    state
        .store
        .list_write_audit_log(input.source_id, input.limit.unwrap_or(100))
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub async fn clear_write_audit_log(
    input: SourceInput,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    state
        .store
        .clear_write_audit_log(input.source_id)
        .await
        .map_err(safe_store_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use schema_model::{ConnectionEnvironment, ConnectionSecurity, SslMode};
    use snapshot_store::{
        LocalSnapshotStore, WriteAuditOperationKind, WriteAuditRiskLevel, WriteAuditStatus,
    };
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    fn sample_profile(read_only_lock: bool) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: Some(ConnectionEnvironment::Production),
            read_only_lock,
            id: Uuid::new_v4(),
            display_name: "RDS Prod".into(),
            host: "prod.db.internal".into(),
            port: 3306,
            database: "orders".into(),
            username: "admin".into(),
            database_type: DatabaseType::MySql,
            ssl_mode: SslMode::Require,
            security: ConnectionSecurity::default(),
            created_at: now,
            updated_at: now,
        }
    }

    fn fingerprint_for(profile: &DataSourceProfile) -> WriteTargetFingerprint {
        WriteTargetFingerprint {
            source_id: profile.id,
            database_type: profile.database_type,
            host: profile.host.clone(),
            port: profile.port,
            database: profile.database.clone(),
            username: profile.username.clone(),
            profile_updated_at: profile.updated_at,
        }
    }

    async fn test_state(profile: Option<&DataSourceProfile>, global_read_only: bool) -> AppState {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        if let Some(profile) = profile {
            store.save_data_source(profile).await.unwrap();
        }
        AppState {
            sessions: crate::connection_sessions::ConnectionSessions::default(),
            store,
            ai_limiter: Arc::new(Semaphore::new(1)),
            snapshot_captures: Arc::default(),
            cloud_operations: Arc::default(),
            active_queries: Arc::default(),
            write_gates: Arc::default(),
            global_read_only: GlobalReadOnlyState::new(global_read_only),
        }
    }

    #[tokio::test]
    async fn network_write_guard_allows_matching_unlocked_profile() {
        let profile = sample_profile(false);
        let state = test_state(Some(&profile), false).await;
        let verified = verify_network_write_allowed(&state, &fingerprint_for(&profile))
            .await
            .unwrap();
        assert_eq!(verified, profile);
    }

    #[tokio::test]
    async fn network_write_guard_blocks_read_only_locked_profile() {
        let profile = sample_profile(true);
        let state = test_state(Some(&profile), false).await;
        let err = verify_network_write_allowed(&state, &fingerprint_for(&profile))
            .await
            .unwrap_err();
        assert_eq!(err, READ_ONLY_LOCK_MESSAGE);
    }

    #[tokio::test]
    async fn global_read_only_blocks_all_writes_until_session_unlocked_and_policy_cannot_be_bypassed()
     {
        let profile = sample_profile(false);
        let state = test_state(Some(&profile), true).await;

        // Default locked blocks both network and source-level writes before touching profile
        let net_err = verify_network_write_allowed(&state, &fingerprint_for(&profile))
            .await
            .unwrap_err();
        assert_eq!(net_err, GLOBAL_READ_ONLY_MESSAGE);
        let src_err = verify_source_write_allowed(&state, profile.id)
            .await
            .unwrap_err();
        assert_eq!(src_err, GLOBAL_READ_ONLY_MESSAGE);

        // Session unlock permits writes on unlocked profile
        let unlocked = set_global_read_only_state(&state, false).await.unwrap();
        assert!(!unlocked.enabled);
        assert!(!unlocked.enforced_by_policy);
        assert_eq!(
            verify_network_write_allowed(&state, &fingerprint_for(&profile))
                .await
                .unwrap(),
            profile
        );

        let permit = WriteAdmission::capture(&state, &profile).await.unwrap();
        // Enforcing organization policy immediately blocks writes AND rejects unlock attempts
        state
            .store
            .save_organization_policy(&OrganizationPolicy {
                version: 2,
                source: "Corp Security".into(),
                force_database_read_only: true,
                ..OrganizationPolicy::default()
            })
            .await
            .unwrap();

        assert_eq!(
            permit.recheck(&state, &profile).await.unwrap_err(),
            POLICY_READ_ONLY_MESSAGE,
        );
        let status = current_global_read_only_status(&state).await.unwrap();
        assert!(status.enabled);
        assert!(status.enforced_by_policy);
        assert_eq!(status.policy_source.as_deref(), Some("Corp Security"));

        let policy_err = verify_network_write_allowed(&state, &fingerprint_for(&profile))
            .await
            .unwrap_err();
        assert_eq!(policy_err, POLICY_READ_ONLY_MESSAGE);

        let unlock_err = set_global_read_only_state(&state, false).await.unwrap_err();
        assert_eq!(unlock_err, POLICY_READ_ONLY_MESSAGE);

        // Even if policy later expires, the in-memory gate remains safely locked until explicit unlock
        state
            .store
            .save_organization_policy(&OrganizationPolicy {
                version: 3,
                source: "Corp Security".into(),
                expires_at: Some("2020-01-01T00:00:00Z".into()),
                force_database_read_only: true,
                ..OrganizationPolicy::default()
            })
            .await
            .unwrap();
        let after_expiry = current_global_read_only_status(&state).await.unwrap();
        assert!(after_expiry.enabled);
        assert!(!after_expiry.enforced_by_policy);
    }

    #[tokio::test]
    async fn network_write_guard_blocks_mismatched_target_fingerprint() {
        let profile = sample_profile(false);
        let state = test_state(Some(&profile), false).await;
        let base = fingerprint_for(&profile);

        let mut wrong_host = base.clone();
        wrong_host.host = "staging.db.internal".into();
        assert!(
            verify_network_write_allowed(&state, &wrong_host)
                .await
                .is_err()
        );

        let mut wrong_port = base.clone();
        wrong_port.port = 3307;
        assert!(
            verify_network_write_allowed(&state, &wrong_port)
                .await
                .is_err()
        );

        let mut wrong_database = base.clone();
        wrong_database.database = "analytics".into();
        assert!(
            verify_network_write_allowed(&state, &wrong_database)
                .await
                .is_err()
        );

        let mut wrong_username = base.clone();
        wrong_username.username = "other".into();
        assert!(
            verify_network_write_allowed(&state, &wrong_username)
                .await
                .is_err()
        );

        let mut wrong_engine = base.clone();
        wrong_engine.database_type = DatabaseType::PostgreSql;
        assert!(
            verify_network_write_allowed(&state, &wrong_engine)
                .await
                .is_err()
        );

        let mut stale_timestamp = base;
        stale_timestamp.profile_updated_at = profile.updated_at - chrono::Duration::seconds(1);
        assert!(
            verify_network_write_allowed(&state, &stale_timestamp)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn source_write_guard_blocks_locked_and_missing_sources() {
        let locked = sample_profile(true);
        let state = test_state(Some(&locked), false).await;
        assert_eq!(
            verify_source_write_allowed(&state, locked.id)
                .await
                .unwrap_err(),
            READ_ONLY_LOCK_MESSAGE
        );
        assert!(
            verify_source_write_allowed(&state, Uuid::new_v4())
                .await
                .is_err()
        );

        let unlocked = sample_profile(false);
        state.store.save_data_source(&unlocked).await.unwrap();
        assert_eq!(
            verify_source_write_allowed(&state, unlocked.id)
                .await
                .unwrap(),
            unlocked
        );
    }

    #[tokio::test]
    async fn record_write_audit_is_best_effort_even_after_store_closes() {
        let profile = sample_profile(false);
        let state = test_state(Some(&profile), false).await;
        let entry = WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id: profile.id,
            executed_at: Utc::now().to_rfc3339(),
            operation_kind: WriteAuditOperationKind::SchemaDdl,
            risk_level: WriteAuditRiskLevel::Medium,
            summary: "Schema DDL".into(),
            statement_preview: Some("CREATE TABLE t (id INT)".into()),
            rows_affected: None,
            duration_ms: 12,
            status: WriteAuditStatus::Succeeded,
            error_message: None,
        };
        record_write_audit(&state, entry.clone()).await;
        assert_eq!(
            state
                .store
                .list_write_audit_log(profile.id, 10)
                .await
                .unwrap(),
            vec![entry.clone()]
        );

        let mut failures = state.global_read_only.audit_failures.subscribe();
        state.store.close().await;
        let id = entry.id;
        record_write_audit(&state, entry).await;
        assert_eq!(failures.try_recv().unwrap(), id);
    }

    #[tokio::test]
    async fn dispatch_rejects_relock_reopen_target_drift_and_parent_policy_changes() {
        let mut parent = sample_profile(false);
        parent.database.clear();
        let mut child = sample_profile(false);
        child.server_source_id = Some(parent.id);
        child.environment = Some(ConnectionEnvironment::Development);
        parent.environment = child.environment;
        let state = test_state(Some(&parent), false).await;
        state.store.save_data_source(&child).await.unwrap();
        let child = state
            .store
            .get_data_source(child.id)
            .await
            .unwrap()
            .unwrap();
        let permit = WriteAdmission::capture(&state, &child).await.unwrap();
        permit.recheck(&state, &child).await.unwrap();
        state
            .global_read_only
            .policy
            .lock()
            .unwrap()
            .unlock_deadline = Some(Instant::now());
        assert!(permit.recheck(&state, &child).await.is_err());
        state.global_read_only.set_locked(false);
        let permit = WriteAdmission::capture(&state, &child).await.unwrap();
        state.global_read_only.set_locked(true);
        state.global_read_only.set_locked(false);
        assert!(permit.recheck(&state, &child).await.is_err());
        let permit = WriteAdmission::capture(&state, &child).await.unwrap();
        parent.environment = Some(ConnectionEnvironment::Production);
        state.store.save_data_source(&parent).await.unwrap();
        assert!(permit.recheck(&state, &child).await.is_err());
        let permit = WriteAdmission::capture(&state, &child).await.unwrap();
        let mut changed = child.clone();
        changed.database.push_str("_other");
        state.store.save_data_source(&changed).await.unwrap();
        assert!(permit.recheck(&state, &child).await.is_err());
    }

    #[test]
    fn preview_truncation_and_table_summary_formatting_are_safe() {
        assert_eq!(truncate_statement_preview("  SELECT 1  ", 20), "SELECT 1");
        assert_eq!(truncate_statement_preview("订单表变更记录", 4), "订单表变…");
        assert_eq!(
            format_table_save_summary("orders", 2, 3, 1),
            "Table orders: +2 / ~3 / -1"
        );
    }

    #[tokio::test]
    async fn network_write_guard_rejects_server_scoped_profiles() {
        for database_type in [DatabaseType::MySql, DatabaseType::PostgreSql] {
            for db_name in ["", "   "] {
                let mut profile = sample_profile(false);
                profile.database_type = database_type;
                profile.database = db_name.into();
                let state = test_state(Some(&profile), false).await;
                let err = verify_network_write_allowed(&state, &fingerprint_for(&profile))
                    .await
                    .unwrap_err();
                assert_eq!(err, SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE);
            }
        }
    }

    #[test]
    fn effective_safety_is_the_join_of_all_parent_and_child_policies() {
        use ConnectionEnvironment::{Development, Production, Staging};
        let levels = [None, Some(Development), Some(Staging), Some(Production)];
        for (i, left) in levels.iter().enumerate() {
            for (j, right) in levels.iter().enumerate() {
                for locks in 0..4 {
                    let mut child = sample_profile(locks & 1 != 0);
                    let mut parent = sample_profile(locks & 2 != 0);
                    child.environment = *left;
                    parent.environment = *right;
                    let policy = merge_profile_safety(&child, Some(&parent));
                    assert_eq!(policy.read_only_lock, locks != 0);
                    assert_eq!(policy.environment, levels[i.max(j)]);
                }
            }
        }
    }

    #[tokio::test]
    async fn missing_parent_cannot_silently_remove_write_protections() {
        let mut child = sample_profile(false);
        child.server_source_id = Some(Uuid::new_v4());
        let state = test_state(Some(&child), false).await;
        let err = verify_network_write_allowed(&state, &fingerprint_for(&child))
            .await
            .unwrap_err();
        assert!(err.contains("parent server"));
        assert_eq!(
            verify_source_write_allowed(&state, child.id)
                .await
                .unwrap_err(),
            err
        );
    }

    #[tokio::test]
    async fn write_guards_and_effective_safety_inherit_stricter_parent_server_protections() {
        let mut parent = sample_profile(true);
        parent.database.clear();
        parent.environment = Some(ConnectionEnvironment::Production);

        let mut child = sample_profile(false);
        child.server_source_id = Some(parent.id);
        child.environment = Some(ConnectionEnvironment::Development);

        let state = test_state(Some(&parent), false).await;
        state.store.save_data_source(&child).await.unwrap();

        let effective = resolve_effective_safety(&state.store, &child)
            .await
            .unwrap();
        assert!(effective.read_only_lock);
        assert_eq!(
            effective.environment,
            Some(ConnectionEnvironment::Production)
        );

        // Even though child.read_only_lock == false, parent.read_only_lock == true blocks both guards.
        assert_eq!(
            verify_network_write_allowed(&state, &fingerprint_for(&child))
                .await
                .unwrap_err(),
            READ_ONLY_LOCK_MESSAGE
        );
        assert_eq!(
            verify_source_write_allowed(&state, child.id)
                .await
                .unwrap_err(),
            READ_ONLY_LOCK_MESSAGE
        );

        // Conversely, unlocked Staging parent + Production locked child stays Production + locked.
        let mut staging_parent = sample_profile(false);
        staging_parent.database.clear();
        staging_parent.environment = Some(ConnectionEnvironment::Staging);
        let mut prod_child = sample_profile(true);
        prod_child.server_source_id = Some(staging_parent.id);
        prod_child.environment = Some(ConnectionEnvironment::Production);
        state.store.save_data_source(&staging_parent).await.unwrap();
        state.store.save_data_source(&prod_child).await.unwrap();

        let child_effective = resolve_effective_safety(&state.store, &prod_child)
            .await
            .unwrap();
        assert!(child_effective.read_only_lock);
        assert_eq!(
            child_effective.environment,
            Some(ConnectionEnvironment::Production)
        );
        assert_eq!(
            verify_network_write_allowed(&state, &fingerprint_for(&prod_child))
                .await
                .unwrap_err(),
            READ_ONLY_LOCK_MESSAGE
        );
    }

    #[tokio::test]
    async fn timed_global_unlock_automatically_relocks_after_expiry() {
        let state = test_state(None, true).await;
        let unlocked = set_global_read_only_state_with_duration(&state, false, Some(5))
            .await
            .unwrap();
        assert!(!unlocked.enabled);
        assert!(unlocked.unlock_expires_at.is_some());
        assert!(!state.global_read_only.is_locked());

        // Simulate expired timestamp; gate must auto-relock on next read.
        state
            .global_read_only
            .set_state(false, Some(Utc::now() - chrono::Duration::seconds(1)));
        let status = current_global_read_only_status(&state).await.unwrap();
        assert!(status.enabled);
        assert!(status.unlock_expires_at.is_none());
        assert!(ensure_global_write_allowed(&state).await.is_err());
    }
}
