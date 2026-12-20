use std::path::Path;

use serde::Deserialize;
use snapshot_store::{
    LocalSnapshotStore,
    project_memory::{NewProjectDecision, ProjectDecisionRecord},
};
use tauri::{AppHandle, Manager};

use crate::{AppState, code_view::review::ReviewState, safe_store_error};

use super::local_agent_sessions::{authorized_root, repository_for};
use super::project_context::{
    hash_document_source_async, invalidate_project_context_cache, validate_optional_repo_key,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveProjectMemory {
    project_root: String,
    #[serde(default)]
    repo_key: Option<String>,
    #[serde(default)]
    source_session_id: Option<String>,
    #[serde(default)]
    source_kind: Option<String>,
    #[serde(default)]
    source_ref: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    source_digest: Option<String>,
    #[serde(default)]
    source_locator: Option<String>,
    #[serde(default)]
    origin_kind: Option<String>,
    kind: String,
    text: String,
    scope_path: String,
    tags: String,
    supersedes_id: Option<String>,
    #[serde(default)]
    expected_revision: Option<i64>,
}

pub(super) fn safe_scope(path: &str) -> bool {
    path.is_empty()
        || path.split('/').all(|part| {
            !part.is_empty() && !matches!(part, "." | "..") && !part.contains(['\\', ':', '\0'])
        })
}

pub(super) fn matches_scope(scope: &str, path: &str) -> bool {
    safe_scope(scope)
        && safe_scope(path)
        && (path == scope
            || path
                .strip_prefix(scope)
                .is_some_and(|suffix| suffix.starts_with('/')))
}

fn validate_decision_fields(input: &SaveProjectMemory) -> Result<(String, String), String> {
    let scope_path = input.scope_path.trim();
    let text = input.text.trim();
    if !matches!(
        input.kind.as_str(),
        "decision" | "constraint" | "convention" | "pointer"
    ) || text.is_empty()
        || text.chars().count() > 280
        || input.tags.len() > 256
        || scope_path.len() > 512
        || !safe_scope(scope_path)
    {
        return Err("Use a short confirmed entry and, optionally, a project-relative path.".into());
    }
    if [&input.text, &input.scope_path, &input.tags]
        .iter()
        .any(|value| super::agent_handoffs::redact(value) != value.as_str())
    {
        return Err("Remove credentials from the project memory entry before saving.".into());
    }
    if let Some(locator) = input.source_locator.as_deref()
        && (locator.len() > 256 || super::agent_handoffs::redact(locator) != locator)
    {
        return Err("Use a short, credential-free source locator.".into());
    }
    Ok((text.to_owned(), scope_path.to_owned()))
}

struct TrustedDecisionRepo<'a> {
    repository_id: &'a str,
    repo_key: Option<&'a str>,
    root: &'a Path,
}

async fn resolve_and_verify_decision_source(
    store: &LocalSnapshotStore,
    repo: &TrustedDecisionRepo<'_>,
    source_kind: &str,
    raw_session_id: &str,
    raw_source_ref: Option<&str>,
) -> Result<(String, String, Option<String>), String> {
    if source_kind == "session" {
        let source = store
            .local_agent_session(repo.repository_id, raw_session_id)
            .await
            .map_err(safe_store_error)?
            .ok_or("The source conversation is unavailable in this project.")?;
        return Ok((
            source.local_session_id.clone(),
            source.local_session_id,
            None,
        ));
    }
    let reference = raw_source_ref
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let reference = match source_kind {
        "manual" => reference.unwrap_or("manual"),
        _ => reference.ok_or("A valid source reference is required for this source type.")?,
    };
    if reference.len() > 512 {
        return Err("Source reference is too long.".into());
    }
    let root_str = repo.root.to_string_lossy();
    // Never trust client-supplied source digests: verify real backing artifacts natively.
    match source_kind {
        "document" => {
            let digest =
                hash_document_source_async(repo.root.to_path_buf(), reference.to_owned()).await?;
            Ok((String::new(), reference.to_owned(), Some(digest)))
        }
        "discussion" => {
            let trusted_key = repo
                .repo_key
                .filter(|key| !key.trim().is_empty())
                .ok_or("A verified project binding is required for discussion sources.")?;
            let exists = store
                .verify_discussion_source_exists(trusted_key, &root_str, reference)
                .await
                .map_err(safe_store_error)?;
            if !exists {
                return Err(
                    "The referenced discussion or proposal record could not be found in this project's personal history."
                        .into(),
                );
            }
            Ok((String::new(), reference.to_owned(), None))
        }
        "verification" => {
            let trusted_key = repo
                .repo_key
                .filter(|key| !key.trim().is_empty())
                .ok_or("A verified project binding is required for verification sources.")?;
            let exists = store
                .verify_verification_source_exists(trusted_key, &root_str, reference)
                .await
                .map_err(safe_store_error)?;
            if !exists {
                return Err(
                    "The referenced completed verification run or artifact could not be found for this project."
                        .into(),
                );
            }
            Ok((String::new(), reference.to_owned(), None))
        }
        "manual" => Ok((String::new(), reference.to_owned(), None)),
        _ => Err("Unsupported project decision source type.".into()),
    }
}

