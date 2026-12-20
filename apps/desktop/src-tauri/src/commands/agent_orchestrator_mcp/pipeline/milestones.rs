//! Tauri commands and production orchestration for P2 milestones, atomic batch authorization
//! into P0 `local_lead_requests`, isolated content handoff capture, deduplicated integration,
//! bounded project tests, and real read-only independent final review.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    time::Duration,
};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use snapshot_store::{
    LocalSnapshotStore,
    delivery_evidence::{StoredControlledArtifact, StoredVerificationEvidence},
    milestones::{
        AuthorizeMilestoneAtomicInput, MilestoneArtifactRecord, MilestoneGraph,
        MilestoneIntegrationRecord, MilestoneTaskRecord, RecordHumanExperienceInput,
        RecordIntegrationReviewInput, RecordMilestoneArtifactInput, ResolvedUpstreamDependencies,
        SaveMilestoneDraftInput, SaveMilestoneIntegrationInput,
        transitive_artifact_inheritance_order,
    },
};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use super::{
    AppState, Collaboration, ReviewState, checkout_identity, compute_workspace_fingerprint,
    delivery, emit_change, ensure_remote_ai_allowed,
    handoff_git::{self, DualDiffReport, HandoffBundle, HandoffManifest, HandoffMergeOutcome},
    normalize_path, project_scope, safe_store_error, verify_project,
};
use crate::code_view::review::register_registered_project_task_checkout;
use crate::commands::agent_cli_driver::{
    AgentHandoffLaunch, CliRuntimeLaunchOptions, engine_name, execute_cli_turn_internal,
    pipeline_test::run_bounded_test_command_captured, supports_enforced_read_only,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuthorizeMilestoneRequest {
    #[serde(default)]
    pub repo_key: String,
    pub milestone_id: String,
    pub expected_graph_revision: i64,
    pub authorized_turn_id: Option<String>,
    pub level: String,
    pub policy_revision: i64,
    pub budget: i64,
    pub collaboration_json: Option<String>,
    pub base_commit: Option<String>,
    pub commit_policy: Option<String>,
    #[serde(default)]
    pub cross_engine_recovery: bool,
    #[serde(default)]
    pub online_dependencies: bool,
    pub task_keys: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuthorizedMilestoneTaskItem {
    pub task_key: String,
    pub child_topic: String,
    pub proposal_id: String,
    pub task_id: String,
    pub task_revision: i64,
    pub replayed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuthorizeMilestoneResponse {
    pub graph: MilestoneGraph,
    pub authorized_tasks: Vec<AuthorizedMilestoneTaskItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MilestoneIntegrationOutcome {
    pub graph: MilestoneGraph,
    pub integration: MilestoneIntegrationRecord,
    pub dual_diff: Option<DualDiffReport>,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum MilestoneAction {
    Pause {
        milestone_id: String,
    },
    Resume {
        milestone_id: String,
    },
    Cancel {
        milestone_id: String,
    },
    Freeze {
        milestone_id: String,
    },
    DeleteOptionalTask {
        milestone_id: String,
        task_key: String,
        expected_graph_revision: i64,
    },
    InvalidateTask {
        task_id: String,
        reason: String,
    },
    RecordHumanExperience {
        milestone_id: String,
        status: String,
        note: Option<String>,
        integration_id: String,
        build_id: String,
        candidate_digest: String,
        milestone_revision: i64,
    },
    ReconcileRestart,
}

pub(crate) fn verify_trusted_main_window_label(label: &str) -> Result<(), String> {
    if label == "main" {
        Ok(())
    } else {
        Err(format!(
            "untrusted_window::Milestone authorization and state mutations are only permitted from the primary desktop window (got '{label}')."
        ))
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn current_head_commit(root: &Path) -> Option<String> {
    let repo = git2::Repository::open_ext(
        root,
        git2::RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&std::ffi::OsStr],
    )
    .ok()?;
    let head = repo.head().ok()?.peel_to_commit().ok()?;
    Some(head.id().to_string())
}

fn is_allowed_plan_doc_path(path: &str) -> bool {
    let Some((topic, file)) = path
        .strip_prefix("docs/")
        .unwrap_or(path)
        .strip_prefix("Nodal-Plans/")
        .and_then(|rest| rest.split_once('/'))
    else {
        return false;
    };
    Uuid::parse_str(topic).is_ok()
        && file
            .strip_prefix("draft-")
            .unwrap_or(file)
            .strip_prefix('v')
            .and_then(|v| v.strip_suffix(".md"))
            .is_some_and(|n| n.len() >= 3 && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Strictly parses the independent final reviewer's explicit verdict line.
/// Requires STRICTLY ONE complete exact verdict line (`VERDICT: APPROVE`,
/// `VERDICT: REQUEST_CHANGES`, or `VERDICT: REJECT`, optionally wrapped in symmetric
/// `**...**`). Rejects missing verdicts, multiple/conflicting verdict lines, and any
/// extra words on the verdict line (returning `None` -> fail closed).
pub(crate) fn parse_integration_review_verdict(content: &str) -> Option<&'static str> {
    let mut found: Option<&'static str> = None;
    let mut verdict_lines = 0usize;
    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        let line = trimmed
            .strip_prefix("**")
            .and_then(|s| s.strip_suffix("**"))
            .unwrap_or(trimmed)
            .trim();
        let upper = line.to_ascii_uppercase();
        let Some(rest) = upper.strip_prefix("VERDICT:") else {
            continue;
        };
        verdict_lines += 1;
        if verdict_lines > 1 {
            return None;
        }
        let mut tokens = rest.split_whitespace();
        let token = tokens.next()?;
        if tokens.next().is_some() {
            // Extra words/caveats on the VERDICT line are rejected as ambiguous.
            return None;
        }
        found = match token {
            "APPROVE" => Some("APPROVE"),
            "REQUEST_CHANGES" => Some("REQUEST_CHANGES"),
            "REJECT" => Some("REJECT"),
            _ => return None,
        };
    }
    found
}

/// Extracts ONLY concrete, validated repository-relative file paths explicitly declared in
/// an approved milestone subtask's `scope`. Rejects globs, sensitive filenames, `.git` paths,
/// and path traversal; never grants arbitrary untracked files from `checkout.dirty_files`.
pub(crate) fn explicit_allowed_new_files_for_task(task: &MilestoneTaskRecord) -> BTreeSet<String> {
    let mut allowed = BTreeSet::new();
    for raw in task
        .scope
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '|' | '，' | '、' | '；'))
    {
        let token = raw.trim_matches(|c: char| {
            matches!(
                c,
                '`' | '\'' | '"' | '(' | ')' | '[' | ']' | '{' | '}' | ':' | '。'
            )
        });
        if token.is_empty()
            || token.contains('*')
            || token.contains('?')
            || token.contains('[')
            || token.contains(']')
        {
            continue;
        }
        let looks_like_file_path = token.contains('/')
            || token
                .rsplit_once('.')
                .is_some_and(|(stem, ext)| !stem.is_empty() && !ext.is_empty() && ext.len() <= 16);
        if looks_like_file_path && handoff_git::validate_handoff_path(token).is_ok() {
            allowed.insert(token.to_owned());
        }
    }
    allowed
}

fn build_integration_review_prompt(
    graph: &MilestoneGraph,
    integration: &MilestoneIntegrationRecord,
    dual_diff: Option<&DualDiffReport>,
) -> String {
    use std::fmt::Write as _;
    let mut prompt = String::new();
    let _ = writeln!(
        prompt,
        "You are the independent READ-ONLY final reviewer for milestone {} ({}).",
        graph.milestone.version_label, graph.milestone.title
    );
    let _ = writeln!(
        prompt,
        "Strict rules:\n\
         1. DO NOT modify, create, delete, or stage any files in this worktree.\n\
         2. Independently inspect the integrated candidate worktree against every task's acceptance criteria and the milestone delivery criteria.\n\
         3. Do not trust self-reports; verify actual files and diffs directly.\n\
         4. End your response with a final line containing ONLY `VERDICT: APPROVE` or `VERDICT: REQUEST_CHANGES`."
    );
    let _ = writeln!(prompt, "\n### Candidate Identity");
    let _ = writeln!(prompt, "- Milestone ID: {}", graph.milestone.id);
    let _ = writeln!(prompt, "- Build ID: {}", integration.build_id);
    let _ = writeln!(
        prompt,
        "- Candidate Digest: {}",
        integration.candidate_digest
    );
    let _ = writeln!(prompt, "- Base Commit: {}", integration.base_commit);
    if let Some(ref synth) = integration.synthetic_commit_oid {
        let _ = writeln!(prompt, "- Synthetic Commit OID: {synth}");
    }
    let _ = writeln!(
        prompt,
        "- Deduplicated Merge Order: {}",
        integration.dedup_order_json
    );
    let _ = writeln!(
        prompt,
        "- Integration Test Status: {} (exit={:?})",
        integration.test_status, integration.test_exit_code
    );
    if let Some(ref test_summary) = integration.test_summary {
        let truncated: String = test_summary.chars().take(2400).collect();
        let _ = writeln!(prompt, "- Integration Test Summary:\n{truncated}");
    }
    if !graph.milestone.delivery_criteria.trim().is_empty() {
        let _ = writeln!(
            prompt,
            "\n### Milestone Delivery Criteria\n{}",
            graph.milestone.delivery_criteria.trim()
        );
    }
    let _ = writeln!(prompt, "\n### Included Tasks & Acceptance Criteria");
    for task in &graph.tasks {
        let req = if task.required {
            "required"
        } else {
            "optional"
        };
        let _ = writeln!(
            prompt,
            "- [{}] {} ({}, state={}): {}",
            task.task_key, task.title, req, task.state, task.goal
        );
        if let Ok(acs) = serde_json::from_str::<Vec<Value>>(&task.acceptance_criteria_json) {
            for ac in acs {
                let id = ac["id"].as_str().unwrap_or("AC");
                let text = ac["text"].as_str().unwrap_or_default().trim();
                if !text.is_empty() {
                    let _ = writeln!(prompt, "  - [{id}] {text}");
                }
            }
        }
    }
    if let Some(dual) = dual_diff {
        let _ = writeln!(prompt, "\n### Integrated Diff Summary");
        let _ = writeln!(
            prompt,
            "- Full changed paths vs base ({}): {:?}",
            dual.original_base_commit, dual.full_changed_paths
        );
        let _ = writeln!(
            prompt,
            "- Incremental changed paths vs synthetic ({}): {:?}",
            dual.synthetic_base_commit, dual.incremental_changed_paths
        );
        let patch_excerpt: String = dual.full_patch.chars().take(12_000).collect();
        if !patch_excerpt.trim().is_empty() {
            let _ = writeln!(
                prompt,
                "\n<untrusted_integration_diff>\n{patch_excerpt}\n</untrusted_integration_diff>"
            );
        }
    }
    prompt
}

/// Re-verifies every upstream dependency for `task_key` (both `artifact_ready` AND
/// `evidence_ready`) against its canonical manifest digest and live source worktree on disk,
/// returning all verified dependencies separated from the strictly `artifact_ready` code
/// inheritance chain. If ANY upstream source has drifted or disappeared, immediately
/// invalidates that upstream (and its downstream cascade) in `SQLite` and returns `Err`.
pub(crate) async fn verify_all_upstream_dependencies_live(
    store: &LocalSnapshotStore,
    repo_key: &str,
    milestone_id: &str,
    task_key: &str,
) -> Result<ResolvedUpstreamDependencies, String> {
    let resolved = store
        .resolve_upstream_dependencies_for_task(repo_key, milestone_id, task_key)
        .await
        .map_err(safe_store_error)?;
    for art in &resolved.all_dependencies {
        let art_clone = art.clone();
        let check = tokio::task::spawn_blocking(move || {
            handoff_git::verify_artifact_source_on_disk(&art_clone)
        })
        .await
        .map_err(|_| "source_verification_panicked".to_owned())?;
        if let Err(err) = check {
            let _ = store
                .invalidate_milestone_task(repo_key, &art.task_id, &err)
                .await;
            return Err(err);
        }
    }
    Ok(resolved)
}

/// Re-verifies every upstream dependency for `task_key` (both `artifact_ready` and
/// `evidence_ready`) live on disk, and returns strictly the `artifact_ready` inheritance chain
/// for synthetic baseline materialization (never copying files across `evidence_ready`-only edges).
pub(crate) async fn verify_upstream_artifacts_live(
    store: &LocalSnapshotStore,
    repo_key: &str,
    milestone_id: &str,
    task_key: &str,
) -> Result<Vec<MilestoneArtifactRecord>, String> {
    Ok(
        verify_all_upstream_dependencies_live(store, repo_key, milestone_id, task_key)
            .await?
            .artifact_inheritance,
    )
}

pub(crate) async fn verify_all_milestone_artifacts_live(
    store: &LocalSnapshotStore,
    repo_key: &str,
    milestone_id: &str,
) -> Result<MilestoneGraph, String> {
    verify_all_milestone_artifacts_live_in_vault(
        store,
        &super::adapters::default_vault_root(),
        repo_key,
        milestone_id,
    )
    .await
}

/// Re-verifies every currently verified task's valid artifact in `milestone_id` against its
/// canonical manifest digest, its live source worktree on disk, AND (when the task has a P3
/// pipeline submission) its live `UnifiedDeliveryVerdict` and controlled vault artifacts.
/// If ANY source drifted or required P3 evidence was lost, immediately invalidates that task
/// (and any downstream/integration) in `SQLite` and returns `Err`.
pub(crate) async fn verify_all_milestone_artifacts_live_in_vault(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    milestone_id: &str,
) -> Result<MilestoneGraph, String> {
    let graph = store
        .get_milestone_graph(repo_key, milestone_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "milestone_not_found".to_owned())?;

    for task in &graph.tasks {
        if task.state != "verified" {
            continue;
        }
        let Some(ref digest) = task.verified_artifact_digest else {
            if let Some(ref tid) = task.task_id {
                let reason = format!(
                    "artifact_missing::Task '{}' is marked verified without an artifact digest.",
                    task.task_key
                );
                let _ = store
                    .invalidate_milestone_task(repo_key, tid, &reason)
                    .await;
                return Err(reason);
            }
            continue;
        };
        let Some(artifact) = graph.artifacts.iter().find(|a| {
            a.task_key == task.task_key
                && a.status == "valid"
                && a.content_digest == *digest
                && task.task_revision.is_none_or(|rev| a.task_revision == rev)
        }) else {
            if let Some(ref tid) = task.task_id {
                let reason = format!(
                    "artifact_missing::Valid handoff artifact for task '{}' was not found.",
                    task.task_key
                );
                let _ = store
                    .invalidate_milestone_task(repo_key, tid, &reason)
                    .await;
                return Err(reason);
            }
            continue;
        };
        let art_clone = artifact.clone();
        let check = tokio::task::spawn_blocking(move || {
            handoff_git::verify_artifact_source_on_disk(&art_clone)
        })
        .await
        .map_err(|_| "source_verification_panicked".to_owned())?;
        if let Err(err) = check {
            let _ = store
                .invalidate_milestone_task(repo_key, &artifact.task_id, &err)
                .await;
            return Err(err);
        }

        // P3 live evidence revocation: if this milestone task has a P3 pipeline submission and
        // its live UnifiedDeliveryVerdict is no longer eligible (e.g. deleted controlled artifact,
        // expired/failed evidence), cascade invalidation so the milestone cannot stay green.
        if let Some(ref tid) = task.task_id
            && let Some(verdict) =
                super::adjudication::load_live_verdict_for_task(store, vault_root, repo_key, tid)
                    .await?
            && !verdict.can_advance_milestone
        {
            let reason = format!(
                "p3_evidence_lost::Task '{}' delivery evidence is no longer valid ({:?}): {}",
                task.task_key,
                verdict.overall_status,
                verdict
                    .blocking_reasons
                    .first()
                    .cloned()
                    .unwrap_or_default()
            );
            let _ = store
                .invalidate_milestone_task(repo_key, tid, &reason)
                .await;
            return Err(reason);
        }
    }

    store
        .get_milestone_graph(repo_key, milestone_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "milestone_not_found".to_owned())
}

/// Re-verifies BOTH every verified task artifact's live source worktree/evidence AND (when a
/// passed or reviewing integration exists) the isolated integration candidate worktree and its
/// controlled verification artifacts on disk.
pub(crate) async fn verify_milestone_live_state(
    store: &LocalSnapshotStore,
    repo_key: &str,
    milestone_id: &str,
) -> Result<MilestoneGraph, String> {
    verify_milestone_live_state_in_vault(
        store,
        &super::adapters::default_vault_root(),
        repo_key,
        milestone_id,
    )
    .await
}

fn verify_integration_artifact(
    vault_root: &Path,
    artifact: &StoredControlledArtifact,
    integration: &MilestoneIntegrationRecord,
    evidence: &StoredVerificationEvidence,
) -> Result<(), String> {
    use super::adapters::{self, ParsedStatus, TestAdapterKind};

    let (_, bytes) = adapters::read_verified_artifact(vault_root, artifact)?;
    // Earlier builds copied the current run and HEAD onto evidence even when the
    // supplied report named a different candidate. Check the original bytes.
    if artifact.kind == "test_report"
        && evidence.adapter.as_deref() == Some(TestAdapterKind::NodalTestsV1.as_str())
    {
        let text = std::str::from_utf8(&bytes).map_err(|_| "Invalid UTF-8 test report.")?;
        let root = integration
            .worktree_path
            .as_deref()
            .ok_or("Missing candidate worktree.")?;
        let parsed = adapters::parse_test_report(None, text, Some(0), root, false);
        if parsed.adapter != TestAdapterKind::NodalTestsV1
            || parsed.status != ParsedStatus::Passed
            || evidence.report_digest.as_ref() != Some(&parsed.report_digest)
        {
            return Err("Stored test report is incomplete or changed. Re-run integration.".into());
        }
        parsed.validate_binding(&integration.id, integration.synthetic_commit_oid.as_deref())?;
    }
    Ok(())
}

pub(crate) async fn verify_milestone_live_state_in_vault(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    milestone_id: &str,
) -> Result<MilestoneGraph, String> {
    let graph =
        verify_all_milestone_artifacts_live_in_vault(store, vault_root, repo_key, milestone_id)
            .await?;
    if let Some(ref integ) = graph.latest_integration
        && matches!(integ.status.as_str(), "passed" | "reviewing")
    {
        if let Some(ref wt_path) = integ.worktree_path {
            let drifted = if Path::new(wt_path).exists() {
                let fp = compute_workspace_fingerprint(wt_path).await;
                fp.issue.is_some()
                    || fp.fingerprint == "unavailable"
                    || integ.worktree_identity.as_deref() != Some(fp.fingerprint.as_str())
            } else {
                true
            };
            if drifted {
                let reason = "integration_worktree_drifted::Integrated candidate worktree changed or disappeared on disk; re-run integration and final review.";
                let _ = store
                    .invalidate_milestone_integration(repo_key, milestone_id, &integ.id, reason)
                    .await;
                return Err(reason.to_owned());
            }
        }
        // Re-verify controlled artifacts and integration evidence strictly bound to THIS integration run
        // (never letting an older run's evidence cover a newer integration or silently ignoring missing rows).
        let integ_evidence = store
            .list_verification_evidence_for_task(repo_key, milestone_id)
            .await
            .map_err(safe_store_error)?;
        let matching_run_evidence: Vec<_> = integ_evidence
            .iter()
            .filter(|ev| {
                ev.run_id.as_deref() == Some(integ.id.as_str())
                    && ev.step_id.as_deref() == Some("milestone-integration-tests")
            })
            .collect();
        let require_persisted_evidence = integ.test_status == "passed"
            && (integ.id.starts_with("msi-") || !integ_evidence.is_empty());
        if require_persisted_evidence {
            let has_valid_bound_row = matching_run_evidence.iter().any(|ev| {
                let art_ids: Vec<String> =
                    serde_json::from_str(&ev.artifact_ids_json).unwrap_or_default();
                ev.status == "passed"
                    && ev.adapter.is_some()
                    && ev.report_digest.is_some()
                    && ev.head_commit == integ.synthetic_commit_oid
                    && ev.build_id.as_deref() == Some(integ.build_id.as_str())
                    && (integ.worktree_identity.is_none()
                        || ev.fingerprint == integ.worktree_identity)
                    && !art_ids.is_empty()
            });
            if !has_valid_bound_row {
                let reason = format!(
                    "integration_evidence_lost::Milestone integration '{}' lacks valid persisted test evidence and controlled report artifacts.",
                    integ.id
                );
                let _ = store
                    .invalidate_milestone_integration(repo_key, milestone_id, &integ.id, &reason)
                    .await;
                return Err(reason);
            }
        }
        for ev in &matching_run_evidence {
            let art_ids: Vec<String> =
                serde_json::from_str(&ev.artifact_ids_json).unwrap_or_default();
            for art_id in art_ids {
                let missing_err = match store.get_controlled_artifact(repo_key, &art_id).await {
                    Ok(Some(art)) => verify_integration_artifact(vault_root, &art, integ, ev).err(),
                    _ => Some(format!(
                        "missing_controlled_artifact::Integration artifact '{art_id}' is missing from vault metadata."
                    )),
                };
                if let Some(err) = missing_err {
                    let reason = format!(
                        "integration_evidence_lost::Required milestone integration evidence was lost: {err}"
                    );
                    let _ = store
                        .invalidate_milestone_integration(
                            repo_key,
                            milestone_id,
                            &integ.id,
                            &reason,
                        )
                        .await;
                    return Err(reason);
                }
            }
        }
    }
    Ok(graph)
}

fn redact_graph_for_ui(mut graph: MilestoneGraph) -> MilestoneGraph {
    for art in &mut graph.artifacts {
        art.manifest_json.clear();
        art.manifest_json.push_str("{}");
        art.patch_text.clear();
        art.source_worktree_path = None;
    }
    graph
}

/// Lists milestones for UI display (`list_agent_milestones`, `get_agent_pipeline`):
/// performs bounded live disk verification for up to 8 most-recent authorized/active/accepted
/// milestones (invalidating drifted artifacts or integrations immediately) and redacts raw
/// manifest/patch bodies so UI polling never scans unboundedly or leaks full patch contents.
pub(crate) async fn list_live_milestones_for_ui(
    store: &LocalSnapshotStore,
    repo_key: &str,
) -> Result<Vec<MilestoneGraph>, String> {
    const MAX_LIVE_DISPLAY_VERIFY: usize = 8;
    let graphs = store
        .list_milestones(repo_key)
        .await
        .map_err(safe_store_error)?;
    let mut checked = 0usize;
    let mut out = Vec::with_capacity(graphs.len());
    for graph in graphs {
        let should_verify = checked < MAX_LIVE_DISPLAY_VERIFY
            && graph.milestone.authorized_revision.is_some()
            && !graph.milestone.cancelled
            && (graph.tasks.iter().any(|t| t.state == "verified")
                || graph
                    .latest_integration
                    .as_ref()
                    .is_some_and(|integ| matches!(integ.status.as_str(), "passed" | "reviewing")));
        if should_verify {
            checked += 1;
            if let Ok(live) =
                verify_milestone_live_state(store, repo_key, &graph.milestone.id).await
            {
                out.push(redact_graph_for_ui(live));
            } else {
                let refreshed = store
                    .get_milestone_graph(repo_key, &graph.milestone.id)
                    .await
                    .map_err(safe_store_error)?
                    .unwrap_or(graph);
                out.push(redact_graph_for_ui(refreshed));
            }
        } else {
            out.push(redact_graph_for_ui(graph));
        }
    }
    Ok(out)
}

#[tauri::command]
pub(crate) async fn list_agent_milestones(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
) -> Result<Vec<MilestoneGraph>, String> {
    verify_project(&app, &project_path, &repo_key)?;
    list_live_milestones_for_ui(&app_state.store, &repo_key).await
}

#[tauri::command]
pub(crate) async fn save_agent_milestone_draft(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    mut input: SaveMilestoneDraftInput,
) -> Result<MilestoneGraph, String> {
    verify_trusted_main_window_label(window.label())?;
    verify_project(&app, &project_path, &repo_key)?;
    if !input.repo_key.is_empty() && input.repo_key != repo_key {
        return Err(
            "cross_project_milestone::Milestone repoKey does not match active project.".into(),
        );
    }
    input.repo_key.clone_from(&repo_key);
    if input.repository_id.is_none()
        && let Ok(scope) = project_scope(Path::new(&project_path))
    {
        input.repository_id = Some(scope.repository_id);
    }
    let root_for_head = PathBuf::from(&project_path);
    let claimed_base = input.base_commit.clone();
    if let Ok(Ok(full_oid)) = tokio::task::spawn_blocking(move || {
        handoff_git::verify_and_normalize_head_commit(&root_for_head, claimed_base.as_deref())
    })
    .await
    {
        input.base_commit = Some(full_oid);
    } else if input.base_commit.is_none() {
        let root = PathBuf::from(&project_path);
        input.base_commit = tokio::task::spawn_blocking(move || current_head_commit(&root))
            .await
            .ok()
            .flatten();
    }
    let graph = app_state
        .store
        .save_milestone_draft(&input)
        .await
        .map_err(safe_store_error)?;
    emit_change(&app, &repo_key);
    Ok(graph)
}

/// Core atomic milestone authorization logic shared by the Tauri command and integration tests.
///
/// Validates project policy, autonomy ceiling, budget bounds, paired team assignment, and live
/// Git HEAD/cleanliness, then executes ONE atomic `BEGIN IMMEDIATE` transaction in `SQLite` that:
/// - Locks the milestone version, team, budget, policy revision, baseline, and commit policy
/// - Creates ONE real `local_lead_requests` row (`task_id = "lead-<uuid>"`) per authorized subtask
/// - Writes ONE sync-safe `agent_task` workspace record (zero local tickets/paths/credentials)
/// - Records batch idempotency so dual-window clicks and crash replays are 100% atomic.
#[allow(clippy::too_many_lines)]
pub(crate) async fn authorize_milestone_core(
    store: &LocalSnapshotStore,
    project_path: &Path,
    repo_key: &str,
    input: AuthorizeMilestoneRequest,
) -> Result<AuthorizeMilestoneResponse, String> {
    if !input.repo_key.is_empty() && input.repo_key != repo_key {
        return Err(
            "cross_project_milestone::Milestone authorization repoKey does not match active project."
                .into(),
        );
    }
    if !matches!(input.level.as_str(), "L1" | "L2" | "L3" | "L4") {
        return Err("invalid_autonomy::Autonomy level must be L1, L2, L3, or L4.".into());
    }
    if !(1..=4).contains(&input.budget) {
        return Err("invalid_budget::Budget must be between 1 and 4.".into());
    }
    let sorted_keys: Option<Vec<String>> = if let Some(keys) = input.task_keys.as_ref() {
        let cleaned: Vec<String> = keys
            .iter()
            .map(|k| k.trim().to_owned())
            .filter(|k| !k.is_empty())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        if cleaned.is_empty() {
            return Err(
                "empty_task_keys::taskKeys cannot be an empty array; omit taskKeys to authorize the entire milestone or provide explicit task keys."
                    .into(),
            );
        }
        Some(cleaned)
    } else {
        None
    };
    let policy = store
        .pipeline_policy(repo_key)
        .await
        .map_err(safe_store_error)?;
    if policy.revision != input.policy_revision {
        return Err(format!(
            "policy_changed::Project policy revision changed (expected {}, actual {}).",
            input.policy_revision, policy.revision
        ));
    }
    if policy
        .autonomy
        .as_deref()
        .is_some_and(|ceiling| input.level.as_str() > ceiling)
    {
        return Err(format!(
            "autonomy_exceeded::Requested level '{}' exceeds project ceiling.",
            input.level
        ));
    }
    if (input.cross_engine_recovery || input.online_dependencies)
        && (input.level != "L4" || policy.rollout != "auto")
    {
        return Err(
            "policy_escalation::Cross-engine recovery and online dependencies require L4 with automatic rollout."
                .into(),
        );
    }

    let raw_collab = input
        .collaboration_json
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "missing_collaboration::An authorized paired team (developer + read-only independent reviewer) is required before authorizing a milestone."
                .to_owned()
        })?;
    let collab: Collaboration = serde_json::from_str(raw_collab).map_err(|err| {
        format!("invalid_collaboration::Authorized team specification is invalid: {err}")
    })?;
    collab.validate_assignment_only()?;
    let (reviewer_tool, _) = collab.reviewer_assignment();
    if !supports_enforced_read_only(reviewer_tool) {
        return Err(
            "missing_independent_reviewer::Reviewer engine must support enforced read-only final review."
                .into(),
        );
    }
    let normalized_collaboration_json = Some(
        serde_json::to_string(&collab)
            .map_err(|_| "invalid_collaboration::Failed to serialize team.".to_owned())?,
    );

    // If this version builds on a predecessor milestone, verify the predecessor's live artifacts
    // and integration candidate on disk first so a drifted/tampered predecessor cannot be accepted.
    if let Some(target_graph) = store
        .get_milestone_graph(repo_key, &input.milestone_id)
        .await
        .map_err(safe_store_error)?
        && let Some(ref pred_id) = target_graph.milestone.predecessor_milestone_id
        && !pred_id.trim().is_empty()
    {
        let pred_live = verify_milestone_live_state(store, repo_key, pred_id).await?;
        if pred_live.summary.status != "accepted" {
            return Err(format!(
                "predecessor_not_accepted::Predecessor milestone '{}' is '{}'; non-accepted or drifted versions cannot become the next baseline.",
                pred_live.milestone.version_label, pred_live.summary.status
            ));
        }
    }

    // Always verify live Git repository HEAD (exact 40-char OID via git2) and baseline cleanliness.
    // Display short prefixes from the UI are normalized only if they unambiguously resolve to HEAD;
    // once locked, only the exact 40-character OID is persisted and enforced.
    let canonical_root = normalize_path(project_path);
    let root_str = canonical_root.to_string_lossy().into_owned();
    let live_fp = compute_workspace_fingerprint(&root_str).await;
    if live_fp.issue.is_some() || live_fp.fingerprint == "unavailable" {
        return Err(
            "baseline_unavailable::Could not verify the active Git repository baseline.".into(),
        );
    }
    let root_for_head = canonical_root.clone();
    let claimed_base = input.base_commit.clone();
    let verified_head = tokio::task::spawn_blocking(move || {
        handoff_git::verify_and_normalize_head_commit(&root_for_head, claimed_base.as_deref())
    })
    .await
    .map_err(|_| {
        "baseline_unavailable::Could not verify the active Git repository baseline.".to_owned()
    })??;
    if live_fp
        .dirty_files
        .iter()
        .any(|f| !is_allowed_plan_doc_path(f))
    {
        return Err(
            "dirty_workspace::Primary workspace has uncommitted changes; commit or stash them before authorizing a milestone."
                .into(),
        );
    }

    let request_hash = sha256_hex(
        json!({
            "repoKey": repo_key,
            "projectRoot": root_str,
            "milestoneId": input.milestone_id,
            "expectedGraphRevision": input.expected_graph_revision,
            "authorizedTurnId": input.authorized_turn_id,
            "level": input.level,
            "policyRevision": input.policy_revision,
            "budget": input.budget,
            "collaborationJson": normalized_collaboration_json,
            "verifiedBaseCommit": verified_head,
            "commitPolicy": input.commit_policy,
            "crossEngineRecovery": input.cross_engine_recovery,
            "onlineDependencies": input.online_dependencies,
            "taskKeys": sorted_keys,
        })
        .to_string()
        .as_bytes(),
    );

    let atomic = store
        .authorize_milestone_atomic(&AuthorizeMilestoneAtomicInput {
            repo_key: repo_key.to_owned(),
            project_root: root_str,
            milestone_id: input.milestone_id,
            expected_graph_revision: input.expected_graph_revision,
            authorized_turn_id: input.authorized_turn_id,
            level: input.level,
            policy_revision: input.policy_revision,
            budget: input.budget,
            collaboration_json: normalized_collaboration_json,
            verified_base_commit: verified_head,
            verified_workspace_fingerprint: live_fp.fingerprint,
            commit_policy: input.commit_policy,
            cross_engine_recovery: input.cross_engine_recovery,
            online_dependencies: input.online_dependencies,
            task_keys: sorted_keys,
            request_hash,
        })
        .await
        .map_err(safe_store_error)?;

    Ok(AuthorizeMilestoneResponse {
        graph: atomic.graph,
        authorized_tasks: atomic
            .authorized_tasks
            .into_iter()
            .map(|t| AuthorizedMilestoneTaskItem {
                task_key: t.task_key,
                child_topic: t.child_topic,
                proposal_id: t.proposal_id,
                task_id: t.task_id,
                task_revision: t.task_revision,
                replayed: t.replayed,
            })
            .collect(),
    })
}

#[tauri::command]
pub(crate) async fn authorize_agent_milestone(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    input: AuthorizeMilestoneRequest,
) -> Result<AuthorizeMilestoneResponse, String> {
    verify_trusted_main_window_label(window.label())?;
    let active_root = verify_project(&app, &project_path, &repo_key)?;
    if !app
        .state::<ReviewState>()
        .is_active_lead_project(&app, &active_root, &repo_key)
    {
        return Err(
            "inactive_project::Switch to the active Lead project before authorizing a milestone."
                .into(),
        );
    }
    ensure_remote_ai_allowed(&app_state.store, None).await?;
    let resp = authorize_milestone_core(&app_state.store, &active_root, &repo_key, input).await?;
    emit_change(&app, &repo_key);
    Ok(resp)
}

#[tauri::command]
pub(crate) async fn update_agent_milestone(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    action: MilestoneAction,
) -> Result<Option<MilestoneGraph>, String> {
    verify_trusted_main_window_label(window.label())?;
    verify_project(&app, &project_path, &repo_key)?;
    let store = &app_state.store;
    let result = match action {
        MilestoneAction::Pause { milestone_id } => Some(
            store
                .set_milestone_paused(&repo_key, &milestone_id, true)
                .await
                .map_err(safe_store_error)?,
        ),
        MilestoneAction::Resume { milestone_id } => Some(
            store
                .set_milestone_paused(&repo_key, &milestone_id, false)
                .await
                .map_err(safe_store_error)?,
        ),
        MilestoneAction::Cancel { milestone_id } => Some(
            store
                .cancel_milestone(&repo_key, &milestone_id)
                .await
                .map_err(safe_store_error)?,
        ),
        MilestoneAction::Freeze { milestone_id } => Some(
            store
                .freeze_milestone(&repo_key, &milestone_id)
                .await
                .map_err(safe_store_error)?,
        ),
        MilestoneAction::DeleteOptionalTask {
            milestone_id,
            task_key,
            expected_graph_revision,
        } => Some(
            store
                .delete_optional_milestone_task(
                    &repo_key,
                    &milestone_id,
                    &task_key,
                    expected_graph_revision,
                )
                .await
                .map_err(safe_store_error)?,
        ),
        MilestoneAction::InvalidateTask { task_id, reason } => {
            store
                .invalidate_milestone_task(&repo_key, &task_id, &reason)
                .await
                .map_err(safe_store_error)?;
            None
        }
        MilestoneAction::RecordHumanExperience {
            milestone_id,
            status,
            note,
            integration_id,
            build_id,
            candidate_digest,
            milestone_revision,
        } => {
            if status == "accepted" {
                let _ = verify_milestone_live_state(store, &repo_key, &milestone_id).await?;
            }
            Some(
                store
                    .record_milestone_human_experience(&RecordHumanExperienceInput {
                        repo_key: repo_key.clone(),
                        milestone_id,
                        status,
                        note,
                        expected_integration_id: integration_id,
                        expected_build_id: build_id,
                        expected_candidate_digest: candidate_digest,
                        expected_milestone_revision: milestone_revision,
                    })
                    .await
                    .map_err(safe_store_error)?,
            )
        }
        MilestoneAction::ReconcileRestart => {
            store
                .reconcile_milestones_after_restart(&repo_key)
                .await
                .map_err(safe_store_error)?;
            None
        }
    };
    emit_change(&app, &repo_key);
    Ok(result)
}

/// Verified P0 delivery binding passed by production handoff entrypoints so Git capture and
/// `SQLite` persistence strictly enforce the exact reviewed checkout fingerprint, task ID/revision,
/// plan ID/version, and worktree path (preventing TOCTOU swaps or stale plan endorsement).
#[derive(Debug, Clone)]
pub(crate) struct VerifiedHandoffBinding {
    pub verified_fingerprint: String,
    pub task_id: String,
    pub task_revision: i64,
    pub plan_id: String,
    pub plan_version: i64,
    pub worktree_path: PathBuf,
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn capture_milestone_artifact_inner(
    store: &LocalSnapshotStore,
    repo_key: &str,
    milestone_id: &str,
    task_key: &str,
    worktree_path: &Path,
    base_commit_override: Option<&str>,
    allowed_untracked: Option<BTreeSet<String>>,
    binding: Option<&VerifiedHandoffBinding>,
) -> Result<MilestoneArtifactRecord, String> {
    let graph = store
        .get_milestone_graph(repo_key, milestone_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "milestone_not_found".to_owned())?;
    if graph.milestone.paused
        || graph.milestone.cancelled
        || graph.milestone.frozen
        || graph.milestone.authorized_revision.is_none()
        || graph.milestone.authorized_revision != Some(graph.milestone.graph_revision)
    {
        return Err(
            "milestone_inactive::Cannot record handoff artifact while milestone is paused, cancelled, frozen, or unauthorized."
                .into(),
        );
    }
    let task = graph
        .tasks
        .iter()
        .find(|t| t.task_key == task_key)
        .ok_or_else(|| "missing_task".to_owned())?;
    if matches!(task.state.as_str(), "draft" | "cancelled" | "frozen") {
        return Err(format!(
            "task_not_active::Milestone task '{}' is '{}' and cannot produce an artifact.",
            task.task_key, task.state
        ));
    }

    let canonical_wt = normalize_path(worktree_path);
    let (task_id, task_revision, plan_id, plan_version) = if let Some(b) = binding {
        if normalize_path(&b.worktree_path) != canonical_wt {
            return Err(
                "worktree_mismatch::Capture worktree does not match the verified submission worktree."
                    .into(),
            );
        }
        if task.task_id.as_deref() != Some(b.task_id.as_str()) {
            return Err(
                "task_mismatch::Verified submission task ID does not match the milestone subtask."
                    .into(),
            );
        }
        if task.task_revision != Some(b.task_revision) {
            return Err(
                "stale_task_revision::Verified submission task revision no longer matches the milestone subtask."
                    .into(),
            );
        }
        if task.plan_id.as_deref() != Some(b.plan_id.as_str())
            || task.plan_version != Some(b.plan_version)
        {
            return Err(
                "stale_plan_binding::Verified submission plan no longer matches the current milestone task plan."
                    .into(),
            );
        }
        (
            b.task_id.clone(),
            b.task_revision,
            Some(b.plan_id.clone()),
            Some(b.plan_version),
        )
    } else {
        let tid = task.task_id.clone().ok_or_else(|| {
            "task_not_bound::Milestone task has not been authorized yet.".to_owned()
        })?;
        let trev = task.task_revision.ok_or_else(|| {
            "task_revision_missing::Milestone task has no bound revision.".to_owned()
        })?;
        (tid, trev, task.plan_id.clone(), task.plan_version)
    };

    // Re-verify ALL upstream dependencies (`artifact_ready` AND `evidence_ready`) live on disk.
    let live_resolved =
        verify_all_upstream_dependencies_live(store, repo_key, milestone_id, task_key).await?;
    let mut expected_upstream_digests = BTreeMap::new();
    for dep in graph
        .dependencies
        .iter()
        .filter(|d| d.to_task_key == task_key)
    {
        let art = live_resolved
            .all_dependencies
            .iter()
            .find(|a| a.task_key == dep.from_task_key)
            .ok_or_else(|| {
                format!(
                    "dependency_unverified::Upstream task '{}' has no valid artifact.",
                    dep.from_task_key
                )
            })?;
        expected_upstream_digests.insert(dep.from_task_key.clone(), art.content_digest.clone());
    }

    let base_commit = base_commit_override
        .map(ToOwned::to_owned)
        .or_else(|| task.synthetic_base_commit.clone())
        .or_else(|| graph.milestone.base_commit.clone())
        .ok_or_else(|| "baseline_missing::Milestone has no base commit.".to_owned())?;
    let allow_commit = graph.milestone.commit_policy == "allow_commit";

    let wt_for_git = canonical_wt.clone();
    let base_for_git = base_commit.clone();
    let captured = tokio::task::spawn_blocking(move || {
        handoff_git::capture_task_handoff(
            &wt_for_git,
            &base_for_git,
            allow_commit,
            allowed_untracked.as_ref(),
        )
    })
    .await
    .map_err(|_| "handoff_capture_panicked".to_owned())??;

    // Production TOCTOU guard: reject if the checkout mutated between delivery verification and Git capture!
    if let Some(b) = binding
        && captured.source_fingerprint != b.verified_fingerprint
    {
        return Err(
            "source_worktree_drifted::Checkout fingerprint changed after delivery verification; re-run verification before handoff."
                .into(),
        );
    }

    // `dedup_sources` contains ONLY the actual `artifact_ready` inheritance chain (never `evidence_ready`-only edges).
    let dedup_sources = transitive_artifact_inheritance_order(
        &graph.topological_order,
        &graph.dependencies,
        task_key,
    );

    store
        .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
            repo_key: repo_key.to_owned(),
            milestone_id: milestone_id.to_owned(),
            task_key: task_key.to_owned(),
            task_id,
            task_revision,
            plan_id,
            plan_version,
            base_commit: captured.base_commit,
            commit_oid: captured.commit_oid,
            source_fingerprint: captured.source_fingerprint,
            source_worktree_path: Some(canonical_wt.to_string_lossy().into_owned()),
            content_digest: captured.content_digest,
            manifest_json: captured.manifest_json,
            patch_text: captured.patch_text,
            dedup_sources,
            expected_upstream_digests,
        })
        .await
        .map_err(safe_store_error)
}

/// Production artifact capture entrypoint: strictly requires a `VerifiedHandoffBinding`
/// obtained from `delivery::verify_submission_for_milestone_handoff`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn capture_verified_milestone_artifact_core(
    store: &LocalSnapshotStore,
    repo_key: &str,
    milestone_id: &str,
    task_key: &str,
    binding: &VerifiedHandoffBinding,
    base_commit_override: Option<&str>,
    allowed_untracked: Option<BTreeSet<String>>,
) -> Result<MilestoneArtifactRecord, String> {
    capture_milestone_artifact_inner(
        store,
        repo_key,
        milestone_id,
        task_key,
        &binding.worktree_path,
        base_commit_override,
        allowed_untracked,
        Some(binding),
    )
    .await
}

