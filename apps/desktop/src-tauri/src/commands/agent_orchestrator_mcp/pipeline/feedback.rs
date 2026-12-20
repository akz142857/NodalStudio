//! P3-05: Build-bound and AC-bound user experience feedback, history preservation
//! across builds, routing preserved behaviors to P1 `local_project_memory` decisions,
//! and creating linked defect todos without unauthorized execution.

use std::path::Path;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use snapshot_store::{
    LocalSnapshotStore, UpsertWorkspaceRecord,
    delivery_evidence::{StoredProductFeedback, StoredVerificationEvidence},
    project_memory::NewProjectDecision,
};
use tauri::{AppHandle, State};
use uuid::Uuid;

use super::{
    AppState, checkout_identity, emit_change, milestones::verify_trusted_main_window_label,
    project_scope, safe_store_error, verify_project,
};
use crate::commands::{
    agent_orchestrator_mcp::{OrchestratorPlan, compute_workspace_fingerprint},
    project_context::invalidate_project_context_cache,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProductFeedbackAspectInput {
    #[serde(default)]
    pub criterion_id: Option<String>,
    #[serde(default)]
    pub criterion_digest: Option<String>,
    pub aspect: String,
    pub verdict: String, // "accepted" | "needs_adjustment" | "not_tested"
    pub note: String,
    #[serde(default)]
    pub preserve_behavior: bool,
    #[serde(default)]
    pub create_defect_todo: bool,
    #[serde(default)]
    pub scope_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecordProductFeedbackRequest {
    pub project_path: String,
    pub repo_key: String,
    pub task_id: String,
    #[serde(default)]
    pub task_revision: Option<i64>,
    #[serde(default)]
    pub plan_id: Option<String>,
    #[serde(default)]
    pub plan_version: Option<i64>,
    #[serde(default)]
    pub milestone_id: Option<String>,
    pub build_id: String,
    pub build_digest: String,
    #[serde(default)]
    pub head_commit: Option<String>,
    pub items: Vec<ProductFeedbackAspectInput>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct FeedbackBindingExpectations<'a> {
    pub expected_task_revision: Option<i64>,
    pub expected_plan_id: Option<&'a str>,
    pub expected_plan_version: Option<i64>,
    pub require_explicit_plan_binding: bool,
}

#[derive(Debug, Clone)]
struct VerifiedBuildBinding {
    task_revision: i64,
    plan_id: Option<String>,
    plan_version: Option<i64>,
    verified_head: Option<String>,
    worktree_path: Option<String>,
    milestone_criteria_ids: Option<Vec<String>>,
}

pub(crate) fn canonical_task_build_id(
    plan_id: &str,
    plan_version: i64,
    build_digest: &str,
) -> String {
    let short = &build_digest[..12.min(build_digest.len())];
    format!("{plan_id}@v{plan_version}:{short}")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecordedFeedbackOutcome {
    pub feedback: StoredProductFeedback,
    pub linked_decision_id: Option<String>,
    pub linked_defect_task_id: Option<String>,
    pub evidence_id: Option<String>,
}

fn valid_feedback_verdict(verdict: &str) -> bool {
    matches!(verdict, "accepted" | "needs_adjustment" | "not_tested")
}

/// Verifies that `(build_id, build_digest, head_commit)` strictly corresponds to either:
/// - the specified milestone's active integration candidate (NEVER falling back to standalone task
///   when `milestone_id` is provided, and verifying `task_id` genuinely belongs to that milestone), OR
/// - the task's current approved pipeline submission (verifying exact plan approval, task revision,
///   plan ID/version, build ID, and live worktree fingerprint + HEAD commit).
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn verify_build_binding(
    store: &LocalSnapshotStore,
    repo_key: &str,
    task_id: &str,
    milestone_id: Option<&str>,
    build_id: &str,
    build_digest: &str,
    claimed_head_commit: Option<&str>,
    expectations: &FeedbackBindingExpectations<'_>,
) -> Result<VerifiedBuildBinding, String> {
    if build_id.trim().is_empty() || build_digest.trim().is_empty() {
        return Err("missing_build_binding::Experience feedback requires a concrete buildId and buildDigest.".into());
    }

    if let Some(ms_id) = milestone_id {
        let graph = store
            .get_milestone_graph(repo_key, ms_id)
            .await
            .map_err(safe_store_error)?
            .ok_or_else(|| {
                format!("milestone_not_found::Milestone '{ms_id}' does not exist in this project.")
            })?;
        if graph.milestone.cancelled || graph.milestone.frozen {
            return Err("milestone_immutable::Cancelled or frozen milestones cannot accept experience feedback.".into());
        }
        if graph.milestone.authorized_revision.is_none() {
            return Err("milestone_not_authorized::Milestone has not been authorized.".into());
        }
        let task_belongs = task_id == ms_id
            || graph
                .tasks
                .iter()
                .any(|t| t.task_id.as_deref() == Some(task_id));
        if !task_belongs {
            return Err(format!(
                "milestone_task_mismatch::Task '{task_id}' does not belong to milestone '{ms_id}'."
            ));
        }
        let integration = graph.latest_integration.as_ref().ok_or_else(|| {
            format!("milestone_candidate_missing::Milestone '{ms_id}' has no active integration candidate.")
        })?;
        if !matches!(integration.status.as_str(), "passed" | "reviewing") {
            return Err(format!(
                "milestone_candidate_invalid::Milestone candidate status is '{}'; cannot bind experience feedback.",
                integration.status
            ));
        }
        if integration.build_id != build_id
            || (integration.candidate_digest != build_digest
                && integration.worktree_identity.as_deref() != Some(build_digest))
        {
            return Err(format!(
                "milestone_candidate_mismatch::Build ('{build_id}', '{build_digest}') does not match active milestone candidate ('{}', '{}').",
                integration.build_id, integration.candidate_digest
            ));
        }
        if let Some(ref wt_path) = integration.worktree_path {
            let live_fp = compute_workspace_fingerprint(wt_path).await;
            if live_fp.issue.is_some()
                || live_fp.fingerprint == "unavailable"
                || integration.worktree_identity.as_deref() != Some(live_fp.fingerprint.as_str())
            {
                return Err("milestone_candidate_drifted::Integration candidate worktree changed on disk; re-run integration.".into());
            }
        }
        let verified_head = integration
            .synthetic_commit_oid
            .clone()
            .or_else(|| Some(integration.base_commit.clone()));
        if let Some(claimed) = claimed_head_commit
            && !claimed.trim().is_empty()
            && verified_head.as_deref() != Some(claimed.trim())
            && !verified_head
                .as_deref()
                .is_some_and(|h| h.starts_with(claimed.trim()))
        {
            return Err(format!(
                "head_commit_mismatch::Claimed headCommit '{claimed}' does not match milestone candidate head '{verified_head:?}'."
            ));
        }
        let mut ms_cids = Vec::new();
        for t in &graph.tasks {
            if let Ok(arr) =
                serde_json::from_str::<Vec<serde_json::Value>>(&t.acceptance_criteria_json)
            {
                for item in arr {
                    if let Some(id) = item["id"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        ms_cids.push(id.to_ascii_uppercase());
                    }
                }
            }
        }
        return Ok(VerifiedBuildBinding {
            task_revision: integration.milestone_revision,
            plan_id: None,
            plan_version: None,
            verified_head,
            worktree_path: integration.worktree_path.clone(),
            milestone_criteria_ids: Some(ms_cids),
        });
    }

    let Some(submission) = store
        .latest_pipeline_plan_for_task(repo_key, task_id)
        .await
        .map_err(safe_store_error)?
    else {
        return Err("build_not_found::Could not verify build binding against an active task checkout or milestone candidate build.".into());
    };
    let Some(plan_row) = store
        .get_orchestrator_plan(&submission.plan_id)
        .await
        .map_err(safe_store_error)?
    else {
        return Err("plan_not_found::Approved plan for this task could not be found.".into());
    };
    let plan: OrchestratorPlan = serde_json::from_str(&plan_row.payload_json)
        .map_err(|_| "invalid_plan::Approved plan payload could not be decoded.".to_owned())?;
    if !plan.approved
        || plan.approved_version != Some(plan.version)
        || i64::try_from(plan.version).ok() != Some(submission.plan_version)
    {
        return Err("plan_not_approved::Cannot record build-bound experience feedback for an unapproved or superseded plan.".into());
    }
    let (_, _, task_cancelled) = store
        .pipeline_usage(&submission)
        .await
        .map_err(safe_store_error)?;
    if task_cancelled {
        return Err(
            "task_cancelled::Cannot record experience feedback for a cancelled task.".into(),
        );
    }

    let config_task_rev = serde_json::from_str::<serde_json::Value>(&submission.execution_json)
        .ok()
        .and_then(|v| v["taskRevision"].as_i64())
        .unwrap_or(1);
    let live_task_rev = store
        .agent_task_payload(repo_key, task_id, true)
        .await
        .map_err(safe_store_error)?
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v["revision"].as_i64())
        .ok_or_else(|| format!("task_not_found::Task '{task_id}' was not found."))?;
    if live_task_rev != config_task_rev {
        return Err(format!(
            "stale_task_revision::Task revision changed ({live_task_rev}) after plan approval ({config_task_rev}); re-approve and re-verify before recording feedback."
        ));
    }

    if expectations.require_explicit_plan_binding
        && (expectations.expected_plan_id.is_none()
            || expectations.expected_plan_version.is_none()
            || expectations.expected_task_revision.is_none())
    {
        return Err("missing_plan_binding::Task experience feedback requires explicit planId, planVersion, and taskRevision.".into());
    }
    if let Some(exp_pid) = expectations.expected_plan_id
        && exp_pid != submission.plan_id
    {
        return Err(format!(
            "stale_plan_binding::Feedback targets plan '{exp_pid}', but active approved plan is '{}'.",
            submission.plan_id
        ));
    }
    if let Some(exp_pver) = expectations.expected_plan_version
        && exp_pver != submission.plan_version
    {
        return Err(format!(
            "stale_plan_binding::Feedback targets plan version {exp_pver}, but active approved plan version is {}.",
            submission.plan_version
        ));
    }
    if let Some(exp_rev) = expectations.expected_task_revision
        && exp_rev != live_task_rev
    {
        return Err(format!(
            "stale_task_revision::Feedback targets task revision {exp_rev}, but active task revision is {live_task_rev}."
        ));
    }

    let fp = compute_workspace_fingerprint(&submission.worktree_path).await;
    if fp.issue.is_some() || fp.fingerprint == "unavailable" || fp.fingerprint != build_digest {
        return Err(format!(
            "stale_build_binding::Build digest '{build_digest}' does not match current checkout fingerprint '{}'.",
            fp.fingerprint
        ));
    }
    if let Some(claimed) = claimed_head_commit
        && !claimed.trim().is_empty()
        && fp.head_commit.as_deref() != Some(claimed.trim())
        && !fp
            .head_commit
            .as_deref()
            .is_some_and(|h| h.starts_with(claimed.trim()))
    {
        return Err(format!(
            "head_commit_mismatch::Claimed headCommit '{claimed}' does not match checkout HEAD '{:?}'.",
            fp.head_commit
        ));
    }
    if expectations.require_explicit_plan_binding {
        let canonical_id =
            canonical_task_build_id(&submission.plan_id, submission.plan_version, build_digest);
        if build_id != canonical_id && build_id != build_digest {
            return Err(format!(
                "invalid_build_id::Build ID '{build_id}' does not match expected task build '{canonical_id}'."
            ));
        }
    }

    Ok(VerifiedBuildBinding {
        task_revision: live_task_rev,
        plan_id: Some(submission.plan_id),
        plan_version: Some(submission.plan_version),
        verified_head: fp.head_commit,
        worktree_path: Some(submission.worktree_path),
        milestone_criteria_ids: None,
    })
}

/// Core implementation for recording concrete build-bound, multi-aspect experience feedback,
/// issuing native `human_experience` evidence, persisting preserved constraints into P1
/// `local_project_memory`, and creating draft defect todos (zero unauthorized execution).
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_product_feedback_core(
    store: &LocalSnapshotStore,
    project_root: &Path,
    repo_key: &str,
    task_id: &str,
    milestone_id: Option<&str>,
    build_id: &str,
    build_digest: &str,
    head_commit: Option<&str>,
    items: &[ProductFeedbackAspectInput],
) -> Result<Vec<RecordedFeedbackOutcome>, String> {
    record_product_feedback_with_expectations(
        store,
        project_root,
        repo_key,
        task_id,
        milestone_id,
        build_id,
        build_digest,
        head_commit,
        items,
        &FeedbackBindingExpectations::default(),
    )
    .await
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) async fn record_product_feedback_with_expectations(
    store: &LocalSnapshotStore,
    project_root: &Path,
    repo_key: &str,
    task_id: &str,
    milestone_id: Option<&str>,
    build_id: &str,
    build_digest: &str,
    head_commit: Option<&str>,
    items: &[ProductFeedbackAspectInput],
    expectations: &FeedbackBindingExpectations<'_>,
) -> Result<Vec<RecordedFeedbackOutcome>, String> {
    if items.is_empty() {
        return Err("empty_feedback::Provide at least one experience feedback item.".into());
    }
    for item in items {
        if !valid_feedback_verdict(item.verdict.trim()) {
            return Err(format!(
                "invalid_feedback_verdict::Unsupported verdict '{}'; expected accepted, needs_adjustment, or not_tested.",
                item.verdict
            ));
        }
        if item.aspect.trim().is_empty() || item.note.trim().is_empty() {
            return Err(
                "invalid_feedback_item::Each feedback item requires aspect and note.".into(),
            );
        }
    }

    let binding = verify_build_binding(
        store,
        repo_key,
        task_id,
        milestone_id,
        build_id.trim(),
        build_digest.trim(),
        head_commit,
        expectations,
    )
    .await?;
    let task_revision = binding.task_revision;
    let plan_id = binding.plan_id;
    let plan_version = binding.plan_version;
    // Never trust client head_commit directly; always store server-verified HEAD.
    let effective_head = binding.verified_head;

    let frozen_rules = if let (Some(pid), Some(pver)) = (&plan_id, plan_version) {
        store
            .list_acceptance_criteria_for_plan(repo_key, pid, pver)
            .await
            .unwrap_or_default()
    } else {
        store
            .list_acceptance_criteria_for_task(repo_key, task_id, None)
            .await
            .unwrap_or_default()
    };

    // Validate every referenced criterion_id & optional criterion_digest BEFORE writing anything.
    let mut resolved_criteria: Vec<(Option<String>, Option<String>)> =
        Vec::with_capacity(items.len());
    for item in items {
        let criterion_id = item
            .criterion_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_uppercase);
        let criterion_digest = if let Some(ref cid) = criterion_id {
            if let Some(rule) = frozen_rules
                .iter()
                .find(|r| r.criterion_id.eq_ignore_ascii_case(cid))
            {
                if let Some(ref exp_dig) = item.criterion_digest
                    && !exp_dig.trim().is_empty()
                    && exp_dig.trim() != rule.definition_digest
                {
                    return Err(format!(
                        "criterion_digest_mismatch::Criterion '{cid}' definition changed since feedback form was opened."
                    ));
                }
                Some(rule.definition_digest.clone())
            } else if binding
                .milestone_criteria_ids
                .as_ref()
                .is_some_and(|ids| ids.iter().any(|id| id.eq_ignore_ascii_case(cid)))
            {
                item.criterion_digest.clone()
            } else {
                return Err(format!(
                    "unknown_criterion_id::Criterion '{cid}' does not exist in the current approved frozen rules."
                ));
            }
        } else {
            None
        };
        resolved_criteria.push((criterion_id, criterion_digest));
    }

    // TOCTOU race guard: re-verify live checkout fingerprint immediately before persisting.
    if let Some(ref wt_path) = binding.worktree_path {
        let recheck_fp = compute_workspace_fingerprint(wt_path).await;
        if milestone_id.is_none()
            && (recheck_fp.issue.is_some()
                || recheck_fp.fingerprint == "unavailable"
                || recheck_fp.fingerprint != build_digest.trim())
        {
            return Err("build_changed_during_feedback::Worktree changed while submitting experience feedback; refresh and retry.".into());
        }
    }

    let scope = project_scope(project_root).ok();
    let prev_max_ms = store
        .list_product_feedback_for_task(repo_key, task_id, None)
        .await
        .unwrap_or_default()
        .iter()
        .map(|f| f.created_at_ms)
        .max()
        .unwrap_or(0);
    let now_ms = Utc::now().timestamp_millis().max(prev_max_ms + 1);
    let mut outcomes = Vec::with_capacity(items.len());

    for (item, (criterion_id, criterion_digest)) in items.iter().zip(resolved_criteria) {
        let fb_id = format!("fb_{}", Uuid::new_v4().simple());

        let ev_id = format!("ev_{}", Uuid::new_v4().simple());
        let ev_status = match item.verdict.trim() {
            "accepted" => "passed",
            "needs_adjustment" => "failed",
            _ => "not_run",
        };
        let evidence_row = StoredVerificationEvidence {
            id: ev_id.clone(),
            repo_key: repo_key.to_owned(),
            task_id: task_id.to_owned(),
            task_revision,
            plan_id: plan_id.clone(),
            plan_version,
            step_id: Some("human-experience".to_owned()),
            run_id: Some(fb_id.clone()),
            criterion_id: criterion_id.clone(),
            criterion_digest: criterion_digest.clone(),
            evidence_type: "human_experience".to_owned(),
            source_kind: "human_feedback".to_owned(),
            adapter: None,
            status: ev_status.to_owned(),
            origin_role: "user".to_owned(),
            build_id: Some(build_digest.trim().to_owned()),
            head_commit: effective_head.clone(),
            fingerprint: Some(build_digest.trim().to_owned()),
            report_digest: None,
            case_ids_json: serde_json::to_string(&[item.aspect.trim()])
                .unwrap_or_else(|_| "[]".to_owned()),
            artifact_ids_json: "[]".to_owned(),
            summary: format!(
                "[{}] {}: {}",
                item.aspect.trim(),
                item.verdict.trim(),
                item.note.trim()
            )
            .chars()
            .take(240)
            .collect(),
            detail_json: json!({
                "feedbackId": fb_id,
                "buildId": build_id.trim(),
                "buildDigest": build_digest.trim(),
                "preserveBehavior": item.preserve_behavior,
            })
            .to_string(),
            created_at_ms: now_ms,
        };
        store
            .append_verification_evidence(&evidence_row)
            .await
            .map_err(safe_store_error)?;

        let mut feedback = StoredProductFeedback {
            id: fb_id.clone(),
            repo_key: repo_key.to_owned(),
            task_id: task_id.to_owned(),
            task_revision,
            plan_id: plan_id.clone(),
            plan_version,
            milestone_id: milestone_id.map(str::to_owned),
            build_id: build_id.trim().to_owned(),
            build_digest: build_digest.trim().to_owned(),
            head_commit: effective_head.clone(),
            criterion_id: criterion_id.clone(),
            criterion_digest,
            aspect: item.aspect.trim().to_owned(),
            verdict: item.verdict.trim().to_owned(),
            note: item.note.trim().to_owned(),
            preserve_behavior: item.preserve_behavior,
            linked_decision_id: None,
            linked_defect_task_id: None,
            evidence_id: Some(ev_id.clone()),
            created_at_ms: now_ms,
        };
        store
            .append_product_feedback(&feedback)
            .await
            .map_err(safe_store_error)?;

        // Route preserved behaviors into P1 local_project_memory as traceable constraints.
        let mut linked_decision_id = None;
        if item.preserve_behavior && item.verdict.trim() == "accepted" {
            let repository_id = scope
                .as_ref()
                .map_or_else(|| repo_key.to_owned(), |s| s.repository_id.clone());
            let dec_id = format!("dec_fb_{}", Uuid::new_v4().simple());
            let clean_text: String =
                format!("Preserve {}: {}", item.aspect.trim(), item.note.trim())
                    .chars()
                    .take(260)
                    .collect();
            let scope_path = item
                .scope_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.contains(".."))
                .unwrap_or("")
                .to_owned();
            let decision = store
                .insert_project_decision(&NewProjectDecision {
                    id: dec_id.clone(),
                    repository_id: repository_id.clone(),
                    kind: "constraint".to_owned(),
                    text: clean_text,
                    scope_path,
                    tags: format!("experience,preserve,{}", item.aspect.trim()),
                    source_session_id: String::new(),
                    source_kind: "verification".to_owned(),
                    source_ref: fb_id.clone(),
                    source_digest: Some(build_digest.trim().to_owned()),
                    source_locator: Some(format!(
                        "build:{}#{}",
                        build_id.trim(),
                        item.aspect.trim()
                    )),
                    origin_kind: "user_decision".to_owned(),
                    supersedes_id: None,
                    expected_revision: None,
                    confirmed_at: now_ms,
                })
                .await
                .map_err(safe_store_error)?;
            invalidate_project_context_cache(&repository_id);
            linked_decision_id = Some(decision.id);
        }

        // Create a draft linked defect todo when requested (stage = "plan", ZERO auto-execution).
        let mut linked_defect_task_id = None;
        if item.verdict.trim() == "needs_adjustment" && item.create_defect_todo {
            let defect_id = format!("defect-{}", Uuid::new_v4().simple());
            let payload = json!({
                "title": format!("Adjust {}: {}", item.aspect.trim(), task_id),
                "goal": item.note.trim(),
                "stage": "plan",
                "revision": 1,
                "origin": "product_feedback",
                "sourceTaskId": task_id,
                "sourceBuildId": build_id.trim(),
                "sourceBuildDigest": build_digest.trim(),
                "sourceCriterionId": criterion_id,
                "sourceFeedbackId": fb_id,
                "acceptanceCriteria": format!(
                    "[AC-01] {} — human_experience",
                    item.note.trim()
                ),
            });
            store
                .upsert_workspace_record(&UpsertWorkspaceRecord {
                    id: None,
                    workspace_id: Some("personal".to_owned()),
                    entity_type: "agent_task".to_owned(),
                    scope_key: repo_key.to_owned(),
                    record_key: defect_id.clone(),
                    visibility: Some("personal".to_owned()),
                    status: Some("open".to_owned()),
                    owner_id: None,
                    payload_json: payload.to_string(),
                    external_ref_json: None,
                })
                .await
                .map_err(safe_store_error)?;
            linked_defect_task_id = Some(defect_id);
        }

        if linked_decision_id.is_some() || linked_defect_task_id.is_some() {
            store
                .update_product_feedback_links(
                    repo_key,
                    &fb_id,
                    linked_decision_id.as_deref(),
                    linked_defect_task_id.as_deref(),
                    Some(&ev_id),
                )
                .await
                .map_err(safe_store_error)?;
            feedback.linked_decision_id.clone_from(&linked_decision_id);
            feedback
                .linked_defect_task_id
                .clone_from(&linked_defect_task_id);
        }

        outcomes.push(RecordedFeedbackOutcome {
            feedback,
            linked_decision_id,
            linked_defect_task_id,
            evidence_id: Some(ev_id),
        });
    }

    Ok(outcomes)
}