#[tauri::command]
pub(crate) async fn list_agent_project_memory(
    app: AppHandle,
    project_root: String,
) -> Result<Vec<ProjectDecisionRecord>, String> {
    let repository = repository_for(&app, &app.state::<ReviewState>(), &project_root)?;
    app.state::<AppState>()
        .store
        .list_project_decisions(&repository, false)
        .await
        .map_err(safe_store_error)
}

fn require_expected_revision(expected_revision: Option<i64>, action: &str) -> Result<i64, String> {
    expected_revision
        .filter(|rev| *rev >= 1)
        .ok_or_else(|| format!("{action} requires its expected revision."))
}

fn validate_decision_mutation(
    source_kind: &str,
    origin_kind: &str,
    supersedes_id: Option<&str>,
    expected_revision: Option<i64>,
) -> Result<Option<String>, String> {
    if origin_kind == "verified_result" {
        return Err(
            "Verified results cannot be self-reported by clients; save as a user decision or run native verification."
                .into(),
        );
    }
    if !matches!(
        source_kind,
        "session" | "discussion" | "document" | "verification" | "manual"
    ) || !matches!(origin_kind, "user_decision" | "model_suggestion")
    {
        return Err("Unsupported project decision source or origin type.".into());
    }
    let Some(raw_supersedes) = supersedes_id else {
        return Ok(None);
    };
    if origin_kind == "model_suggestion" {
        return Err(
            "Unconfirmed model suggestions cannot supersede existing project decisions.".into(),
        );
    }
    let trimmed = raw_supersedes.trim();
    if trimmed.is_empty() {
        return Err("The earlier project decision could not be found.".into());
    }
    let _ = require_expected_revision(expected_revision, "Revising an existing project decision")?;
    Ok(Some(trimmed.to_owned()))
}