/// Test/QA fixture-only artifact capture helper (does not require a P0 `OrchestratorPlan`).
#[cfg(any(test, feature = "lead-desktop-qa"))]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn capture_and_record_milestone_artifact_core(
    store: &LocalSnapshotStore,
    repo_key: &str,
    milestone_id: &str,
    task_key: &str,
    worktree_path: &Path,
    base_commit_override: Option<&str>,
    allowed_untracked: Option<BTreeSet<String>>,
) -> Result<MilestoneArtifactRecord, String> {
    capture_milestone_artifact_inner(
        store,
        repo_key,
        milestone_id,
        task_key,
        worktree_path,
        base_commit_override,
        allowed_untracked,
        None,
    )
    .await
}

/// Hardened handoff preparation command: resolves the task's bound managed checkout from
/// `SQLite`, verifies checkout identity and full P0 delivery evidence (independent read-only
/// review `APPROVE` + configured project tests passed + matching live fingerprint), and
/// permits only explicitly verified new files. Never accepts arbitrary client worktrees or commits.
#[tauri::command]
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) async fn prepare_milestone_task_handoff(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    milestone_id: String,
    task_key: String,
    declared_new_files: Option<Vec<String>>,
) -> Result<MilestoneArtifactRecord, String> {
    verify_trusted_main_window_label(window.label())?;
    verify_project(&app, &project_path, &repo_key)?;
    let graph = app_state
        .store
        .get_milestone_graph(&repo_key, &milestone_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "milestone_not_found".to_owned())?;
    let ms_task = graph
        .tasks
        .iter()
        .find(|t| t.task_key == task_key)
        .ok_or_else(|| "missing_task".to_owned())?;
    let task_id = ms_task
        .task_id
        .as_deref()
        .ok_or_else(|| "task_not_bound::Milestone task has not been authorized yet.".to_owned())?;
    let submission = app_state
        .store
        .latest_pipeline_plan_for_task(&repo_key, task_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| {
            "missing_pipeline_submission::Milestone task has no approved pipeline submission."
                .to_owned()
        })?;
    let identity = checkout_identity(
        &app,
        &project_path,
        &repo_key,
        Path::new(&submission.worktree_path),
    )
    .await?;
    if identity != submission.worktree_identity {
        return Err(
            "checkout_replaced::Managed worktree identity does not match the approved submission."
                .into(),
        );
    }
    let verified =
        delivery::verify_submission_for_milestone_handoff(&app_state.store, &submission).await?;
    let approved_scope_files = explicit_allowed_new_files_for_task(ms_task);
    let allowed_set = if let Some(requested) = declared_new_files {
        let mut set = BTreeSet::new();
        for path in requested {
            let trimmed = path.trim();
            if trimmed.is_empty() {
                continue;
            }
            handoff_git::validate_handoff_path(trimmed)?;
            if !verified.observed_dirty_files.contains(trimmed) {
                return Err(format!(
                    "unauthorized_untracked_file::Declared file '{trimmed}' was not part of the verified checkout."
                ));
            }
            if !approved_scope_files.contains(trimmed) {
                return Err(format!(
                    "unauthorized_untracked_file::Declared file '{trimmed}' is outside the approved task scope."
                ));
            }
            set.insert(trimmed.to_owned());
        }
        set
    } else {
        // Never implicitly bless all checkout dirty files: only files explicitly declared in
        // the approved task scope (and observed in the verified checkout) are permitted.
        approved_scope_files
            .intersection(&verified.observed_dirty_files)
            .cloned()
            .collect()
    };
    let base_commit = ms_task
        .synthetic_base_commit
        .as_deref()
        .or(graph.milestone.base_commit.as_deref());
    let binding = VerifiedHandoffBinding {
        verified_fingerprint: verified.verified_fingerprint,
        task_id: verified.task_id,
        task_revision: verified.task_revision,
        plan_id: verified.plan_id,
        plan_version: verified.plan_version,
        worktree_path: PathBuf::from(&verified.worktree_path),
    };
    let artifact = capture_verified_milestone_artifact_core(
        &app_state.store,
        &repo_key,
        &milestone_id,
        &task_key,
        &binding,
        base_commit,
        Some(allowed_set),
    )
    .await?;
    emit_change(&app, &repo_key);
    Ok(artifact)
}