#[tauri::command]
pub(crate) async fn record_agent_product_feedback(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    input: RecordProductFeedbackRequest,
) -> Result<Vec<RecordedFeedbackOutcome>, String> {
    verify_trusted_main_window_label(window.label())?;
    let root = verify_project(&app, &input.project_path, &input.repo_key)?;
    if input.milestone_id.is_none()
        && let Some(submission) = app_state
            .store
            .latest_pipeline_plan_for_task(&input.repo_key, &input.task_id)
            .await
            .map_err(safe_store_error)?
    {
        let identity = checkout_identity(
            &app,
            &input.project_path,
            &input.repo_key,
            Path::new(&submission.worktree_path),
        )
        .await?;
        if identity != submission.worktree_identity {
            return Err("worktree_changed::The task worktree has been replaced.".into());
        }
    }
    let expectations = FeedbackBindingExpectations {
        expected_task_revision: input.task_revision,
        expected_plan_id: input.plan_id.as_deref(),
        expected_plan_version: input.plan_version,
        require_explicit_plan_binding: input.milestone_id.is_none(),
    };
    let outcomes = record_product_feedback_with_expectations(
        &app_state.store,
        &root,
        &input.repo_key,
        &input.task_id,
        input.milestone_id.as_deref(),
        &input.build_id,
        &input.build_digest,
        input.head_commit.as_deref(),
        &input.items,
        &expectations,
    )
    .await?;
    let _ = super::reports::generate_delivery_report_idempotent_core(
        &app_state.store,
        &super::adapters::default_vault_root(),
        &root,
        &input.repo_key,
        "delivery_report",
        &input.task_id,
        None,
        input.milestone_id.as_deref(),
    )
    .await;
    emit_change(&app, &input.repo_key);
    Ok(outcomes)
}

#[tauri::command]
pub(crate) async fn list_agent_product_feedback(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    task_id: String,
    milestone_id: Option<String>,
) -> Result<Vec<StoredProductFeedback>, String> {
    verify_project(&app, &project_path, &repo_key)?;
    app_state
        .store
        .list_product_feedback_for_task(&repo_key, &task_id, milestone_id.as_deref())
        .await
        .map_err(safe_store_error)
}