#[tauri::command]
pub(crate) async fn save_agent_project_memory(
    app: AppHandle,
    input: SaveProjectMemory,
) -> Result<ProjectDecisionRecord, String> {
    let review = app.state::<ReviewState>();
    let root = authorized_root(&app, &review, &input.project_root)?;
    let repository = repository_for(&app, &review, &input.project_root)?;
    let trusted_repo_key =
        validate_optional_repo_key(&app, &review, &root, input.repo_key.as_deref())?
            .or_else(|| review.agent_project_repo_key(&app, &root));
    let state = app.state::<AppState>();

    let raw_session_id = input
        .source_session_id
        .as_deref()
        .map(str::trim)
        .unwrap_or_default();
    let source_kind = input
        .source_kind
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(if raw_session_id.is_empty() {
            "manual"
        } else {
            "session"
        });
    let origin_kind = input
        .origin_kind
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("user_decision");

    let supersedes_id = validate_decision_mutation(
        source_kind,
        origin_kind,
        input.supersedes_id.as_deref(),
        input.expected_revision,
    )?;

    let (text, scope_path) = validate_decision_fields(&input)?;
    let (source_session_id, source_ref, source_digest) = resolve_and_verify_decision_source(
        &state.store,
        &TrustedDecisionRepo {
            repository_id: &repository,
            repo_key: trusted_repo_key.as_deref(),
            root: &root,
        },
        source_kind,
        raw_session_id,
        input.source_ref.as_deref(),
    )
    .await?;

    let decision = NewProjectDecision {
        id: uuid::Uuid::new_v4().to_string(),
        repository_id: repository.clone(),
        kind: input.kind,
        text,
        scope_path,
        tags: input.tags,
        source_session_id,
        source_kind: source_kind.to_owned(),
        source_ref,
        source_digest,
        source_locator: input
            .source_locator
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty()),
        origin_kind: origin_kind.to_owned(),
        supersedes_id,
        expected_revision: input.expected_revision,
        confirmed_at: chrono::Utc::now().timestamp_millis(),
    };
    let saved = state
        .store
        .insert_project_decision(&decision)
        .await
        .map_err(safe_store_error)?;
    invalidate_project_context_cache(&repository);
    Ok(saved)
}

#[tauri::command]
pub(crate) async fn confirm_agent_project_memory(
    app: AppHandle,
    project_root: String,
    memory_id: String,
    expected_revision: Option<i64>,
) -> Result<ProjectDecisionRecord, String> {
    let expected_revision =
        require_expected_revision(expected_revision, "Confirming a project decision")?;
    let review = app.state::<ReviewState>();
    let root = authorized_root(&app, &review, &project_root)?;
    let repository = repository_for(&app, &review, &project_root)?;
    let trusted_repo_key = review.agent_project_repo_key(&app, &root);
    let state = app.state::<AppState>();
    let existing = state
        .store
        .list_project_decisions(&repository, false)
        .await
        .map_err(safe_store_error)?
        .into_iter()
        .find(|item| item.id == memory_id)
        .ok_or("The project decision could not be found.")?;
    if existing.status != "active" {
        return Err("Only active entries can be confirmed.".into());
    }
    if existing.revision != expected_revision {
        return Err("The project decision was updated concurrently.".into());
    }
    let (_, _, refreshed_digest) = resolve_and_verify_decision_source(
        &state.store,
        &TrustedDecisionRepo {
            repository_id: &repository,
            repo_key: trusted_repo_key.as_deref(),
            root: &root,
        },
        &existing.source_kind,
        &existing.source_session_id,
        Some(&existing.source_ref),
    )
    .await?;
    let confirmed = state
        .store
        .confirm_project_decision(
            &repository,
            &memory_id,
            Some(expected_revision),
            refreshed_digest.as_deref(),
            chrono::Utc::now().timestamp_millis(),
        )
        .await
        .map_err(safe_store_error)?;
    invalidate_project_context_cache(&repository);
    Ok(confirmed)
}