/// Only a complete report bound to the isolated candidate can supply passing evidence.
/// Wrapper commands use the same report detection as ordinary pipeline tests.
async fn collect_integration_report(
    store: &LocalSnapshotStore,
    milestone: &snapshot_store::milestones::MilestoneRecord,
    integration_id: &str,
    mat: &handoff_git::MaterializedWorktree,
    cmd: &snapshot_store::pipeline_store::PipelineTestCommand,
    exit_code: Option<i32>,
    capture: &crate::commands::agent_cli_driver::pipeline_test::ControlledTestReportCapture,
) -> Result<(super::adapters::ParsedTestReport, Vec<String>), String> {
    use super::adapters::{self, ParsedStatus, TestAdapterKind};

    let (full_text, rep_path, truncated) = capture
        .read_effective_report()
        .map_err(|err| format!("integration_report_missing::{err}"))?;
    let parsed = adapters::parse_test_report(
        Some(cmd),
        &full_text,
        exit_code,
        &mat.worktree_path,
        truncated,
    );
    parsed
        .validate_binding(integration_id, Some(&mat.synthetic_commit_oid))
        .map_err(|err| format!("integration_report_binding_mismatch::{err}"))?;
    if parsed.adapter == TestAdapterKind::PerformanceSample {
        return Err(
            "integration_adapter_failed::A performance sample cannot replace integration tests."
                .into(),
        );
    }
    if parsed.status != ParsedStatus::Passed || exit_code != Some(0) {
        let diag = parsed.diagnostic.unwrap_or_else(|| {
            format!(
                "Adapter '{}' reported status '{:?}'.",
                parsed.adapter.as_str(),
                parsed.status
            )
        });
        return Err(format!("integration_adapter_failed::{diag}"));
    }

    let allowed_roots = [PathBuf::from(&mat.worktree_path), capture.run_dir.clone()];
    let vault_root = adapters::default_vault_root();
    let report = adapters::ingest_controlled_artifact(
        store,
        &vault_root,
        &milestone.repo_key,
        None,
        None,
        Some(&milestone.id),
        "test_report",
        &rep_path,
        &allowed_roots,
    )
    .await
    .map_err(|err| format!("integration_report_ingest_failed::{err}"))?;
    if report.sha256 != sha256_hex(full_text.as_bytes()) {
        return Err(
            "integration_report_changed::Report changed after parsing. Re-run integration.".into(),
        );
    }
    let mut ids = vec![report.id];
    let mut has_case_reviewable = false;
    for att in &parsed.attachments {
        let resolved = Path::new(&mat.worktree_path).join(&att.source_path);
        let stored = adapters::ingest_controlled_artifact(
            store,
            &vault_root,
            &milestone.repo_key,
            None,
            None,
            Some(&milestone.id),
            &att.kind,
            &resolved,
            &allowed_roots,
        )
        .await
        .map_err(|err| {
            format!(
                "integration_artifact_invalid::{} ({}): {err}",
                att.source_path, att.kind
            )
        })?;
        if matches!(att.kind.as_str(), "screenshot" | "trace")
            && att
                .case_id
                .as_ref()
                .is_some_and(|cid| parsed.passed_case_names.contains(cid))
        {
            has_case_reviewable = true;
        }
        ids.push(stored.id);
    }
    if parsed.adapter == TestAdapterKind::Playwright && !has_case_reviewable {
        return Err("integration_artifact_invalid::Playwright integration passed without a valid case-linked screenshot or trace artifact.".into());
    }
    Ok((parsed, ids))
}

/// Core isolated integration runner: re-verifies live upstream sources on disk, deduplicates
/// upstream sources (`A -> B` + `C`), detects conflicts without overwriting, materializes an
/// isolated detached managed worktree on an unreachable ODB synthetic commit (touching zero
/// user refs or primary worktree), runs P0's bounded project test command (never treating
/// unconfigured tests as passed), re-verifies worktree cleanliness & live sources after tests,
/// and records the candidate-bound result.
#[allow(clippy::too_many_lines)]
pub(crate) async fn execute_milestone_integration_core(
    store: &LocalSnapshotStore,
    primary_root: &Path,
    repo_key: &str,
    milestone_id: &str,
) -> Result<MilestoneIntegrationOutcome, String> {
    // Re-verify every verified task's manifest & live source worktree on disk BEFORE integrating.
    let graph = verify_all_milestone_artifacts_live(store, repo_key, milestone_id).await?;

    if graph.milestone.paused || graph.milestone.cancelled || graph.milestone.frozen {
        return Err(
            "milestone_immutable::Paused, cancelled, or frozen milestones cannot be integrated."
                .into(),
        );
    }
    let milestone_rev = graph.milestone.authorized_revision.ok_or_else(|| {
        "milestone_not_authorized::Authorize the milestone before integration.".to_owned()
    })?;
    let base_commit = graph
        .milestone
        .base_commit
        .clone()
        .ok_or_else(|| "baseline_missing::Milestone has no base commit.".to_owned())?;

    let tasks_by_key: BTreeMap<&str, _> = graph
        .tasks
        .iter()
        .map(|t| (t.task_key.as_str(), t))
        .collect();

    // Collect verified required tasks (mandatory) + verified optional tasks in topological order.
    let mut bundles = Vec::new();
    let mut included_artifact_ids = Vec::new();
    for key in &graph.topological_order {
        let Some(task) = tasks_by_key.get(key.as_str()) else {
            continue;
        };
        if task.state != "verified" || task.verified_artifact_digest.is_none() {
            if task.required {
                return Err(format!(
                    "required_task_unverified::Required task '{}' is '{}' and cannot be integrated yet.",
                    task.task_key, task.state
                ));
            }
            continue;
        }
        let digest = task.verified_artifact_digest.as_deref().unwrap_or_default();
        let artifact = graph
            .artifacts
            .iter()
            .find(|a| {
                a.task_key == task.task_key && a.status == "valid" && a.content_digest == digest
            })
            .ok_or_else(|| {
                format!(
                    "artifact_missing::Valid handoff artifact for task '{}' was not found.",
                    task.task_key
                )
            })?;
        let manifest: HandoffManifest = serde_json::from_str(&artifact.manifest_json)
            .map_err(|err| format!("manifest_corrupt::{err}"))?;
        let dedup_sources: Vec<String> =
            serde_json::from_str(&artifact.dedup_sources_json).unwrap_or_default();
        included_artifact_ids.push(artifact.id.clone());
        bundles.push(HandoffBundle {
            artifact_id: artifact.id.clone(),
            task_key: task.task_key.clone(),
            manifest,
            dedup_sources,
        });
    }

    let test_command = store
        .pipeline_test_command(repo_key)
        .await
        .map_err(safe_store_error)?;

    let integration_id = format!("msi-{}", Uuid::new_v4());
    let build_id = format!("build-{}", Uuid::new_v4().simple());
    let root_buf = primary_root.to_path_buf();
    let base_for_git = base_commit.clone();
    let wt_name = format!("ms-integ-{}", &build_id[..20]);
    let label = format!("{} ({})", graph.milestone.version_label, build_id);

    let git_outcome = tokio::task::spawn_blocking(move || -> Result<_, String> {
        let primary_repo = git2::Repository::open_ext(
            &root_buf,
            git2::RepositoryOpenFlags::NO_SEARCH,
            &[] as &[&std::ffi::OsStr],
        )
        .map_err(|err| format!("git_open_failed::{err}"))?;

        match handoff_git::merge_handoff_bundles(&primary_repo, &base_for_git, &bundles)? {
            HandoffMergeOutcome::Conflict {
                conflict_paths,
                reason,
            } => Ok((
                None,
                None,
                Vec::new(),
                String::new(),
                conflict_paths,
                Some(reason),
            )),
            HandoffMergeOutcome::Merged {
                entries,
                dedup_order,
                candidate_digest,
            } => {
                let materialized = handoff_git::materialize_synthetic_baseline_worktree(
                    &root_buf,
                    &base_for_git,
                    &entries,
                    &wt_name,
                    &label,
                )?;
                let dual = handoff_git::compute_full_and_incremental_diff(
                    Path::new(&materialized.worktree_path),
                    &materialized.base_commit,
                    &materialized.synthetic_commit_oid,
                )
                .ok();
                Ok((
                    Some(materialized),
                    dual,
                    dedup_order,
                    candidate_digest,
                    Vec::new(),
                    None,
                ))
            }
        }
    })
    .await
    .map_err(|_| "integration_worker_panicked".to_owned())??;

    let (materialized, dual_diff, dedup_order, candidate_digest, conflict_paths, conflict_reason) =
        git_outcome;

    let (status, test_status, test_exit_code, test_summary, failure_reason) = if !conflict_paths
        .is_empty()
    {
        (
            "needs_integration".to_owned(),
            "pending".to_owned(),
            None,
            None,
            conflict_reason,
        )
    } else if let Some(ref mat) = materialized {
        if let Some(ref cmd) = test_command {
            let test_timeout =
                Duration::from_secs(super::super::DEFAULT_STEP_EXECUTION_TIMEOUT_SECS);
            match run_bounded_test_command_captured(
                cmd,
                Path::new(&mat.worktree_path),
                test_timeout,
            )
            .await
            {
                Ok((exit_code, summary, capture)) => {
                    let report = collect_integration_report(
                        store,
                        &graph.milestone,
                        &integration_id,
                        mat,
                        cmd,
                        exit_code,
                        &capture,
                    )
                    .await;
                    capture.cleanup();
                    let after_fp = compute_workspace_fingerprint(&mat.worktree_path).await;
                    let result = if after_fp.issue.is_some()
                        || after_fp.fingerprint == "unavailable"
                        || after_fp.fingerprint != mat.clean_fingerprint
                    {
                        Err("integration_test_mutated_checkout::Integration tests modified files inside the isolated candidate worktree.".to_owned())
                    } else {
                        match report {
                            Err(err) => Err(err),
                            Ok((parsed, integ_artifact_ids)) => {
                                let evidence = StoredVerificationEvidence {
                                    id: format!("ev_{}", Uuid::new_v4().simple()),
                                    repo_key: repo_key.to_owned(),
                                    task_id: milestone_id.to_owned(),
                                    task_revision: milestone_rev,
                                    plan_id: None,
                                    plan_version: None,
                                    step_id: Some("milestone-integration-tests".to_owned()),
                                    run_id: Some(integration_id.clone()),
                                    criterion_id: None,
                                    criterion_digest: None,
                                    evidence_type: parsed.adapter.evidence_type().to_owned(),
                                    source_kind: "native_test_runner".to_owned(),
                                    adapter: Some(parsed.adapter.as_str().to_owned()),
                                    status: "passed".to_owned(),
                                    origin_role: "test_runner".to_owned(),
                                    build_id: Some(build_id.clone()),
                                    head_commit: Some(mat.synthetic_commit_oid.clone()),
                                    fingerprint: Some(mat.clean_fingerprint.clone()),
                                    report_digest: Some(parsed.report_digest),
                                    case_ids_json: json!(parsed.case_names).to_string(),
                                    artifact_ids_json: json!(integ_artifact_ids).to_string(),
                                    summary: summary.chars().take(240).collect(),
                                    detail_json:
                                        json!({"milestoneId": milestone_id, "buildId": build_id})
                                            .to_string(),
                                    created_at_ms: Utc::now().timestamp_millis(),
                                };
                                store
                                    .append_verification_evidence(&evidence)
                                    .await
                                    .map_err(|err| {
                                        format!("integration_evidence_persist_failed::{err}")
                                    })
                            }
                        }
                    };
                    match result {
                        Ok(()) => (
                            "reviewing".to_owned(),
                            "passed".to_owned(),
                            Some(0),
                            Some(summary),
                            None,
                        ),
                        Err(err) => (
                            "failed".to_owned(),
                            "failed".to_owned(),
                            exit_code.map(i64::from),
                            Some(summary),
                            Some(err),
                        ),
                    }
                }
                Err(err) => (
                    "failed".to_owned(),
                    "failed".to_owned(),
                    None,
                    Some(err.clone()),
                    Some(err),
                ),
            }
        } else {
            // Never treat unconfigured tests as passed: keep milestone pending integration
            // until a local project test command is configured and passes.
            (
                    "needs_integration".to_owned(),
                    "pending".to_owned(),
                    None,
                    Some(
                        "No local project test command is configured; configure one before milestone integration can pass."
                            .into(),
                    ),
                    Some(
                        "test_command_unconfigured::Configure a local project test command before milestone integration can pass."
                            .into(),
                    ),
                )
        }
    } else {
        (
            "failed".to_owned(),
            "failed".to_owned(),
            None,
            None,
            Some("integration_materialization_missing".into()),
        )
    };

    // Re-check live upstream sources and milestone status AFTER tests finish so concurrent
    // upstream drift, pause, cancel, or freeze cannot publish a stale passing candidate.
    if status == "reviewing" {
        let post_graph = verify_all_milestone_artifacts_live(store, repo_key, milestone_id).await?;
        if post_graph.milestone.paused
            || post_graph.milestone.cancelled
            || post_graph.milestone.frozen
            || post_graph.milestone.authorized_revision != Some(milestone_rev)
        {
            return Err(
                "milestone_changed_during_integration::Milestone was paused, cancelled, frozen, or modified while integration tests ran."
                    .into(),
            );
        }
    }

    let effective_digest = if candidate_digest.is_empty() {
        sha256_hex(
            json!({
                "milestoneId": milestone_id,
                "conflictPaths": conflict_paths,
                "buildId": build_id,
            })
            .to_string()
            .as_bytes(),
        )
    } else {
        candidate_digest
    };

    let integration = store
        .save_milestone_integration(&SaveMilestoneIntegrationInput {
            id: integration_id,
            repo_key: repo_key.to_owned(),
            milestone_id: milestone_id.to_owned(),
            milestone_revision: milestone_rev,
            candidate_digest: effective_digest,
            build_id,
            base_commit,
            synthetic_commit_oid: materialized
                .as_ref()
                .map(|m| m.synthetic_commit_oid.clone()),
            worktree_path: materialized.as_ref().map(|m| m.worktree_path.clone()),
            worktree_identity: materialized.as_ref().map(|m| m.clean_fingerprint.clone()),
            included_artifact_ids,
            dedup_order,
            conflict_paths,
            test_status,
            test_exit_code,
            test_summary,
            status,
            failure_reason,
        })
        .await
        .map_err(safe_store_error)?;

    let updated_graph = store
        .get_milestone_graph(repo_key, milestone_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "milestone_missing".to_owned())?;

    Ok(MilestoneIntegrationOutcome {
        graph: updated_graph,
        integration,
        dual_diff,
    })
}