#[tauri::command]
pub(crate) async fn revoke_agent_project_memory(
    app: AppHandle,
    project_root: String,
    memory_id: String,
) -> Result<(), String> {
    let review = app.state::<ReviewState>();
    let root = authorized_root(&app, &review, &project_root)?;
    let repository = repository_for(&app, &review, &project_root)?;
    let repo_key = review.agent_project_repo_key(&app, &root);
    app.state::<AppState>()
        .store
        .revoke_project_memory(&repository, &memory_id)
        .await
        .map_err(safe_store_error)?;
    invalidate_project_context_cache(&repository);
    #[cfg(not(feature = "mac-app-store"))]
    {
        if let Some(rk) = repo_key.as_deref() {
            let _ = super::agent_orchestrator_mcp::pipeline::follow_up::cancel_active_assessments_for_repo(
                Some(&app),
                rk,
                None,
            );
        }
        if let Some(orch) = app.try_state::<super::agent_orchestrator_mcp::AgentOrchestratorState>()
        {
            orch.wake_follow_up();
        }
    }
    #[cfg(feature = "mac-app-store")]
    let _ = repo_key;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_memory_requires_normalized_relative_components() {
        assert!(matches_scope("src", "src"));
        assert!(matches_scope("src", "src/模块/file.rs"));
        for path in [
            "src2/lib",
            "src/../other",
            "src//lib",
            "src/./lib",
            "src/a\\b",
            "/src",
        ] {
            assert!(!matches_scope("src", path));
        }
        assert!(!matches_scope("src/..", "src/../lib"));
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn rejects_fabricated_or_cross_repo_discussion_and_verification_refs_while_allowing_manual()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let primary_root = dir.path().join("org-a").join("app");
        let decoy_root = dir.path().join("org-b").join("app");
        std::fs::create_dir_all(&primary_root).unwrap();
        std::fs::create_dir_all(&decoy_root).unwrap();
        let primary_path = primary_root.to_string_lossy().into_owned();
        let decoy_path = decoy_root.to_string_lossy().into_owned();
        let primary_repo = TrustedDecisionRepo {
            repository_id: "repo-a",
            repo_key: Some("app"),
            root: &primary_root,
        };

        // Arbitrary discussion & verification source_ref without real persisted record MUST fail.
        assert!(
            resolve_and_verify_decision_source(
                &store,
                &primary_repo,
                "discussion",
                "",
                Some("fabricated-topic-id"),
            )
            .await
            .is_err()
        );
        assert!(
            resolve_and_verify_decision_source(
                &store,
                &primary_repo,
                "verification",
                "",
                Some("fabricated-run-id"),
            )
            .await
            .is_err()
        );
        // Manual source remains usable without a repo_key.
        let (sid, sref, digest) = resolve_and_verify_decision_source(
            &store,
            &TrustedDecisionRepo {
                repository_id: "repo-a",
                repo_key: None,
                root: &primary_root,
            },
            "manual",
            "",
            Some("architecture review"),
        )
        .await
        .unwrap();
        assert!(sid.is_empty());
        assert_eq!(sref, "architecture review");
        assert!(digest.is_none());

        // Seed a discussion record in ANOTHER same-name repo (org-b/app), plus a team record and
        // a navigation record in org-a/app -> ALL MUST BE REJECTED for org-a/app!
        let primary_scope = serde_json::to_string(&["app", primary_path.as_str()]).unwrap();
        let decoy_scope = serde_json::to_string(&["app", decoy_path.as_str()]).unwrap();
        for (scope, key, ws, vis, payload) in [
            (
                decoy_scope.as_str(),
                "turn-shared-id",
                "personal",
                "personal",
                r#"{"id":"turn-shared-id","topic":"topic-shared"}"#,
            ),
            (
                primary_scope.as_str(),
                "turn-team",
                "team",
                "team",
                r#"{"id":"turn-team","topic":"topic-team"}"#,
            ),
            (
                primary_scope.as_str(),
                "navigation",
                "personal",
                "personal",
                r#"{"topics":[{"id":"topic-nav","title":"Nav"}]}"#,
            ),
        ] {
            store
                .upsert_workspace_record(
                    &snapshot_store::workspace_records::UpsertWorkspaceRecord {
                        id: None,
                        entity_type: "agent_discussion".into(),
                        scope_key: scope.into(),
                        record_key: key.into(),
                        workspace_id: Some(ws.into()),
                        owner_id: Some("local".into()),
                        visibility: Some(vis.into()),
                        status: Some("open".into()),
                        payload_json: payload.into(),
                        external_ref_json: None,
                    },
                )
                .await
                .unwrap();
        }
        for bad_ref in [
            "turn-shared-id",
            "topic-shared",
            "turn-team",
            "navigation",
            primary_scope.as_str(),
        ] {
            assert!(
                resolve_and_verify_decision_source(
                    &store,
                    &primary_repo,
                    "discussion",
                    "",
                    Some(bad_ref),
                )
                .await
                .is_err(),
                "invalid/cross-repo discussion ref '{bad_ref}' must be rejected"
            );
        }

        let now = chrono::Utc::now().to_rfc3339();
        // A plan alone in local_orchestrator_plans is NOT a verification result -> rejected!
        store
            .upsert_orchestrator_plan(
                "plan-only-1",
                "app",
                &primary_path,
                "in_progress",
                r#"{"version":1}"#,
                &now,
                &now,
            )
            .await
            .unwrap();
        assert!(
            resolve_and_verify_decision_source(
                &store,
                &primary_repo,
                "verification",
                "",
                Some("plan-only-1"),
            )
            .await
            .is_err()
        );
        // An artifact linked to org-b/app MUST be rejected for org-a/app!
        store
            .upsert_orchestrator_plan(
                "plan-b-1",
                "app",
                &decoy_path,
                "accepted",
                r#"{"version":1}"#,
                &now,
                &now,
            )
            .await
            .unwrap();
        store
            .upsert_orchestrator_artifact(
                "art-b-1",
                "app",
                Some("plan-b-1"),
                Some("step-1"),
                "del-b",
                r#"{"id":"art-b-1"}"#,
                &now,
            )
            .await
            .unwrap();
        assert!(
            resolve_and_verify_decision_source(
                &store,
                &primary_repo,
                "verification",
                "",
                Some("art-b-1")
            )
            .await
            .is_err()
        );

        // Seed a real personal discussion record AND a real artifact in org-a/app -> both succeed!
        store
            .upsert_workspace_record(&snapshot_store::workspace_records::UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_discussion".into(),
                scope_key: primary_scope,
                record_key: "turn-real-a".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: r#"{"id":"turn-real-a","topic":"topic-real-a"}"#.into(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        let (_, verified_ref, verified_digest) = resolve_and_verify_decision_source(
            &store,
            &primary_repo,
            "discussion",
            "",
            Some("turn-real-a"),
        )
        .await
        .unwrap();
        assert_eq!(verified_ref, "turn-real-a");
        assert!(verified_digest.is_none());

        store
            .upsert_orchestrator_artifact(
                "art-a-1",
                "app",
                Some("plan-only-1"),
                Some("step-1"),
                "del-a",
                r#"{"id":"art-a-1"}"#,
                &now,
            )
            .await
            .unwrap();
        let (_, art_ref, _) = resolve_and_verify_decision_source(
            &store,
            &primary_repo,
            "verification",
            "",
            Some("art-a-1"),
        )
        .await
        .unwrap();
        assert_eq!(art_ref, "art-a-1");
    }

    #[test]
    fn rejects_candidate_supersede_missing_expected_revision_and_self_reported_verified_result() {
        assert!(
            validate_decision_mutation("manual", "model_suggestion", Some("dec-1"), Some(1))
                .is_err()
        );
        assert!(
            validate_decision_mutation("manual", "model_suggestion", Some("dec-1"), None).is_err()
        );
        assert!(validate_decision_mutation("manual", "model_suggestion", Some(""), None).is_err());
        assert_eq!(
            validate_decision_mutation("manual", "model_suggestion", None, None).unwrap(),
            None
        );

        assert!(
            validate_decision_mutation("manual", "user_decision", Some("dec-1"), None).is_err()
        );
        assert!(
            validate_decision_mutation("manual", "user_decision", Some("dec-1"), Some(0)).is_err()
        );
        assert!(
            validate_decision_mutation("manual", "user_decision", Some("   "), Some(1)).is_err()
        );
        assert_eq!(
            validate_decision_mutation("manual", "user_decision", Some("dec-1"), Some(1)).unwrap(),
            Some("dec-1".to_owned())
        );

        assert!(validate_decision_mutation("manual", "verified_result", None, None).is_err());
        assert!(require_expected_revision(None, "Confirming a project decision").is_err());
        assert!(require_expected_revision(Some(0), "Confirming a project decision").is_err());
        assert_eq!(
            require_expected_revision(Some(2), "Confirming a project decision").unwrap(),
            2
        );
    }
}