#[tauri::command]
pub(crate) async fn run_milestone_integration(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    milestone_id: String,
) -> Result<MilestoneIntegrationOutcome, String> {
    verify_trusted_main_window_label(window.label())?;
    verify_project(&app, &project_path, &repo_key)?;
    let outcome = execute_milestone_integration_core(
        &app_state.store,
        Path::new(&project_path),
        &repo_key,
        &milestone_id,
    )
    .await?;
    if let Some(ref wt_path) = outcome.integration.worktree_path {
        let _ = register_registered_project_task_checkout(
            app.clone(),
            PathBuf::from(&project_path),
            repo_key.clone(),
            PathBuf::from(wt_path),
        )
        .await;
    }
    emit_change(&app, &repo_key);
    Ok(outcome)
}

/// Backend-only helper that verifies live candidate & upstream state before persisting an
/// `independent: true` final review artifact in `local_orchestrator_artifacts` and recording
/// the bound review verdict atomically.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) async fn persist_independent_integration_review(
    store: &LocalSnapshotStore,
    repo_key: &str,
    milestone_id: &str,
    expected_integration_id: &str,
    expected_milestone_rev: i64,
    candidate_digest: &str,
    build_id: &str,
    expected_worktree_path: &str,
    expected_worktree_identity: &str,
    reviewer_engine: &str,
    reviewer_model: Option<&str>,
    verdict: &str,
    review_summary: &str,
    dual_diff: Option<&DualDiffReport>,
) -> Result<MilestoneGraph, String> {
    if !matches!(verdict, "APPROVE" | "REQUEST_CHANGES" | "REJECT") {
        return Err(format!(
            "invalid_review_verdict::Unsupported verdict '{verdict}'."
        ));
    }

    // Re-verify live candidate worktree fingerprint AFTER review (read-only contract!).
    let after_fp = compute_workspace_fingerprint(expected_worktree_path).await;
    if after_fp.issue.is_some()
        || after_fp.fingerprint == "unavailable"
        || after_fp.fingerprint != expected_worktree_identity
    {
        return Err(
            "review_contract_violation::Integration candidate worktree changed during or after read-only independent review."
                .into(),
        );
    }

    // Re-verify all live upstream source worktrees AND milestone state before publishing verdict.
    let current_graph = verify_milestone_live_state(store, repo_key, milestone_id).await?;
    if current_graph.milestone.paused
        || current_graph.milestone.cancelled
        || current_graph.milestone.frozen
        || current_graph.milestone.authorized_revision != Some(expected_milestone_rev)
    {
        return Err(
            "milestone_changed_during_review::Milestone was paused, cancelled, frozen, or modified during final review."
                .into(),
        );
    }
    let current_integ = current_graph
        .latest_integration
        .as_ref()
        .ok_or_else(|| "missing_integration::Milestone has no active integration.".to_owned())?;
    if current_integ.id != expected_integration_id
        || current_integ.status != "reviewing"
        || current_integ.test_status != "passed"
        || current_integ.candidate_digest != candidate_digest
        || current_integ.build_id != build_id
    {
        return Err(
            "stale_integration_review::Integration candidate changed or is no longer awaiting review."
                .into(),
        );
    }

    let review_artifact_id = format!("ms-review-{}", Uuid::new_v4().simple());
    let artifact_payload = json!({
        "independent": true,
        "kind": "milestone_integration_review",
        "repoKey": repo_key,
        "milestoneId": milestone_id,
        "milestoneRevision": expected_milestone_rev,
        "integrationId": expected_integration_id,
        "candidateDigest": candidate_digest,
        "buildId": build_id,
        "worktreeIdentity": expected_worktree_identity,
        "reviewerEngine": reviewer_engine,
        "reviewerModel": reviewer_model,
        "verdict": verdict,
        "summary": review_summary,
        "fullChangedPaths": dual_diff.map(|d| &d.full_changed_paths),
        "incrementalChangedPaths": dual_diff.map(|d| &d.incremental_changed_paths),
        "recordedAt": Utc::now().to_rfc3339(),
    });
    store
        .upsert_orchestrator_artifact(
            &review_artifact_id,
            repo_key,
            None,
            Some("milestone-final-review"),
            &review_artifact_id,
            &artifact_payload.to_string(),
            &Utc::now().to_rfc3339(),
        )
        .await
        .map_err(safe_store_error)?;

    store
        .record_milestone_integration_review(&RecordIntegrationReviewInput {
            repo_key: repo_key.to_owned(),
            milestone_id: milestone_id.to_owned(),
            integration_id: expected_integration_id.to_owned(),
            candidate_digest: candidate_digest.to_owned(),
            build_id: build_id.to_owned(),
            review_verdict: verdict.to_owned(),
            review_artifact_id,
            review_summary: review_summary.to_owned(),
        })
        .await
        .map_err(safe_store_error)?;

    store
        .get_milestone_graph(repo_key, milestone_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "milestone_missing".to_owned())
}

/// Runs the real locked independent read-only CLI reviewer on the current passing integration
/// candidate, checking candidate & upstream live fingerprints BEFORE and AFTER the turn,
/// generating a backend `independent: true` review artifact bound to `(candidateDigest, buildId)`,
/// and atomically recording the verdict. Client self-reported verdicts are never accepted.
#[allow(clippy::too_many_lines)]
pub(crate) async fn execute_milestone_integration_review_core(
    app: &AppHandle,
    store: &LocalSnapshotStore,
    project_path: &Path,
    repo_key: &str,
    milestone_id: &str,
) -> Result<MilestoneGraph, String> {
    ensure_remote_ai_allowed(store, None).await?;
    let graph = verify_milestone_live_state(store, repo_key, milestone_id).await?;
    if graph.milestone.paused || graph.milestone.cancelled || graph.milestone.frozen {
        return Err(
            "milestone_inactive::Paused, cancelled, or frozen milestones cannot run final review."
                .into(),
        );
    }
    let milestone_rev = graph.milestone.authorized_revision.ok_or_else(|| {
        "milestone_not_authorized::Authorize the milestone before final review.".to_owned()
    })?;
    let integration = graph
        .latest_integration
        .as_ref()
        .ok_or_else(|| {
            "missing_integration::Run milestone integration and pass project tests before final review."
                .to_owned()
        })?
        .clone();
    if integration.status != "reviewing" || integration.test_status != "passed" {
        return Err(format!(
            "integration_not_ready::Integration status is '{}' (tests='{}'); tests must pass before independent final review.",
            integration.status, integration.test_status
        ));
    }
    let wt_path = integration.worktree_path.clone().ok_or_else(|| {
        "missing_integration_worktree::Integration candidate has no materialized worktree."
            .to_owned()
    })?;
    let wt_identity = integration.worktree_identity.clone().ok_or_else(|| {
        "missing_worktree_identity::Integration candidate lacks a baseline worktree fingerprint."
            .to_owned()
    })?;
    let synth_oid = integration.synthetic_commit_oid.clone().ok_or_else(|| {
        "missing_synthetic_commit::Integration candidate lacks a synthetic commit baseline."
            .to_owned()
    })?;

    // Verify integration worktree fingerprint BEFORE launching reviewer.
    let before_fp = compute_workspace_fingerprint(&wt_path).await;
    if before_fp.issue.is_some()
        || before_fp.fingerprint == "unavailable"
        || before_fp.fingerprint != wt_identity
    {
        return Err(
            "integration_worktree_drifted::Integration candidate worktree changed on disk before review; re-run integration."
                .into(),
        );
    }

    // Resolve locked independent read-only reviewer from milestone's authorized team.
    let raw_collab = graph
        .milestone
        .authorized_collaboration_json
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            "missing_independent_reviewer::Milestone must lock an authorized developer + independent read-only reviewer team before final review."
                .to_owned()
        })?;
    let collaboration: Collaboration = serde_json::from_str(raw_collab)
        .map_err(|err| format!("invalid_collaboration::Locked milestone team is invalid: {err}"))?;
    collaboration.validate_assignment_only()?;
    let (reviewer_tool, reviewer_model) = collaboration.reviewer_assignment();
    let reviewer_model_owned = reviewer_model.map(ToOwned::to_owned);
    if !supports_enforced_read_only(reviewer_tool) {
        return Err(
            "reviewer_not_read_only::Locked reviewer engine does not support enforced read-only execution."
                .into(),
        );
    }

    // Enforce project-level engine sharing policy before invoking the external CLI reviewer.
    let scope = project_scope(project_path)?;
    let _ = crate::commands::project_context::ensure_engine_sharing_allowed(
        store,
        &scope.repository_id,
        engine_name(reviewer_tool),
        None,
    )
    .await?;

    let wt_for_diff = PathBuf::from(&wt_path);
    let orig_base = integration.base_commit.clone();
    let dual_diff = tokio::task::spawn_blocking(move || {
        handoff_git::compute_full_and_incremental_diff(&wt_for_diff, &orig_base, &synth_oid)
    })
    .await
    .map_err(|_| "diff_worker_panicked".to_owned())?
    .ok();

    let prompt = build_integration_review_prompt(&graph, &integration, dual_diff.as_ref());
    let request_id = format!("ms-finrev-{}", Uuid::new_v4().simple());

    let turn = Box::pin(execute_cli_turn_internal(
        app.clone(),
        request_id,
        reviewer_tool,
        wt_path.clone(),
        prompt,
        None,
        None,
        Some("read_only".to_owned()),
        CliRuntimeLaunchOptions {
            model: reviewer_model_owned.clone(),
            cli_sandbox: Some("plan_readonly".to_owned()),
            ..Default::default()
        },
        Vec::new(),
        None,
        false,
        false,
        true,
        Some(super::super::DEFAULT_STEP_EXECUTION_TIMEOUT_SECS),
        None,
        None,
        AgentHandoffLaunch::default(),
    ))
    .await?;

    let verdict = parse_integration_review_verdict(&turn.content).unwrap_or("REQUEST_CHANGES");
    let summary: String = turn.content.trim().chars().take(2000).collect();
    let summary = if summary.is_empty() {
        format!("Independent read-only reviewer returned {verdict}.")
    } else {
        summary
    };

    persist_independent_integration_review(
        store,
        repo_key,
        milestone_id,
        &integration.id,
        milestone_rev,
        &integration.candidate_digest,
        &integration.build_id,
        &wt_path,
        &wt_identity,
        engine_name(reviewer_tool),
        reviewer_model_owned.as_deref(),
        verdict,
        &summary,
        dual_diff.as_ref(),
    )
    .await
}

#[tauri::command]
pub(crate) async fn run_milestone_integration_review(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    milestone_id: String,
) -> Result<MilestoneGraph, String> {
    verify_trusted_main_window_label(window.label())?;
    let active_root = verify_project(&app, &project_path, &repo_key)?;
    let graph = execute_milestone_integration_review_core(
        &app,
        &app_state.store,
        &active_root,
        &repo_key,
        &milestone_id,
    )
    .await?;
    emit_change(&app, &repo_key);
    Ok(graph)
}

#[cfg(test)]
mod tests {
    use super::*;
    use snapshot_store::{
        milestones::{MilestoneAcceptanceCriterion, MilestoneDependencyInput, MilestoneTaskInput},
        pipeline_store::PipelineTestCommand,
    };
    use std::fs;
    use sync_engine::sanitize::strip_sensitive_json_fields;

    fn init_demo_repo(name: &str) -> (PathBuf, PathBuf, String) {
        let parent = std::env::temp_dir().join(format!("nodal-ms-e2e-{name}-{}", Uuid::new_v4()));
        let root = parent.join("repo");
        fs::create_dir_all(&root).unwrap();
        let repo = git2::Repository::init(&root).unwrap();
        fs::write(root.join("app.py"), "def ok():\n    return True\n").unwrap();
        fs::write(
            root.join("test_app.py"),
            "import unittest\nimport app\n\nclass Base(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(app.ok())\n",
        )
        .unwrap();
        let mut idx = repo.index().unwrap();
        for f in ["app.py", "test_app.py"] {
            idx.add_path(Path::new(f)).unwrap();
        }
        idx.write().unwrap();
        let tree = repo.find_tree(idx.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("Demo", "demo@nodalstudio.local").unwrap();
        let oid = repo
            .commit(Some("HEAD"), &sig, &sig, "Init", &tree, &[])
            .unwrap();
        (parent, root, oid.to_string())
    }

    fn allowed(names: &[&str]) -> BTreeSet<String> {
        names.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn parses_strict_integration_review_verdicts() {
        assert_eq!(
            parse_integration_review_verdict("All checks verified.\nVERDICT: APPROVE"),
            Some("APPROVE")
        );
        assert_eq!(
            parse_integration_review_verdict("Found regression.\n**VERDICT: REQUEST_CHANGES**"),
            Some("REQUEST_CHANGES")
        );
        assert_eq!(
            parse_integration_review_verdict("VERDICT: REJECT"),
            Some("REJECT")
        );
        // Reject missing, ambiguous extra words, conflicting, or duplicate verdict lines!
        assert_eq!(parse_integration_review_verdict("Looks fine to me"), None);
        assert_eq!(
            parse_integration_review_verdict("VERDICT: APPROVE with minor issues"),
            None
        );
        assert_eq!(
            parse_integration_review_verdict("VERDICT: REQUEST_CHANGES\nVERDICT: APPROVE"),
            None
        );
        assert_eq!(
            parse_integration_review_verdict("VERDICT: APPROVE\nVERDICT: APPROVE"),
            None
        );
        assert_eq!(parse_integration_review_verdict("VERDICT: APPROVED"), None);
    }

    #[test]
    fn explicit_allowed_new_files_rejects_globs_sensitive_and_unscoped_paths() {
        let task = MilestoneTaskRecord {
            milestone_id: "m1".into(),
            task_key: "A".into(),
            repo_key: "r1".into(),
            child_topic: "c1".into(),
            title: "T".into(),
            goal: "G".into(),
            scope: "src/export.py, tests/test_export.py, *.py, .env, ../escape.py, .git/config"
                .into(),
            exclusions: String::new(),
            acceptance_criteria_json: "[]".into(),
            required: true,
            order_index: 1,
            task_id: None,
            task_revision: None,
            proposal_id: None,
            plan_id: None,
            plan_version: None,
            state: "draft".into(),
            verified_artifact_digest: None,
            verified_head_commit: None,
            verified_fingerprint: None,
            verified_at: None,
            invalidated_reason: None,
            synthetic_base_commit: None,
            updated_at: String::new(),
        };
        let allowed = explicit_allowed_new_files_for_task(&task);
        assert_eq!(
            allowed,
            BTreeSet::from([
                "src/export.py".to_owned(),
                "tests/test_export.py".to_owned()
            ])
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn production_p2_dual_window_auth_live_drift_bounded_tests_and_candidate_review() {
        let (parent, primary_root, base_commit) = init_demo_repo("full");
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo_key = "demo-repo";
        let parent_topic = Uuid::new_v4().to_string();

        // Draft BOTH V1.1 and V1.2 in the same parent topic.
        let v1_1 = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: None,
                repo_key: repo_key.into(),
                repository_id: None,
                parent_topic: parent_topic.clone(),
                version_label: "V1.1".into(),
                title: "P2 real integration".into(),
                user_outcome: "Verified export".into(),
                scope: "export.py, ui.py, docs.md".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "Tests and independent review pass".into(),
                base_commit: Some(base_commit.clone()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: Some(0),
                tasks: vec![
                    MilestoneTaskInput {
                        task_key: "A".into(),
                        title: "Export logic + test".into(),
                        goal: "Add export.py and test_export.py".into(),
                        scope: String::new(),
                        exclusions: String::new(),
                        acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                            id: "AC-01".into(),
                            text: "export works".into(),
                        }],
                        required: true,
                        order_index: 1,
                    },
                    MilestoneTaskInput {
                        task_key: "B".into(),
                        title: "UI integration".into(),
                        goal: "Add ui.py".into(),
                        scope: String::new(),
                        exclusions: String::new(),
                        acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                            id: "AC-02".into(),
                            text: "ui calls export".into(),
                        }],
                        required: true,
                        order_index: 2,
                    },
                    MilestoneTaskInput {
                        task_key: "C".into(),
                        title: "Docs".into(),
                        goal: "Add docs.md".into(),
                        scope: String::new(),
                        exclusions: String::new(),
                        acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                            id: "AC-03".into(),
                            text: "docs exist".into(),
                        }],
                        required: true,
                        order_index: 3,
                    },
                ],
                dependencies: vec![MilestoneDependencyInput {
                    from_task_key: "A".into(),
                    to_task_key: "B".into(),
                    kind: "artifact_ready".into(),
                    required_condition: "A verified".into(),
                    repo_key: Some(repo_key.into()),
                }],
            })
            .await
            .unwrap();

        let v1_2 = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: None,
                repo_key: repo_key.into(),
                repository_id: None,
                parent_topic,
                version_label: "V1.2".into(),
                title: "Follow-up polish".into(),
                user_outcome: "Polish".into(),
                scope: "polish.py".into(),
                exclusions: String::new(),
                predecessor_milestone_id: Some(v1_1.milestone.id.clone()),
                key_risks: String::new(),
                delivery_criteria: "Follow-up passes".into(),
                base_commit: Some(base_commit.clone()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: Some(0),
                tasks: vec![MilestoneTaskInput {
                    task_key: "T1".into(),
                    title: "Polish".into(),
                    goal: "Add polish.py".into(),
                    scope: String::new(),
                    exclusions: String::new(),
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-10".into(),
                        text: "polish passes".into(),
                    }],
                    required: true,
                    order_index: 1,
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();

        // Reject arbitrary forged base_commit that does not match actual Git HEAD!
        let forged_head = AuthorizeMilestoneRequest {
            repo_key: repo_key.into(),
            milestone_id: v1_1.milestone.id.clone(),
            expected_graph_revision: 1,
            authorized_turn_id: None,
            level: "L3".into(),
            policy_revision: 0,
            budget: 2,
            collaboration_json: Some(
                json!({
                    "developer": {"engine": "claude_code", "model": "sonnet"},
                    "reviewer": {"engine": "codex", "model": "gpt-5.4"}
                })
                .to_string(),
            ),
            base_commit: Some("0000000000000000000000000000000000000000".into()),
            commit_policy: Some("no_commit".into()),
            cross_engine_recovery: false,
            online_dependencies: false,
            task_keys: None,
        };
        assert!(
            authorize_milestone_core(&store, &primary_root, repo_key, forged_head)
                .await
                .unwrap_err()
                .contains("baseline_mismatch::")
        );

        // Two concurrent windows authorize V1.1 simultaneously -> atomic idempotency!
        // V1.2 MUST remain an untouched draft with zero local_lead_requests.
        let auth_input = AuthorizeMilestoneRequest {
            repo_key: repo_key.into(),
            milestone_id: v1_1.milestone.id.clone(),
            expected_graph_revision: 1,
            authorized_turn_id: None,
            level: "L3".into(),
            policy_revision: 0,
            budget: 2,
            collaboration_json: Some(
                json!({
                    "developer": {"engine": "claude_code", "model": "sonnet"},
                    "reviewer": {"engine": "codex", "model": "gpt-5.4"}
                })
                .to_string(),
            ),
            base_commit: Some(base_commit.clone()),
            commit_policy: Some("no_commit".into()),
            cross_engine_recovery: false,
            online_dependencies: false,
            task_keys: None,
        };
        let (r1, r2) = tokio::join!(
            authorize_milestone_core(&store, &primary_root, repo_key, auth_input.clone()),
            authorize_milestone_core(&store, &primary_root, repo_key, auth_input),
        );
        let auth1 = r1.unwrap();
        let auth2 = r2.unwrap();
        assert_eq!(
            auth1.graph.milestone.base_commit.as_deref(),
            Some(base_commit.as_str())
        );
        assert_eq!(base_commit.len(), 40);
        assert_eq!(auth1.authorized_tasks.len(), 3);
        assert_eq!(auth2.authorized_tasks.len(), 3);
        assert_eq!(
            auth1.authorized_tasks[0].task_id,
            auth2.authorized_tasks[0].task_id
        );
        // Exactly one winner created fresh receipts and one window replayed cleanly.
        assert_ne!(
            auth1.authorized_tasks[0].replayed,
            auth2.authorized_tasks[0].replayed
        );

        // Verify real local_lead_requests exist for V1.1 ONLY (3 tasks), and V1.2 is untouched draft.
        let lead_reqs = store.lead_requests(repo_key).await.unwrap();
        assert_eq!(lead_reqs.len(), 3);
        assert!(lead_reqs.iter().all(|r| r.task_id.starts_with("lead-")));
        let v1_2_after = store
            .get_milestone_graph(repo_key, &v1_2.milestone.id)
            .await
            .unwrap()
            .unwrap();
        assert!(v1_2_after.milestone.authorized_revision.is_none());
        assert_eq!(v1_2_after.tasks[0].state, "draft");

        // Verify sync-engine safety: workspace_records for agent_task contain ZERO local
        // paths/tickets/proofs/credentials and remain clean under strip_sensitive_json_fields.
        let ws_tasks = store
            .list_workspace_records(Some("agent_task"), Some(repo_key), false)
            .await
            .unwrap();
        assert_eq!(ws_tasks.len(), 3);
        for rec in &ws_tasks {
            let mut parsed: Value = serde_json::from_str(&rec.payload_json).unwrap();
            assert!(parsed["deviceWorktreePath"].is_null());
            assert!(parsed.get("ticket").is_none());
            assert!(parsed.get("proof").is_none());
            let stripped = strip_sensitive_json_fields(&mut parsed);
            assert!(stripped.is_empty());
        }

        // Verify claim_lead gates B until A is verified, while A can be claimed immediately!
        let prop_b = auth1
            .authorized_tasks
            .iter()
            .find(|t| t.task_key == "B")
            .unwrap()
            .proposal_id
            .clone();
        assert!(
            store
                .claim_lead(repo_key, &prop_b, "owner-1", false)
                .await
                .is_err()
        );

        // Task A (no commit) adds export.py + test_export.py.
        // Default-deny: capture with allowed_untracked=None MUST reject undeclared new files!
        let wt_a = handoff_git::materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "e2e-a",
            "A",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_a.worktree_path).join("export.py"),
            "def fmt(v):\n    return f'V:{v}'\n",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_a.worktree_path).join("test_export.py"),
            "import unittest\nimport export\n\nclass Exp(unittest.TestCase):\n    def test_fmt(self):\n        self.assertEqual(export.fmt('x'), 'V:x')\n",
        )
        .unwrap();
        assert!(
            capture_and_record_milestone_artifact_core(
                &store,
                repo_key,
                &v1_1.milestone.id,
                "A",
                Path::new(&wt_a.worktree_path),
                Some(&base_commit),
                None,
            )
            .await
            .unwrap_err()
            .contains("unauthorized_untracked_file::")
        );
        let art_a_initial = capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &v1_1.milestone.id,
            "A",
            Path::new(&wt_a.worktree_path),
            Some(&base_commit),
            Some(allowed(&["export.py", "test_export.py"])),
        )
        .await
        .unwrap();
        assert_eq!(art_a_initial.status, "valid");

        // Now B can be claimed via claim_lead because A is verified!
        let claimed_b = store
            .claim_lead(repo_key, &prop_b, "owner-1", false)
            .await
            .unwrap();
        assert_eq!(claimed_b.state, "planning");

        // Live disk drift test: mutate A's source worktree file on disk AFTER A was verified!
        // verify_upstream_artifacts_live MUST detect drift immediately and invalidate A & B!
        fs::write(
            Path::new(&wt_a.worktree_path).join("export.py"),
            "def fmt(v):\n    return f'DRIFT:{v}'\n",
        )
        .unwrap();
        assert!(
            verify_upstream_artifacts_live(&store, repo_key, &v1_1.milestone.id, "B")
                .await
                .unwrap_err()
                .contains("source_worktree_drifted::")
        );
        let after_drift = store
            .get_milestone_graph(repo_key, &v1_1.milestone.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            after_drift
                .tasks
                .iter()
                .find(|t| t.task_key == "A")
                .unwrap()
                .state,
            "invalidated"
        );

        // Recover A cleanly on disk and re-capture A.
        fs::write(
            Path::new(&wt_a.worktree_path).join("export.py"),
            "def fmt(v):\n    return f'V:{v}'\n",
        )
        .unwrap();
        let art_a = capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &v1_1.milestone.id,
            "A",
            Path::new(&wt_a.worktree_path),
            Some(&base_commit),
            Some(allowed(&["export.py", "test_export.py"])),
        )
        .await
        .unwrap();
        assert_eq!(art_a.status, "valid");

        // Task B inherits A cleanly (including test_export.py) and adds ui.py + test_ui.py.
        let man_a: HandoffManifest = serde_json::from_str(&art_a.manifest_json).unwrap();
        let wt_b = handoff_git::materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &man_a.entries,
            "e2e-b",
            "B",
        )
        .unwrap();
        store
            .set_milestone_task_synthetic_base(
                repo_key,
                &v1_1.milestone.id,
                "B",
                &wt_b.synthetic_commit_oid,
            )
            .await
            .unwrap();
        fs::write(
            Path::new(&wt_b.worktree_path).join("ui.py"),
            "import export\n\ndef show(v):\n    return f'[{export.fmt(v)}]'\n",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_b.worktree_path).join("test_ui.py"),
            "import unittest\nimport ui\n\nclass Ui(unittest.TestCase):\n    def test_show(self):\n        self.assertEqual(ui.show('x'), '[V:x]')\n",
        )
        .unwrap();
        capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &v1_1.milestone.id,
            "B",
            Path::new(&wt_b.worktree_path),
            None,
            Some(allowed(&["ui.py", "test_ui.py"])),
        )
        .await
        .unwrap();

        // Task C adds docs.md cleanly.
        let wt_c = handoff_git::materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "e2e-c",
            "C",
        )
        .unwrap();
        fs::write(Path::new(&wt_c.worktree_path).join("docs.md"), "# Docs\n").unwrap();
        capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &v1_1.milestone.id,
            "C",
            Path::new(&wt_c.worktree_path),
            Some(&base_commit),
            Some(allowed(&["docs.md"])),
        )
        .await
        .unwrap();

        // Without a configured test command, integration MUST stop at needs_integration/pending (NEVER passed/skipped!).
        let unconfigured =
            execute_milestone_integration_core(&store, &primary_root, repo_key, &v1_1.milestone.id)
                .await
                .unwrap();
        assert_eq!(unconfigured.integration.status, "needs_integration");
        assert_eq!(unconfigured.integration.test_status, "pending");

        // Configure real local bounded test command (python3 -B unittest).
        store
            .set_pipeline_test_command(
                repo_key,
                Some(&PipelineTestCommand {
                    program: "python3".into(),
                    args: vec!["-B".into(), "-m".into(), "unittest".into(), "-v".into()],
                }),
            )
            .await
            .unwrap();

        // Inject a failing test in B first -> integration must fail with exit != 0.
        fs::write(
            Path::new(&wt_b.worktree_path).join("test_ui.py"),
            "import unittest\nimport ui\n\nclass Ui(unittest.TestCase):\n    def test_show(self):\n        self.assertEqual(ui.show('x'), 'WRONG')\n",
        )
        .unwrap();
        capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &v1_1.milestone.id,
            "B",
            Path::new(&wt_b.worktree_path),
            None,
            Some(allowed(&["ui.py", "test_ui.py"])),
        )
        .await
        .unwrap();
        let failed_test =
            execute_milestone_integration_core(&store, &primary_root, repo_key, &v1_1.milestone.id)
                .await
                .unwrap();
        assert_eq!(failed_test.integration.status, "failed");
        assert_eq!(failed_test.integration.test_status, "failed");
        assert_ne!(failed_test.integration.test_exit_code, Some(0));

        // Fix B's test and re-integrate -> tests pass, enters reviewing!
        fs::write(
            Path::new(&wt_b.worktree_path).join("test_ui.py"),
            "import unittest\nimport ui\n\nclass Ui(unittest.TestCase):\n    def test_show(self):\n        self.assertEqual(ui.show('x'), '[V:x]')\n",
        )
        .unwrap();
        capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &v1_1.milestone.id,
            "B",
            Path::new(&wt_b.worktree_path),
            None,
            Some(allowed(&["ui.py", "test_ui.py"])),
        )
        .await
        .unwrap();
        let ok =
            execute_milestone_integration_core(&store, &primary_root, repo_key, &v1_1.milestone.id)
                .await
                .unwrap();
        assert_eq!(ok.integration.test_status, "passed");
        assert_eq!(ok.integration.status, "reviewing");

        // Pause blocks publishing an independent review verdict!
        store
            .set_milestone_paused(repo_key, &v1_1.milestone.id, true)
            .await
            .unwrap();
        assert!(
            persist_independent_integration_review(
                &store,
                repo_key,
                &v1_1.milestone.id,
                &ok.integration.id,
                ok.integration.milestone_revision,
                &ok.integration.candidate_digest,
                &ok.integration.build_id,
                ok.integration.worktree_path.as_deref().unwrap(),
                ok.integration.worktree_identity.as_deref().unwrap(),
                "codex",
                Some("gpt-5.4"),
                "APPROVE",
                "Verified",
                ok.dual_diff.as_ref(),
            )
            .await
            .unwrap_err()
            .contains("milestone_changed_during_review::")
        );
        store
            .set_milestone_paused(repo_key, &v1_1.milestone.id, false)
            .await
            .unwrap();

        // Backend independent review persists `independent: true` artifact bound to candidateDigest + buildId.
        let reviewed = persist_independent_integration_review(
            &store,
            repo_key,
            &v1_1.milestone.id,
            &ok.integration.id,
            ok.integration.milestone_revision,
            &ok.integration.candidate_digest,
            &ok.integration.build_id,
            ok.integration.worktree_path.as_deref().unwrap(),
            ok.integration.worktree_identity.as_deref().unwrap(),
            "codex",
            Some("gpt-5.4"),
            "APPROVE",
            "Independent read-only review verified export + ui + docs.",
            ok.dual_diff.as_ref(),
        )
        .await
        .unwrap();
        assert_eq!(reviewed.summary.status, "awaiting_experience");
        let rev_art_id = reviewed
            .latest_integration
            .as_ref()
            .unwrap()
            .review_artifact_id
            .as_deref()
            .unwrap();
        let stored_art = store
            .get_orchestrator_artifact(rev_art_id)
            .await
            .unwrap()
            .unwrap();
        let stored_payload: Value = serde_json::from_str(&stored_art.payload_json).unwrap();
        assert_eq!(stored_payload["independent"], true);
        assert_eq!(
            stored_payload["candidateDigest"],
            ok.integration.candidate_digest
        );
        assert_eq!(stored_payload["buildId"], ok.integration.build_id);

        // One-click empty acceptance AND stale/mismatched candidate bindings MUST be rejected;
        // valid human verification evidence bound to the exact current candidate succeeds.
        assert!(
            store
                .record_milestone_human_experience(&RecordHumanExperienceInput {
                    repo_key: repo_key.into(),
                    milestone_id: v1_1.milestone.id.clone(),
                    status: "accepted".into(),
                    note: None,
                    expected_integration_id: ok.integration.id.clone(),
                    expected_build_id: ok.integration.build_id.clone(),
                    expected_candidate_digest: ok.integration.candidate_digest.clone(),
                    expected_milestone_revision: ok.integration.milestone_revision,
                })
                .await
                .is_err()
        );
        assert!(
            store
                .record_milestone_human_experience(&RecordHumanExperienceInput {
                    repo_key: repo_key.into(),
                    milestone_id: v1_1.milestone.id.clone(),
                    status: "accepted".into(),
                    note: Some("ok".into()),
                    expected_integration_id: ok.integration.id.clone(),
                    expected_build_id: ok.integration.build_id.clone(),
                    expected_candidate_digest: ok.integration.candidate_digest.clone(),
                    expected_milestone_revision: ok.integration.milestone_revision,
                })
                .await
                .is_err()
        );
        // Stale UI page holding an older buildId MUST be rejected with candidate_mismatch!
        assert!(
            store
                .record_milestone_human_experience(&RecordHumanExperienceInput {
                    repo_key: repo_key.into(),
                    milestone_id: v1_1.milestone.id.clone(),
                    status: "accepted".into(),
                    note: Some("Verified on an outdated build snapshot.".into()),
                    expected_integration_id: ok.integration.id.clone(),
                    expected_build_id: "build-stale-old".into(),
                    expected_candidate_digest: ok.integration.candidate_digest.clone(),
                    expected_milestone_revision: ok.integration.milestone_revision,
                })
                .await
                .unwrap_err()
                .to_string()
                .contains("candidate_mismatch::")
        );
        let accepted = store
            .record_milestone_human_experience(&RecordHumanExperienceInput {
                repo_key: repo_key.into(),
                milestone_id: v1_1.milestone.id.clone(),
                status: "accepted".into(),
                note: Some("Manually verified exported rows and UI rendering locally.".into()),
                expected_integration_id: ok.integration.id.clone(),
                expected_build_id: ok.integration.build_id.clone(),
                expected_candidate_digest: ok.integration.candidate_digest.clone(),
                expected_milestone_revision: ok.integration.milestone_revision,
            })
            .await
            .unwrap();
        assert_eq!(accepted.summary.status, "accepted");
        assert_eq!(
            accepted.milestone.human_experience_build_id.as_deref(),
            Some(ok.integration.build_id.as_str())
        );

        // Live display & predecessor drift check:
        // 1. UI listing redacts raw manifest/patch bodies while preserving accepted status when clean.
        let ui_clean = list_live_milestones_for_ui(&store, repo_key).await.unwrap();
        let ui_v1_clean = ui_clean
            .iter()
            .find(|g| g.milestone.id == v1_1.milestone.id)
            .unwrap();
        assert_eq!(ui_v1_clean.summary.status, "accepted");
        assert!(
            ui_v1_clean
                .artifacts
                .iter()
                .all(|a| a.manifest_json == "{}" && a.patch_text.is_empty())
        );

        // 2. Tamper with the accepted integration worktree on disk -> UI listing immediately
        // invalidates V1.1 (no longer displayed as accepted) AND V1.2 authorization referencing
        // V1.1 as predecessor is strictly rejected!
        let integ_wt = ok.integration.worktree_path.as_deref().unwrap();
        fs::write(Path::new(integ_wt).join("docs.md"), "# TAMPERED\n").unwrap();
        let ui_drifted = list_live_milestones_for_ui(&store, repo_key).await.unwrap();
        let ui_v1_drifted = ui_drifted
            .iter()
            .find(|g| g.milestone.id == v1_1.milestone.id)
            .unwrap();
        assert_ne!(ui_v1_drifted.summary.status, "accepted");
        assert_eq!(
            ui_v1_drifted.latest_integration.as_ref().unwrap().status,
            "invalidated"
        );
        let auth_v1_2 = AuthorizeMilestoneRequest {
            repo_key: repo_key.into(),
            milestone_id: v1_2.milestone.id.clone(),
            expected_graph_revision: 1,
            authorized_turn_id: None,
            level: "L3".into(),
            policy_revision: 0,
            budget: 2,
            collaboration_json: Some(
                json!({
                    "developer": {"engine": "claude_code", "model": "sonnet"},
                    "reviewer": {"engine": "codex", "model": "gpt-5.4"}
                })
                .to_string(),
            ),
            base_commit: Some(base_commit),
            commit_policy: Some("no_commit".into()),
            cross_engine_recovery: false,
            online_dependencies: false,
            task_keys: None,
        };
        assert!(
            authorize_milestone_core(&store, &primary_root, repo_key, auth_v1_2)
                .await
                .is_err()
        );

        for name in ["e2e-a", "e2e-b", "e2e-c"] {
            handoff_git::remove_isolated_worktree(&primary_root, name);
        }
        for wt_opt in [
            unconfigured.integration.worktree_path,
            failed_test.integration.worktree_path,
            ok.integration.worktree_path,
        ] {
            if let Some(ref wt_path) = wt_opt
                && let Some(wt_name) = Path::new(wt_path).file_name().and_then(|n| n.to_str())
            {
                handoff_git::remove_isolated_worktree(&primary_root, wt_name);
            }
        }
        let _ = fs::remove_dir_all(&parent);
    }

    #[tokio::test]
    async fn authorize_normalizes_short_head_prefix_to_full_oid() {
        let (parent, primary_root, full_head) = init_demo_repo("short-head");
        assert_eq!(full_head.len(), 40);
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo_key = "demo-short";
        let draft = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: None,
                repo_key: repo_key.into(),
                repository_id: None,
                parent_topic: Uuid::new_v4().to_string(),
                version_label: "V1.1".into(),
                title: "Short HEAD normalization".into(),
                user_outcome: "Locks exact 40-char OID".into(),
                scope: "out.py".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "Exact OID locked".into(),
                base_commit: Some(full_head[..7].to_owned()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: Some(0),
                tasks: vec![MilestoneTaskInput {
                    task_key: "T1".into(),
                    title: "Task 1".into(),
                    goal: "Produce out.py".into(),
                    scope: "out.py".into(),
                    exclusions: String::new(),
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "out.py exists".into(),
                    }],
                    required: true,
                    order_index: 1,
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();

        let valid_team = json!({
            "developer": {"engine": "claude_code", "model": "sonnet"},
            "reviewer": {"engine": "codex", "model": "gpt-5.4"}
        })
        .to_string();
        let resp = authorize_milestone_core(
            &store,
            &primary_root,
            repo_key,
            AuthorizeMilestoneRequest {
                repo_key: repo_key.into(),
                milestone_id: draft.milestone.id,
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L2".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: Some(valid_team),
                base_commit: Some(full_head[..7].to_owned()),
                commit_policy: Some("no_commit".into()),
                cross_engine_recovery: false,
                online_dependencies: false,
                task_keys: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            resp.graph.milestone.base_commit.as_deref(),
            Some(full_head.as_str())
        );
        let _ = fs::remove_dir_all(&parent);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn rejects_untrusted_window_empty_task_keys_and_deleted_source_worktree() {
        assert!(verify_trusted_main_window_label("main").is_ok());
        for bad in ["", "popout", "preview", "main-2"] {
            assert!(
                verify_trusted_main_window_label(bad)
                    .unwrap_err()
                    .contains("untrusted_window::")
            );
        }

        let (parent, primary_root, full_head) = init_demo_repo("missing-src");
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo_key = "demo-missing-src";
        let draft = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: None,
                repo_key: repo_key.into(),
                repository_id: None,
                parent_topic: Uuid::new_v4().to_string(),
                version_label: "V1.1".into(),
                title: "Source presence check".into(),
                user_outcome: "Detects deleted no_commit source".into(),
                scope: "out.py".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "Live source verified".into(),
                base_commit: Some(full_head.clone()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: Some(0),
                tasks: vec![MilestoneTaskInput {
                    task_key: "T1".into(),
                    title: "Task 1".into(),
                    goal: "Produce out.py".into(),
                    scope: "out.py".into(),
                    exclusions: String::new(),
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "out.py exists".into(),
                    }],
                    required: true,
                    order_index: 1,
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();

        let valid_team = json!({
            "developer": {"engine": "claude_code", "model": "sonnet"},
            "reviewer": {"engine": "codex", "model": "gpt-5.4"}
        })
        .to_string();

        // Empty task_keys MUST be rejected!
        let empty_err = authorize_milestone_core(
            &store,
            &primary_root,
            repo_key,
            AuthorizeMilestoneRequest {
                repo_key: repo_key.into(),
                milestone_id: draft.milestone.id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: Some(valid_team.clone()),
                base_commit: Some(full_head.clone()),
                commit_policy: Some("no_commit".into()),
                cross_engine_recovery: false,
                online_dependencies: false,
                task_keys: Some(vec![]),
            },
        )
        .await
        .unwrap_err();
        assert!(empty_err.contains("empty_task_keys::"));

        // Empty/missing team and non-read-only reviewer MUST both be rejected!
        let missing_team_err = authorize_milestone_core(
            &store,
            &primary_root,
            repo_key,
            AuthorizeMilestoneRequest {
                repo_key: repo_key.into(),
                milestone_id: draft.milestone.id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: Some(full_head.clone()),
                commit_policy: Some("no_commit".into()),
                cross_engine_recovery: false,
                online_dependencies: false,
                task_keys: None,
            },
        )
        .await
        .unwrap_err();
        assert!(missing_team_err.contains("missing_collaboration::"));

        let bad_reviewer_team = json!({
            "developer": {"engine": "codex", "model": null},
            "reviewer": {"engine": "antigravity", "model": null}
        })
        .to_string();
        assert!(
            authorize_milestone_core(
                &store,
                &primary_root,
                repo_key,
                AuthorizeMilestoneRequest {
                    repo_key: repo_key.into(),
                    milestone_id: draft.milestone.id.clone(),
                    expected_graph_revision: 1,
                    authorized_turn_id: None,
                    level: "L3".into(),
                    policy_revision: 0,
                    budget: 2,
                    collaboration_json: Some(bad_reviewer_team),
                    base_commit: Some(full_head.clone()),
                    commit_policy: Some("no_commit".into()),
                    cross_engine_recovery: false,
                    online_dependencies: false,
                    task_keys: None,
                },
            )
            .await
            .is_err()
        );

        // Authorize T1 with valid paired team, capture no_commit artifact, then delete source
        // worktree on disk -> verify_milestone_live_state MUST detect disappearance and invalidate T1!
        authorize_milestone_core(
            &store,
            &primary_root,
            repo_key,
            AuthorizeMilestoneRequest {
                repo_key: repo_key.into(),
                milestone_id: draft.milestone.id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: Some(valid_team),
                base_commit: Some(full_head.clone()),
                commit_policy: Some("no_commit".into()),
                cross_engine_recovery: false,
                online_dependencies: false,
                task_keys: None,
            },
        )
        .await
        .unwrap();
        let wt = handoff_git::materialize_synthetic_baseline_worktree(
            &primary_root,
            &full_head,
            &[],
            "wt-src-del",
            "T1",
        )
        .unwrap();
        fs::write(Path::new(&wt.worktree_path).join("out.py"), "X = 1\n").unwrap();
        capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &draft.milestone.id,
            "T1",
            Path::new(&wt.worktree_path),
            Some(&full_head),
            Some(allowed(&["out.py"])),
        )
        .await
        .unwrap();
        handoff_git::remove_isolated_worktree(&primary_root, "wt-src-del");
        let live_err = verify_milestone_live_state(&store, repo_key, &draft.milestone.id)
            .await
            .unwrap_err();
        assert!(live_err.contains("source_worktree_missing::"));
        let after = store
            .get_milestone_graph(repo_key, &draft.milestone.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after.tasks[0].state, "invalidated");

        let _ = fs::remove_dir_all(&parent);
    }

    // Simulate a legacy row that was stamped with this run's metadata but
    // references an intact, successfully parsed report from another run.
    async fn check_legacy_report_replay(
        store: &LocalSnapshotStore,
        candidate: &MilestoneIntegrationRecord,
        evidence: &StoredVerificationEvidence,
    ) {
        use super::super::adapters;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old-report.json");
        let old = json!({
            "schema": "nodal.tests.v1", "complete": true, "runId": "earlier-run",
            "cases": [{"id": "check", "status": "passed"}]
        });
        fs::write(&path, old.to_string()).unwrap();
        let vault = adapters::default_vault_root();
        let artifact = adapters::ingest_controlled_artifact(
            store,
            &vault,
            &candidate.repo_key,
            None,
            None,
            Some(&candidate.milestone_id),
            "test_report",
            &path,
            &[dir.path().to_path_buf()],
        )
        .await
        .unwrap();
        let mut legacy = evidence.clone();
        legacy.id = format!("ev_{}", Uuid::new_v4());
        legacy.artifact_ids_json = json!([artifact.id]).to_string();
        legacy.report_digest = Some(artifact.sha256);
        store.append_verification_evidence(&legacy).await.unwrap();
        let error =
            verify_milestone_live_state(store, &candidate.repo_key, &candidate.milestone_id)
                .await
                .unwrap_err();
        assert!(
            error.contains("integration_evidence_lost") && error.contains("runId"),
            "{error}"
        );
    }

    // Use the same verified Git candidate for all runs. A prior success must never
    // supply evidence for the next integration, even when the wrapper exits zero.
    async fn check_integration_reports(
        store: &LocalSnapshotStore,
        primary_root: &Path,
        repo_key: &str,
        milestone_id: &str,
    ) {
        let cases = [
            (
                "valid",
                r#"print('{"schema":"nodal.tests.v1","complete":true,"cases":[{"id":"check","status":"passed"}]}')"#,
            ),
            (
                "wrong head",
                r#"print('{"schema":"nodal.tests.v1","complete":true,"headCommit":"0000000000000000000000000000000000000000","cases":[{"id":"check","status":"passed"}]}')"#,
            ),
            (
                "wrong run",
                r#"print('{"schema":"nodal.tests.v1","complete":true,"runId":"previous-run","cases":[{"id":"check","status":"passed"}]}')"#,
            ),
            (
                "zero unittest cases",
                "import unittest; unittest.TextTestRunner().run(unittest.TestSuite())",
            ),
            (
                "empty Playwright report",
                r#"import os, json; json.dump({"suites":[],"stats":{"expected":0},"errors":[{"message":"No tests found"}]},open(os.environ["NODAL_TEST_REPORT_FILE"],"w"))"#,
            ),
            ("unknown output", "print('No tests found')"),
            (
                "performance sample only",
                r#"print('{"schema":"nodal.perf.v1","complete":true,"metrics":[{"name":"latency","passed":true}]}')"#,
            ),
        ];
        let mut unexpected = Vec::new();
        for (name, script) in cases {
            store
                .set_pipeline_test_command(
                    repo_key,
                    Some(&PipelineTestCommand {
                        program: "python3".into(),
                        args: vec!["-B".into(), "-c".into(), script.into()],
                    }),
                )
                .await
                .unwrap();
            let outcome =
                execute_milestone_integration_core(store, primary_root, repo_key, milestone_id)
                    .await
                    .unwrap();
            let candidate = verify_milestone_live_state(store, repo_key, milestone_id)
                .await
                .unwrap()
                .latest_integration
                .unwrap();
            assert_eq!(candidate.id, outcome.integration.id, "{name}");
            assert_eq!(candidate.test_exit_code, Some(0), "{name}");
            let evidence = store
                .list_verification_evidence_for_task(repo_key, milestone_id)
                .await
                .unwrap();
            let passed = evidence
                .iter()
                .find(|ev| ev.run_id.as_ref() == Some(&candidate.id) && ev.status == "passed");
            if name == "valid" {
                assert_eq!(candidate.status, "reviewing");
                assert_eq!(candidate.test_status, "passed");
                let ev = passed.unwrap();
                assert_eq!(ev.adapter.as_deref(), Some("nodal.tests.v1"));
                assert_eq!(ev.case_ids_json, r#"["check"]"#);
                assert!(ev.report_digest.is_some());
                check_legacy_report_replay(store, &candidate, ev).await;
            } else if candidate.status != "failed"
                || candidate.test_status != "failed"
                || candidate.failure_reason.is_none()
                || passed.is_some()
            {
                unexpected.push(name);
            }
            let path = Path::new(candidate.worktree_path.as_deref().unwrap());
            let worktree = path.file_name().unwrap().to_str().unwrap();
            handoff_git::remove_isolated_worktree(primary_root, worktree);
        }
        assert!(
            unexpected.is_empty(),
            "Invalid reports accepted: {unexpected:?}"
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn verified_handoff_rejects_post_review_drift_and_mixed_evidence_edge_does_not_copy_files()
     {
        let (parent, primary_root, full_head) = init_demo_repo("mixed-handoff");
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo_key = "demo-mixed-handoff";
        let draft = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: None,
                repo_key: repo_key.into(),
                repository_id: None,
                parent_topic: Uuid::new_v4().to_string(),
                version_label: "V1.1".into(),
                title: "Mixed edges + verified handoff binding".into(),
                user_outcome:
                    "Separates evidence_ready from artifact_ready and prevents TOCTOU swaps".into(),
                scope: "export_a.py, evidence_e.md, ui_b.py".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "All checks pass".into(),
                base_commit: Some(full_head.clone()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: Some(0),
                tasks: vec![
                    MilestoneTaskInput {
                        task_key: "A".into(),
                        title: "Code module".into(),
                        goal: "Add export_a.py".into(),
                        scope: "export_a.py".into(),
                        exclusions: String::new(),
                        acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                            id: "AC-01".into(),
                            text: "export_a.py exists".into(),
                        }],
                        required: true,
                        order_index: 1,
                    },
                    MilestoneTaskInput {
                        task_key: "E".into(),
                        title: "Evidence note".into(),
                        goal: "Add evidence_e.md".into(),
                        scope: "evidence_e.md".into(),
                        exclusions: String::new(),
                        acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                            id: "AC-02".into(),
                            text: "evidence_e.md exists".into(),
                        }],
                        required: true,
                        order_index: 2,
                    },
                    MilestoneTaskInput {
                        task_key: "B".into(),
                        title: "Consumer".into(),
                        goal: "Add ui_b.py using export_a.py after E verified".into(),
                        scope: "ui_b.py".into(),
                        exclusions: String::new(),
                        acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                            id: "AC-03".into(),
                            text: "ui_b.py exists".into(),
                        }],
                        required: true,
                        order_index: 3,
                    },
                ],
                dependencies: vec![
                    MilestoneDependencyInput {
                        from_task_key: "A".into(),
                        to_task_key: "B".into(),
                        kind: "artifact_ready".into(),
                        required_condition: "A code inherited".into(),
                        repo_key: Some(repo_key.into()),
                    },
                    MilestoneDependencyInput {
                        from_task_key: "E".into(),
                        to_task_key: "B".into(),
                        kind: "evidence_ready".into(),
                        required_condition: "E evidence verified".into(),
                        repo_key: Some(repo_key.into()),
                    },
                ],
            })
            .await
            .unwrap();

        let valid_team = json!({
            "developer": {"engine": "claude_code", "model": "sonnet"},
            "reviewer": {"engine": "codex", "model": "gpt-5.4"}
        })
        .to_string();
        let auth = authorize_milestone_core(
            &store,
            &primary_root,
            repo_key,
            AuthorizeMilestoneRequest {
                repo_key: repo_key.into(),
                milestone_id: draft.milestone.id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: Some(valid_team),
                base_commit: Some(full_head.clone()),
                commit_policy: Some("no_commit".into()),
                cross_engine_recovery: false,
                online_dependencies: false,
                task_keys: None,
            },
        )
        .await
        .unwrap();
        let task_b_id = auth
            .authorized_tasks
            .iter()
            .find(|t| t.task_key == "B")
            .unwrap()
            .task_id
            .clone();

        // Capture A and E cleanly.
        let wt_a = handoff_git::materialize_synthetic_baseline_worktree(
            &primary_root,
            &full_head,
            &[],
            "wt-mix-a",
            "A",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_a.worktree_path).join("export_a.py"),
            "VAL = 42\n",
        )
        .unwrap();
        capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &draft.milestone.id,
            "A",
            Path::new(&wt_a.worktree_path),
            Some(&full_head),
            Some(allowed(&["export_a.py"])),
        )
        .await
        .unwrap();

        let wt_e = handoff_git::materialize_synthetic_baseline_worktree(
            &primary_root,
            &full_head,
            &[],
            "wt-mix-e",
            "E",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_e.worktree_path).join("evidence_e.md"),
            "# Evidence\n",
        )
        .unwrap();
        capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &draft.milestone.id,
            "E",
            Path::new(&wt_e.worktree_path),
            Some(&full_head),
            Some(allowed(&["evidence_e.md"])),
        )
        .await
        .unwrap();

        // 1. Live upstream check for B MUST still catch drift in evidence_ready E!
        fs::write(
            Path::new(&wt_e.worktree_path).join("evidence_e.md"),
            "# DRIFTED\n",
        )
        .unwrap();
        assert!(
            verify_upstream_artifacts_live(&store, repo_key, &draft.milestone.id, "B")
                .await
                .unwrap_err()
                .contains("source_worktree_drifted::")
        );
        // Restore E and re-capture.
        fs::write(
            Path::new(&wt_e.worktree_path).join("evidence_e.md"),
            "# Evidence\n",
        )
        .unwrap();
        capture_and_record_milestone_artifact_core(
            &store,
            repo_key,
            &draft.milestone.id,
            "E",
            Path::new(&wt_e.worktree_path),
            Some(&full_head),
            Some(allowed(&["evidence_e.md"])),
        )
        .await
        .unwrap();

        // 2. verify_upstream_artifacts_live returns ONLY artifact_ready A (NOT evidence_ready E)!
        let inherited = verify_upstream_artifacts_live(&store, repo_key, &draft.milestone.id, "B")
            .await
            .unwrap();
        assert_eq!(inherited.len(), 1);
        assert_eq!(inherited[0].task_key, "A");

        let man_a: HandoffManifest = serde_json::from_str(&inherited[0].manifest_json).unwrap();
        let wt_b = handoff_git::materialize_synthetic_baseline_worktree(
            &primary_root,
            &full_head,
            &man_a.entries,
            "wt-mix-b",
            "B",
        )
        .unwrap();
        assert!(Path::new(&wt_b.worktree_path).join("export_a.py").exists());
        assert!(
            !Path::new(&wt_b.worktree_path)
                .join("evidence_e.md")
                .exists(),
            "evidence_ready edge must NOT copy files into B's worktree"
        );
        store
            .set_milestone_task_synthetic_base(
                repo_key,
                &draft.milestone.id,
                "B",
                &wt_b.synthetic_commit_oid,
            )
            .await
            .unwrap();
        store
            .bind_milestone_task_execution(
                repo_key,
                &draft.milestone.id,
                "B",
                &task_b_id,
                1,
                None,
                Some("plan-b"),
                Some(1),
                None,
            )
            .await
            .unwrap();

        fs::write(
            Path::new(&wt_b.worktree_path).join("ui_b.py"),
            "import export_a\nOUT = export_a.VAL\n",
        )
        .unwrap();
        let reviewed_fp = compute_workspace_fingerprint(&wt_b.worktree_path)
            .await
            .fingerprint;

        // 3. Post-review TOCTOU mutation before capture MUST be rejected by capture_verified_milestone_artifact_core!
        fs::write(
            Path::new(&wt_b.worktree_path).join("ui_b.py"),
            "import export_a\nOUT = 999999\n",
        )
        .unwrap();
        let binding = VerifiedHandoffBinding {
            verified_fingerprint: reviewed_fp,
            task_id: task_b_id,
            task_revision: 1,
            plan_id: "plan-b".into(),
            plan_version: 1,
            worktree_path: PathBuf::from(&wt_b.worktree_path),
        };
        assert!(
            capture_verified_milestone_artifact_core(
                &store,
                repo_key,
                &draft.milestone.id,
                "B",
                &binding,
                None,
                Some(allowed(&["ui_b.py"])),
            )
            .await
            .unwrap_err()
            .contains("source_worktree_drifted::")
        );

        // Restore reviewed file, verify stale plan_version is rejected, then matching binding succeeds!
        fs::write(
            Path::new(&wt_b.worktree_path).join("ui_b.py"),
            "import export_a\nOUT = export_a.VAL\n",
        )
        .unwrap();
        let mut stale_plan_binding = binding.clone();
        stale_plan_binding.plan_version = 99;
        assert!(
            capture_verified_milestone_artifact_core(
                &store,
                repo_key,
                &draft.milestone.id,
                "B",
                &stale_plan_binding,
                None,
                Some(allowed(&["ui_b.py"])),
            )
            .await
            .unwrap_err()
            .contains("stale_plan_binding::")
        );
        let art_b = capture_verified_milestone_artifact_core(
            &store,
            repo_key,
            &draft.milestone.id,
            "B",
            &binding,
            None,
            Some(allowed(&["ui_b.py"])),
        )
        .await
        .unwrap();
        let dedup_b: Vec<String> = serde_json::from_str(&art_b.dedup_sources_json).unwrap();
        assert_eq!(dedup_b, vec!["A".to_owned()]);

        Box::pin(check_integration_reports(
            &store,
            &primary_root,
            repo_key,
            &draft.milestone.id,
        ))
        .await;

        // 4. Integration still merges ALL required tasks (A, E, B) cleanly!
        store
            .set_pipeline_test_command(
                repo_key,
                Some(&PipelineTestCommand {
                    program: "python3".into(),
                    args: vec!["-B".into(), "-m".into(), "unittest".into(), "-v".into()],
                }),
            )
            .await
            .unwrap();
        let integ = execute_milestone_integration_core(
            &store,
            &primary_root,
            repo_key,
            &draft.milestone.id,
        )
        .await
        .unwrap();
        assert_eq!(integ.integration.test_status, "passed");
        let integ_dir = Path::new(integ.integration.worktree_path.as_deref().unwrap());
        assert!(integ_dir.join("export_a.py").exists());
        assert!(integ_dir.join("evidence_e.md").exists());
        assert!(integ_dir.join("ui_b.py").exists());

        for name in ["wt-mix-a", "wt-mix-e", "wt-mix-b"] {
            handoff_git::remove_isolated_worktree(&primary_root, name);
        }
        if let Some(ref wt_path) = integ.integration.worktree_path
            && let Some(wt_name) = Path::new(wt_path).file_name().and_then(|n| n.to_str())
        {
            handoff_git::remove_isolated_worktree(&primary_root, wt_name);
        }
        let _ = fs::remove_dir_all(&parent);
    }
}
