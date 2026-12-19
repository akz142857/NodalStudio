//! P3-03: Unified Rust delivery adjudication (`UnifiedDeliveryVerdict`) and backend
//! re-verification gates for auto-archive, Docs writeback, PR creation, milestone handoff,
//! and criterion retest dispatch.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::Path,
};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use snapshot_store::{
    LocalSnapshotStore,
    delivery_evidence::{
        StoredProductFeedback, StoredTaskArchiveState, StoredVerificationEvidence,
    },
    pipeline_store::{PipelinePlan, PipelineRun, PipelineRunState},
};
use tauri::{AppHandle, State};

use super::{
    AppState, ExecutionConfig, TEST_STEP_ID,
    adapters::{self, default_vault_root},
    checkout_identity,
    criteria::{
        self, ApplicableBuild, CriterionMethod, CriterionOwner, FrozenCriterionRule,
        evidence_satisfies_rule,
    },
    delivery::{self, Phase},
    emit_change,
    milestones::verify_trusted_main_window_label,
    queue_changed, safe_store_error, task_binding, verify_project,
};
use crate::commands::agent_orchestrator_mcp::{
    OrchestratorPlan, StepExecutionMode, WorkspaceFingerprint, compute_workspace_fingerprint,
    is_independent_verifier, plan_workspace_changed,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum VerdictStatus {
    NotRequired,
    Unconfigured,
    NotRun,
    Unavailable,
    Failed,
    Passed,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DimensionVerdict {
    pub dimension: String,
    pub status: VerdictStatus,
    pub summary: String,
    pub reasons: Vec<String>,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CriterionEvidenceSummary {
    pub id: String,
    pub evidence_type: String,
    pub source_kind: String,
    pub adapter: Option<String>,
    pub status: String,
    pub origin_role: String,
    pub fingerprint: Option<String>,
    pub build_id: Option<String>,
    pub artifact_ids: Vec<String>,
    pub summary: String,
    pub created_at_ms: i64,
}

impl CriterionEvidenceSummary {
    fn from_stored(row: &StoredVerificationEvidence) -> Self {
        let artifact_ids =
            serde_json::from_str::<Vec<String>>(&row.artifact_ids_json).unwrap_or_default();
        Self {
            id: row.id.clone(),
            evidence_type: row.evidence_type.clone(),
            source_kind: row.source_kind.clone(),
            adapter: row.adapter.clone(),
            status: row.status.clone(),
            origin_role: row.origin_role.clone(),
            fingerprint: row.fingerprint.clone(),
            build_id: row.build_id.clone(),
            artifact_ids,
            summary: row.summary.clone(),
            created_at_ms: row.created_at_ms,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CriterionVerdict {
    pub criterion_id: String,
    pub definition_digest: String,
    pub display_order: usize,
    pub statement: String,
    pub method: CriterionMethod,
    pub owner: CriterionOwner,
    pub applicable_build: ApplicableBuild,
    pub required_evidence_types: Vec<String>,
    pub status: VerdictStatus,
    pub missing_evidence_types: Vec<String>,
    pub failure_reasons: Vec<String>,
    pub evidence: Vec<CriterionEvidenceSummary>,
    pub can_retest: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub(crate) struct UnifiedDeliveryVerdict {
    pub schema_version: u32,
    pub repo_key: String,
    pub task_id: String,
    pub task_revision: u64,
    pub plan_id: String,
    pub plan_version: i64,
    pub current_head_commit: Option<String>,
    pub current_fingerprint: String,
    pub overall_status: VerdictStatus,
    pub dimensions: Vec<DimensionVerdict>,
    pub criteria: Vec<CriterionVerdict>,
    pub blocking_reasons: Vec<String>,
    pub legacy_record_needs_reverification: bool,
    pub can_auto_archive: bool,
    pub can_writeback_docs: bool,
    pub can_create_pr: bool,
    pub can_advance_milestone: bool,
    pub verdict_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveEvaluation {
    pub original_task_id: String,
    pub replacement_task_id: Option<String>,
    pub eligible: bool,
    pub blocking_reasons: Vec<String>,
    pub verdict_digest: Option<String>,
    pub replacement_fingerprint: Option<String>,
    pub current_state: Option<StoredTaskArchiveState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExpectedCriterionDigest {
    pub criterion_id: String,
    pub definition_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocsWritebackGateResult {
    pub allowed: bool,
    pub blocking_reasons: Vec<String>,
    pub verified_criterion_ids: Vec<String>,
    pub current_fingerprint: String,
    pub verdict_digest: String,
    pub verdict: UnifiedDeliveryVerdict,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrReadinessGateResult {
    pub allowed: bool,
    pub blocking_reasons: Vec<String>,
    pub head_sha: Option<String>,
    pub current_fingerprint: String,
    pub verdict_digest: String,
    pub verdict: UnifiedDeliveryVerdict,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RetestRequestResult {
    pub accepted: bool,
    pub action: String,
    pub plan_id: String,
    pub plan_version: i64,
    pub criterion_id: String,
    pub target_step_id: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ControlledArtifactInspection {
    pub id: String,
    pub kind: String,
    pub mime_type: String,
    pub file_name: String,
    pub byte_size: i64,
    pub sha256: String,
    pub preview_text: Option<String>,
    pub image_data_url: Option<String>,
}

fn sha256_hex(input: &str) -> String {
    format!("{:x}", Sha256::digest(input.as_bytes()))
}

fn evidence_is_simulator(ev: &StoredVerificationEvidence) -> bool {
    serde_json::from_str::<Value>(&ev.detail_json)
        .ok()
        .and_then(|v| v["isSimulator"].as_bool())
        .unwrap_or(false)
}

async fn check_evidence_artifacts_on_disk(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    ev: &StoredVerificationEvidence,
) -> Vec<String> {
    let ids = serde_json::from_str::<Vec<String>>(&ev.artifact_ids_json).unwrap_or_default();
    let mut issues = Vec::new();
    for id in ids {
        if let Ok(Some(art)) = store.get_controlled_artifact(repo_key, &id).await
            && let Err(err) = adapters::verify_controlled_artifact_on_disk(vault_root, &art)
        {
            issues.push(err);
        }
    }
    issues
}

/// Core unified Rust adjudication function used by all entry points (chat, board, Docs,
/// auto-archive, PR, and milestone handoff).
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(super) async fn compute_delivery_verdict(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    plan: &OrchestratorPlan,
    submission: &PipelinePlan,
    config: &ExecutionConfig,
    checkout: &WorkspaceFingerprint,
    runs: &HashMap<&str, &PipelineRun>,
    task_revision: u64,
    phase: Phase,
    goal_verified: bool,
    project_status: &str,
    task_cancelled: bool,
) -> UnifiedDeliveryVerdict {
    let stored_criteria = store
        .list_acceptance_criteria_for_plan(
            &submission.repo_key,
            &submission.plan_id,
            submission.plan_version,
        )
        .await
        .unwrap_or_default();
    let rules: Vec<FrozenCriterionRule> = if !stored_criteria.is_empty() {
        stored_criteria
            .iter()
            .map(FrozenCriterionRule::from_stored)
            .collect()
    } else if !config.criterion_rules.is_empty() {
        config.criterion_rules.clone()
    } else {
        let raw = if config.criteria.is_empty() {
            &plan.acceptance_criteria
        } else {
            &config.criteria
        };
        criteria::parse_acceptance_criteria_rules(raw)
    };

    let all_evidence = store
        .list_verification_evidence_for_plan(
            &submission.repo_key,
            &submission.plan_id,
            Some(submission.plan_version),
        )
        .await
        .unwrap_or_default();
    let task_feedback = store
        .list_product_feedback_for_task(&submission.repo_key, &submission.task_id, None)
        .await
        .unwrap_or_default();

    let live_fp = checkout.fingerprint.as_str();
    let expected_task_rev = i64::try_from(task_revision).unwrap_or(-1);
    let is_bound_to_submission = |ev: &StoredVerificationEvidence| -> bool {
        ev.task_id == submission.task_id
            && ev.task_revision == expected_task_rev
            && ev.plan_id.as_deref() == Some(submission.plan_id.as_str())
            && ev.plan_version == Some(submission.plan_version)
    };
    let is_latest_step_run = |ev: &StoredVerificationEvidence| -> bool {
        if ev.evidence_type == "human_experience" {
            return ev.source_kind == "human_feedback"
                && ev.step_id.as_deref() == Some("human-experience")
                && ev.run_id.as_deref().is_some_and(|id| !id.trim().is_empty());
        }
        ev.step_id
            .as_deref()
            .and_then(|sid| runs.get(sid))
            .is_some_and(|latest_run| ev.run_id.as_deref() == Some(latest_run.id.as_str()))
    };
    let is_current_checkout = |ev: &StoredVerificationEvidence| -> bool {
        ev.fingerprint.as_deref() == Some(live_fp)
            && (checkout.head_commit.is_none() || ev.head_commit == checkout.head_commit)
    };
    let has_non_empty_cases = |ev: &StoredVerificationEvidence| -> bool {
        serde_json::from_str::<Vec<String>>(&ev.case_ids_json).is_ok_and(|cases| !cases.is_empty())
    };
    let checkout_stale = checkout.fingerprint == "unavailable"
        || checkout.issue.is_some()
        || task_revision != config.task_revision
        || !plan.approved
        || plan.approved_version != Some(plan.version)
        || plan_workspace_changed(plan, checkout);

    let legacy_record_needs_reverification = !rules.is_empty() && stored_criteria.is_empty();

    let mut blocking_reasons = Vec::new();
    if task_cancelled {
        blocking_reasons.push("task_cancelled::Task has been cancelled.".into());
    }
    if checkout_stale {
        blocking_reasons.push(
            "workspace_stale::Worktree or task revision changed after verification; re-verification is required."
                .into(),
        );
    }
    if legacy_record_needs_reverification {
        blocking_reasons.push(
            "legacy_reverification_required::Legacy delivery record lacks P3 native verification evidence; re-run verification before accepting, archiving, or writing back."
                .into(),
        );
    }

    // 1. Implementation dimension
    let write_steps: Vec<_> = plan
        .steps
        .iter()
        .filter(|s| s.mode == StepExecutionMode::Write)
        .collect();
    let implementation_status = if write_steps.is_empty() {
        VerdictStatus::NotRequired
    } else if task_cancelled
        || write_steps.iter().any(|s| {
            runs.get(s.id.as_str())
                .is_some_and(|r| r.state == PipelineRunState::Failed)
        })
    {
        VerdictStatus::Failed
    } else if write_steps.iter().all(|s| {
        runs.get(s.id.as_str())
            .is_some_and(|r| r.state == PipelineRunState::Completed)
    }) {
        if checkout_stale {
            VerdictStatus::Expired
        } else {
            VerdictStatus::Passed
        }
    } else {
        VerdictStatus::NotRun
    };
    let implementation_dim = DimensionVerdict {
        dimension: "implementation".into(),
        status: implementation_status,
        summary: match implementation_status {
            VerdictStatus::NotRequired => "No write steps in plan.".into(),
            VerdictStatus::Passed => {
                "All implementation steps completed on current checkout.".into()
            }
            VerdictStatus::Expired => "Checkout changed after implementation completed.".into(),
            VerdictStatus::Failed => "An implementation step failed.".into(),
            _ => "Implementation steps have not completed yet.".into(),
        },
        reasons: Vec::new(),
        evidence_ids: Vec::new(),
    };

    // 2. Independent review dimension
    let has_review_step = plan.steps.iter().any(|s| {
        s.mode == StepExecutionMode::ReadOnly
            && is_independent_verifier(
                &s.assignee_role_id,
                &plan.steps,
                &plan.workspace_writer_role_ids,
            )
    });
    let review_evidence_ids: Vec<String> = all_evidence
        .iter()
        .filter(|ev| ev.evidence_type == "code_review" && ev.origin_role != "implementer")
        .map(|ev| ev.id.clone())
        .collect();
    let review_status = if !has_review_step && write_steps.is_empty() {
        VerdictStatus::NotRequired
    } else if checkout_stale && goal_verified {
        VerdictStatus::Expired
    } else if phase == Phase::NeedsChanges {
        VerdictStatus::Failed
    } else if goal_verified && !legacy_record_needs_reverification {
        VerdictStatus::Passed
    } else if legacy_record_needs_reverification {
        VerdictStatus::NotRun
    } else if runs.values().any(|r| r.state == PipelineRunState::Blocked) {
        VerdictStatus::Failed
    } else {
        VerdictStatus::NotRun
    };
    let mut review_reasons = Vec::new();
    if review_status != VerdictStatus::Passed && review_status != VerdictStatus::NotRequired {
        review_reasons.push(format!(
            "Independent review status is '{review_status:?}' (goal_verified={goal_verified})."
        ));
    }
    let independent_review_dim = DimensionVerdict {
        dimension: "independent_review".into(),
        status: review_status,
        summary: format!("Independent read-only review: {review_status:?}"),
        reasons: review_reasons,
        evidence_ids: review_evidence_ids,
    };

    // 3. Project tests dimension
    let local_test_required =
        config.test_command.is_some() && plan.steps.iter().any(|s| s.id == TEST_STEP_ID);
    let test_evidence: Vec<&StoredVerificationEvidence> = all_evidence
        .iter()
        .filter(|ev| ev.evidence_type == "automated_test" && is_bound_to_submission(ev))
        .collect();
    let mut test_artifact_issues = Vec::new();
    for ev in test_evidence
        .iter()
        .filter(|ev| is_current_checkout(ev) && is_latest_step_run(ev) && ev.status == "passed")
    {
        test_artifact_issues.extend(
            check_evidence_artifacts_on_disk(store, vault_root, &submission.repo_key, ev).await,
        );
    }
    let project_tests_status = if !local_test_required {
        VerdictStatus::Unconfigured
    } else if !test_artifact_issues.is_empty() {
        VerdictStatus::Unavailable
    } else if checkout_stale && project_status == "passed" {
        VerdictStatus::Expired
    } else {
        match project_status {
            "passed" => VerdictStatus::Passed,
            "environment" | "unavailable" => VerdictStatus::Unavailable,
            "regression" | "mixed" | "existing" | "baseline_failure" | "unstable"
            | "compile_failed" | "skipped" | "incomplete" => VerdictStatus::Failed,
            "unconfigured" => VerdictStatus::Unconfigured,
            _ => {
                let latest_current = test_evidence
                    .iter()
                    .copied()
                    .filter(|ev| is_current_checkout(ev) && is_latest_step_run(ev))
                    .max_by_key(|ev| (ev.created_at_ms, ev.id.as_str()));
                if let Some(ev) = latest_current {
                    match ev.status.as_str() {
                        "passed" => VerdictStatus::Passed,
                        "unavailable" => VerdictStatus::Unavailable,
                        "failed" | "skipped" => VerdictStatus::Failed,
                        _ => VerdictStatus::NotRun,
                    }
                } else if test_evidence.iter().any(|ev| ev.status == "passed") {
                    VerdictStatus::Expired
                } else {
                    VerdictStatus::NotRun
                }
            }
        }
    };
    let mut test_reasons = test_artifact_issues;
    if local_test_required && project_tests_status != VerdictStatus::Passed {
        test_reasons.push(format!("Project tests classification: {project_status}."));
    }
    let project_tests_dim = DimensionVerdict {
        dimension: "project_tests".into(),
        status: project_tests_status,
        summary: format!("Project automated tests: {project_status}"),
        reasons: test_reasons,
        evidence_ids: test_evidence.iter().map(|ev| ev.id.clone()).collect(),
    };

    // 4. Runtime verification dimension
    let needs_runtime = rules.iter().any(|r| {
        matches!(
            r.method,
            CriterionMethod::RuntimeInteraction | CriterionMethod::PerformanceSample
        )
    });
    let runtime_evidence: Vec<&StoredVerificationEvidence> = all_evidence
        .iter()
        .filter(|ev| {
            is_bound_to_submission(ev)
                && matches!(
                    ev.evidence_type.as_str(),
                    "runtime_interaction" | "performance_sample"
                )
        })
        .collect();
    let mut runtime_artifact_issues = Vec::new();
    for ev in runtime_evidence
        .iter()
        .filter(|ev| is_current_checkout(ev) && is_latest_step_run(ev) && ev.status == "passed")
    {
        runtime_artifact_issues.extend(
            check_evidence_artifacts_on_disk(store, vault_root, &submission.repo_key, ev).await,
        );
    }
    let latest_current_runtime = runtime_evidence
        .iter()
        .copied()
        .filter(|ev| is_current_checkout(ev) && is_latest_step_run(ev))
        .max_by_key(|ev| (ev.created_at_ms, ev.id.as_str()));
    let runtime_status = if !needs_runtime && runtime_evidence.is_empty() {
        VerdictStatus::NotRequired
    } else if !runtime_artifact_issues.is_empty() {
        VerdictStatus::Unavailable
    } else if let Some(ev) = latest_current_runtime {
        match ev.status.as_str() {
            "passed" => {
                if checkout_stale {
                    VerdictStatus::Expired
                } else {
                    VerdictStatus::Passed
                }
            }
            "unavailable" => VerdictStatus::Unavailable,
            "failed" | "skipped" => VerdictStatus::Failed,
            _ => VerdictStatus::NotRun,
        }
    } else if runtime_evidence.iter().any(|ev| ev.status == "passed") {
        VerdictStatus::Expired
    } else {
        VerdictStatus::NotRun
    };
    let runtime_dim = DimensionVerdict {
        dimension: "runtime_verification".into(),
        status: runtime_status,
        summary: format!("Runtime / browser / performance verification: {runtime_status:?}"),
        reasons: runtime_artifact_issues,
        evidence_ids: runtime_evidence.iter().map(|ev| ev.id.clone()).collect(),
    };

    // Per-criterion adjudication strictly bound to:
    // (task_id, task_revision, plan_id, plan_version, latest step run_id,
    //  live fingerprint, head_commit, criterion_id, criterion_digest)
    // and requiring the intersection of ALL rule.required_evidence_types.
    let mut criteria_verdicts = Vec::with_capacity(rules.len());
    for rule in &rules {
        let mut matching_ev: Vec<&StoredVerificationEvidence> = Vec::new();
        let mut failure_reasons = Vec::new();

        for ev in &all_evidence {
            if !is_bound_to_submission(ev) {
                continue;
            }
            let Some(cid) = ev.criterion_id.as_deref() else {
                // Suite-level rows (criterion_id = None) NEVER pass an individual AC.
                continue;
            };
            if !cid.eq_ignore_ascii_case(&rule.criterion_id) {
                continue;
            }
            if ev.criterion_digest.as_deref() != Some(rule.definition_digest.as_str()) {
                failure_reasons.push(format!(
                    "criterion_digest_mismatch::Evidence '{}' for '{}' is missing or does not match the frozen criterion definition digest.",
                    ev.id, rule.criterion_id
                ));
                continue;
            }
            let is_sim = evidence_is_simulator(ev);
            if let Err(err) =
                evidence_satisfies_rule(rule, &ev.evidence_type, &ev.origin_role, is_sim)
            {
                failure_reasons.push(err);
                continue;
            }
            matching_ev.push(ev);
        }

        let mut req_statuses: Vec<(&str, VerdictStatus)> =
            Vec::with_capacity(rule.required_evidence_types.len());

        for req_type in &rule.required_evidence_types {
            if req_type == "human_experience" {
                let exact_fb: Vec<&StoredProductFeedback> = task_feedback
                    .iter()
                    .filter(|fb| {
                        fb.task_id == submission.task_id
                            && fb.task_revision == expected_task_rev
                            && fb
                                .criterion_id
                                .as_deref()
                                .is_some_and(|cid| cid.eq_ignore_ascii_case(&rule.criterion_id))
                            && fb.criterion_digest.as_deref()
                                == Some(rule.definition_digest.as_str())
                    })
                    .collect();

                let cur_fb: Vec<&StoredProductFeedback> = exact_fb
                    .iter()
                    .copied()
                    .filter(|fb| {
                        fb.build_digest == live_fp
                            && (checkout.head_commit.is_none()
                                || fb.head_commit == checkout.head_commit)
                    })
                    .collect();

                let req_status = if let Some(latest_ts) =
                    cur_fb.iter().map(|fb| fb.created_at_ms).max()
                {
                    let latest_batch: Vec<&StoredProductFeedback> = cur_fb
                        .iter()
                        .copied()
                        .filter(|fb| fb.created_at_ms == latest_ts)
                        .collect();
                    if latest_batch
                        .iter()
                        .any(|fb| fb.verdict == "needs_adjustment")
                    {
                        failure_reasons.push(format!(
                            "human_feedback_needs_adjustment::Latest build-bound user experience feedback for '{}' requested adjustments.",
                            rule.criterion_id
                        ));
                        VerdictStatus::Failed
                    } else if latest_batch.iter().any(|fb| fb.verdict == "accepted") {
                        if checkout_stale {
                            VerdictStatus::Expired
                        } else if task_cancelled {
                            VerdictStatus::Failed
                        } else {
                            VerdictStatus::Passed
                        }
                    } else {
                        VerdictStatus::NotRun
                    }
                } else if exact_fb.iter().any(|fb| fb.verdict == "accepted") {
                    failure_reasons.push(format!(
                        "expired_human_feedback::Experience acceptance for '{}' from an earlier build expired on the current build.",
                        rule.criterion_id
                    ));
                    VerdictStatus::Expired
                } else {
                    // Fallback to strictly matched human_experience evidence only when no
                    // product_feedback rows exist for this criterion.
                    let human_ev: Vec<&StoredVerificationEvidence> = matching_ev
                        .iter()
                        .copied()
                        .filter(|ev| ev.evidence_type == "human_experience")
                        .collect();
                    let latest_current_ev = human_ev
                        .iter()
                        .copied()
                        .filter(|ev| is_current_checkout(ev) && is_latest_step_run(ev))
                        .max_by_key(|ev| (ev.created_at_ms, ev.id.as_str()));
                    if let Some(ev) = latest_current_ev {
                        match ev.status.as_str() {
                            "passed" if !checkout_stale && !task_cancelled => VerdictStatus::Passed,
                            "passed" if checkout_stale => VerdictStatus::Expired,
                            "failed" => {
                                failure_reasons.push(ev.summary.clone());
                                VerdictStatus::Failed
                            }
                            _ => VerdictStatus::NotRun,
                        }
                    } else if human_ev.iter().any(|ev| ev.status == "passed") {
                        failure_reasons.push(format!(
                            "expired_human_feedback::Experience acceptance for '{}' expired on the current build.",
                            rule.criterion_id
                        ));
                        VerdictStatus::Expired
                    } else {
                        let has_unmapped_cur_fb = task_feedback.iter().any(|fb| {
                            fb.task_id == submission.task_id
                                && fb.build_digest == live_fp
                                && (fb.criterion_id.is_none()
                                    || fb.task_revision != expected_task_rev
                                    || (fb.criterion_id.as_deref().is_some_and(|cid| {
                                        cid.eq_ignore_ascii_case(&rule.criterion_id)
                                    }) && fb.criterion_digest.as_deref()
                                        != Some(rule.definition_digest.as_str())))
                        });
                        if has_unmapped_cur_fb {
                            failure_reasons.push(format!(
                                "unmapped_human_feedback::Feedback on this build is missing exact task revision, criterionId '{}', or frozen definition digest.",
                                rule.criterion_id
                            ));
                        }
                        VerdictStatus::NotRun
                    }
                };
                req_statuses.push((req_type.as_str(), req_status));
                continue;
            }

            let typed_ev: Vec<&StoredVerificationEvidence> = matching_ev
                .iter()
                .copied()
                .filter(|ev| ev.evidence_type == *req_type)
                .collect();
            let current_ev: Vec<&StoredVerificationEvidence> = typed_ev
                .iter()
                .copied()
                .filter(|ev| is_current_checkout(ev) && is_latest_step_run(ev))
                .collect();

            let req_status = if let Some(latest) = current_ev
                .iter()
                .copied()
                .max_by_key(|ev| (ev.created_at_ms, ev.id.as_str()))
            {
                match latest.status.as_str() {
                    "passed" => {
                        let needs_case_ids = matches!(
                            req_type.as_str(),
                            "automated_test" | "runtime_interaction" | "performance_sample"
                        );
                        if needs_case_ids && !has_non_empty_cases(latest) {
                            failure_reasons.push(format!(
                                "missing_test_cases::Evidence '{}' for '{}' lacks mapped executed test case IDs.",
                                latest.id, rule.criterion_id
                            ));
                            VerdictStatus::Failed
                        } else {
                            let art_issues = check_evidence_artifacts_on_disk(
                                store,
                                vault_root,
                                &submission.repo_key,
                                latest,
                            )
                            .await;
                            if !art_issues.is_empty() {
                                failure_reasons.extend(art_issues);
                                VerdictStatus::Unavailable
                            } else if checkout_stale {
                                VerdictStatus::Expired
                            } else if task_cancelled {
                                VerdictStatus::Failed
                            } else {
                                VerdictStatus::Passed
                            }
                        }
                    }
                    "unavailable" => {
                        failure_reasons.push(latest.summary.clone());
                        VerdictStatus::Unavailable
                    }
                    "skipped" => {
                        failure_reasons.push(format!(
                            "skipped_test_case::{}: {}",
                            rule.criterion_id, latest.summary
                        ));
                        VerdictStatus::Failed
                    }
                    "failed" => {
                        failure_reasons.push(latest.summary.clone());
                        VerdictStatus::Failed
                    }
                    _ => VerdictStatus::NotRun,
                }
            } else if typed_ev
                .iter()
                .any(|ev| ev.status == "passed" && !is_latest_step_run(ev))
            {
                failure_reasons.push(format!(
                    "superseded_attempt::Evidence '{}' for '{}' belongs to a superseded step attempt; re-run verification.",
                    req_type, rule.criterion_id
                ));
                VerdictStatus::Expired
            } else if typed_ev.iter().any(|ev| ev.status == "passed") {
                failure_reasons.push(format!(
                    "expired_evidence::Evidence '{}' for '{}' belongs to an older checkout fingerprint or commit.",
                    req_type, rule.criterion_id
                ));
                VerdictStatus::Expired
            } else {
                let suite_passed_unmapped = all_evidence.iter().any(|ev| {
                    ev.criterion_id.is_none()
                        && ev.evidence_type == *req_type
                        && ev.status == "passed"
                        && is_bound_to_submission(ev)
                        && is_current_checkout(ev)
                        && is_latest_step_run(ev)
                });
                if suite_passed_unmapped {
                    failure_reasons.push(format!(
                        "unmapped_test_cases::Suite '{}' passed on current checkout, but no executed test case was explicitly mapped to '{}'.",
                        req_type, rule.criterion_id
                    ));
                }
                if req_type == "automated_test" && !local_test_required {
                    VerdictStatus::Unconfigured
                } else {
                    VerdictStatus::NotRun
                }
            };
            req_statuses.push((req_type.as_str(), req_status));
        }

        let status = if req_statuses.is_empty() {
            VerdictStatus::NotRun
        } else if req_statuses
            .iter()
            .any(|(_, s)| *s == VerdictStatus::Unavailable)
        {
            VerdictStatus::Unavailable
        } else if req_statuses
            .iter()
            .any(|(_, s)| *s == VerdictStatus::Failed)
        {
            VerdictStatus::Failed
        } else if req_statuses
            .iter()
            .all(|(_, s)| *s == VerdictStatus::Passed)
            && !checkout_stale
            && !task_cancelled
        {
            VerdictStatus::Passed
        } else if req_statuses
            .iter()
            .any(|(_, s)| *s == VerdictStatus::Expired)
        {
            VerdictStatus::Expired
        } else if req_statuses
            .iter()
            .any(|(_, s)| *s == VerdictStatus::Unconfigured)
        {
            VerdictStatus::Unconfigured
        } else {
            VerdictStatus::NotRun
        };

        let missing_evidence_types: Vec<String> = req_statuses
            .iter()
            .filter(|(_, s)| *s != VerdictStatus::Passed)
            .map(|(req, _)| (*req).to_owned())
            .collect();
        if status != VerdictStatus::Passed && failure_reasons.is_empty() {
            failure_reasons.push(match status {
                VerdictStatus::Unconfigured => format!(
                    "Criterion '{}' requires '{}' but no local project test command is configured.",
                    rule.criterion_id,
                    rule.method.as_str()
                ),
                VerdictStatus::Expired => format!(
                    "Evidence for '{}' expired after checkout, build, or step attempt changed.",
                    rule.criterion_id
                ),
                _ => format!(
                    "Missing native '{}' evidence for '{}'.",
                    missing_evidence_types.join(", "),
                    rule.criterion_id
                ),
            });
        }
        let can_retest = matches!(
            status,
            VerdictStatus::Failed
                | VerdictStatus::Unavailable
                | VerdictStatus::Expired
                | VerdictStatus::NotRun
        );

        criteria_verdicts.push(CriterionVerdict {
            criterion_id: rule.criterion_id.clone(),
            definition_digest: rule.definition_digest.clone(),
            display_order: rule.display_order,
            statement: rule.statement.clone(),
            method: rule.method,
            owner: rule.owner,
            applicable_build: rule.applicable_build,
            required_evidence_types: rule.required_evidence_types.clone(),
            status,
            missing_evidence_types,
            failure_reasons,
            evidence: matching_ev
                .into_iter()
                .map(CriterionEvidenceSummary::from_stored)
                .collect(),
            can_retest,
        });
    }

    // 5. Human experience dimension — derived consistently from strict AC-bound human verdicts
    // (or latest build-bound task feedback when no HumanExperience AC is defined).
    let human_criteria: Vec<&CriterionVerdict> = criteria_verdicts
        .iter()
        .filter(|c| {
            c.method == CriterionMethod::HumanExperience
                || c.required_evidence_types
                    .iter()
                    .any(|t| t == "human_experience")
        })
        .collect();
    let current_rev_build_fb: Vec<&StoredProductFeedback> = task_feedback
        .iter()
        .filter(|fb| {
            fb.task_id == submission.task_id
                && fb.task_revision == expected_task_rev
                && fb.build_digest == live_fp
                && (checkout.head_commit.is_none() || fb.head_commit == checkout.head_commit)
        })
        .collect();
    let human_status = if !human_criteria.is_empty() {
        if human_criteria
            .iter()
            .any(|c| c.status == VerdictStatus::Failed)
        {
            VerdictStatus::Failed
        } else if human_criteria
            .iter()
            .any(|c| c.status == VerdictStatus::Unavailable)
        {
            VerdictStatus::Unavailable
        } else if human_criteria
            .iter()
            .all(|c| c.status == VerdictStatus::Passed)
        {
            if checkout_stale {
                VerdictStatus::Expired
            } else {
                VerdictStatus::Passed
            }
        } else if human_criteria
            .iter()
            .any(|c| c.status == VerdictStatus::Expired)
        {
            VerdictStatus::Expired
        } else {
            VerdictStatus::NotRun
        }
    } else if task_feedback.is_empty() {
        VerdictStatus::NotRequired
    } else if let Some(latest_ts) = current_rev_build_fb.iter().map(|fb| fb.created_at_ms).max() {
        let latest_batch: Vec<&StoredProductFeedback> = current_rev_build_fb
            .iter()
            .copied()
            .filter(|fb| fb.created_at_ms == latest_ts)
            .collect();
        if latest_batch
            .iter()
            .any(|fb| fb.verdict == "needs_adjustment")
        {
            VerdictStatus::Failed
        } else if latest_batch.iter().any(|fb| fb.verdict == "accepted") {
            if checkout_stale {
                VerdictStatus::Expired
            } else {
                VerdictStatus::Passed
            }
        } else {
            VerdictStatus::NotRun
        }
    } else if task_feedback
        .iter()
        .any(|fb| fb.task_revision == expected_task_rev && fb.verdict == "accepted")
    {
        VerdictStatus::Expired
    } else {
        VerdictStatus::NotRun
    };
    let mut human_reasons = Vec::new();
    if human_status == VerdictStatus::Expired {
        human_reasons.push(
            "Previous build experience acceptance expired when the build changed; record fresh build-bound feedback."
                .into(),
        );
    } else if human_status == VerdictStatus::Failed {
        human_reasons
            .push("Current build has experience feedback marked 'needs_adjustment'.".into());
    } else if human_status == VerdictStatus::NotRun && !human_criteria.is_empty() {
        human_reasons.push("Awaiting build-bound human experience verification.".into());
    }
    let human_dim = DimensionVerdict {
        dimension: "human_experience".into(),
        status: human_status,
        summary: format!("Build-bound human experience: {human_status:?}"),
        reasons: human_reasons,
        evidence_ids: current_rev_build_fb
            .iter()
            .filter_map(|fb| fb.evidence_id.clone())
            .collect(),
    };

    let dimensions = vec![
        implementation_dim,
        independent_review_dim,
        project_tests_dim,
        runtime_dim,
        human_dim,
    ];

    for c in &criteria_verdicts {
        if c.status != VerdictStatus::Passed {
            blocking_reasons.push(format!(
                "criterion_blocked::{} ({:?}): {}",
                c.criterion_id,
                c.status,
                c.failure_reasons.first().cloned().unwrap_or_default()
            ));
        }
    }

    let any_automated_criterion = rules
        .iter()
        .any(|r| r.method == CriterionMethod::AutomatedTest);
    let tests_ok_for_gates = project_tests_status == VerdictStatus::Passed
        || (project_tests_status == VerdictStatus::Unconfigured
            && !local_test_required
            && !any_automated_criterion);

    let all_criteria_passed = criteria_verdicts
        .iter()
        .all(|c| c.status == VerdictStatus::Passed);

    let overall_status = if task_cancelled
        || dimensions.iter().any(|d| d.status == VerdictStatus::Failed)
        || criteria_verdicts
            .iter()
            .any(|c| c.status == VerdictStatus::Failed)
    {
        VerdictStatus::Failed
    } else if dimensions
        .iter()
        .any(|d| d.status == VerdictStatus::Unavailable)
        || criteria_verdicts
            .iter()
            .any(|c| c.status == VerdictStatus::Unavailable)
    {
        VerdictStatus::Unavailable
    } else if checkout_stale
        || dimensions
            .iter()
            .any(|d| d.status == VerdictStatus::Expired)
        || criteria_verdicts
            .iter()
            .any(|c| c.status == VerdictStatus::Expired)
    {
        VerdictStatus::Expired
    } else if legacy_record_needs_reverification
        || !all_criteria_passed
        || !tests_ok_for_gates
        || review_status == VerdictStatus::NotRun
        || implementation_status == VerdictStatus::NotRun
    {
        if criteria_verdicts
            .iter()
            .any(|c| c.status == VerdictStatus::Unconfigured)
            || (local_test_required && project_tests_status == VerdictStatus::Unconfigured)
        {
            VerdictStatus::Unconfigured
        } else {
            VerdictStatus::NotRun
        }
    } else if matches!(phase, Phase::Verified | Phase::ReadyForPr) && goal_verified {
        VerdictStatus::Passed
    } else {
        VerdictStatus::NotRun
    };

    let can_auto_archive = overall_status == VerdictStatus::Passed
        && !legacy_record_needs_reverification
        && !task_cancelled
        && tests_ok_for_gates;
    let can_writeback_docs = can_auto_archive;
    let can_create_pr =
        can_auto_archive && phase == Phase::ReadyForPr && checkout.dirty_files.is_empty();
    let can_advance_milestone = overall_status == VerdictStatus::Passed
        && !legacy_record_needs_reverification
        && !task_cancelled
        && (!local_test_required || project_tests_status == VerdictStatus::Passed);

    let digest_payload = json!({
        "repoKey": submission.repo_key,
        "taskId": submission.task_id,
        "taskRevision": task_revision,
        "planId": submission.plan_id,
        "planVersion": submission.plan_version,
        "fingerprint": checkout.fingerprint,
        "headCommit": checkout.head_commit,
        "overallStatus": overall_status,
        "criteria": criteria_verdicts.iter().map(|c| (&c.criterion_id, &c.definition_digest, c.status)).collect::<Vec<_>>(),
    });
    let verdict_digest = sha256_hex(&digest_payload.to_string());

    UnifiedDeliveryVerdict {
        schema_version: 3,
        repo_key: submission.repo_key.clone(),
        task_id: submission.task_id.clone(),
        task_revision,
        plan_id: submission.plan_id.clone(),
        plan_version: submission.plan_version,
        current_head_commit: checkout.head_commit.clone(),
        current_fingerprint: checkout.fingerprint.clone(),
        overall_status,
        dimensions,
        criteria: criteria_verdicts,
        blocking_reasons,
        legacy_record_needs_reverification,
        can_auto_archive,
        can_writeback_docs,
        can_create_pr,
        can_advance_milestone,
        verdict_digest,
    }
}

async fn load_live_verdict_with_branch(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    task_id: &str,
) -> Result<Option<(UnifiedDeliveryVerdict, Option<(String, String)>)>, String> {
    let Some(submission) = store
        .latest_pipeline_plan_for_task(repo_key, task_id)
        .await
        .map_err(safe_store_error)?
    else {
        return Ok(None);
    };
    let task = task_binding(store, &submission, true).await?;
    let config: ExecutionConfig = serde_json::from_str(&submission.execution_json)
        .map_err(|_| "invalid_execution_config::The saved execution configuration is invalid.")?;
    let Some(plan) = store
        .get_orchestrator_plan(&submission.plan_id)
        .await
        .map_err(safe_store_error)?
        .and_then(|row| serde_json::from_str::<OrchestratorPlan>(&row.payload_json).ok())
    else {
        return Ok(None);
    };
    let checkout = compute_workspace_fingerprint(&submission.worktree_path).await;
    let branch_head = delivery::inspect_branch_state(&submission, &checkout).await?;
    let runs_all = store
        .pipeline_submission_runs(&submission)
        .await
        .map_err(safe_store_error)?;
    let runs = delivery::latest_runs_map(&runs_all, &submission);
    let local_test_required =
        config.test_command.is_some() && plan.steps.iter().any(|s| s.id == TEST_STEP_ID);
    let initial_phase = delivery::assess_delivery_state(
        &plan,
        &submission,
        &runs,
        &checkout,
        task.revision != config.task_revision,
        local_test_required,
        task.github_issue() && branch_head.is_some(),
    );
    let (_, _, task_cancelled) = store
        .pipeline_usage(&submission)
        .await
        .map_err(safe_store_error)?;
    let (phase, goal_verified, project_status) = delivery::verify_current_state(
        &plan,
        &submission,
        &config,
        &checkout,
        &runs,
        task.revision,
        initial_phase,
        task_cancelled,
    );
    let verdict = compute_delivery_verdict(
        store,
        vault_root,
        &plan,
        &submission,
        &config,
        &checkout,
        &runs,
        task.revision,
        phase,
        goal_verified,
        &project_status,
        task_cancelled,
    )
    .await;
    Ok(Some((verdict, branch_head)))
}

/// Loads live `UnifiedDeliveryVerdict` directly from `SQLite` + live worktree fingerprint.
pub(crate) async fn load_live_verdict_for_task(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    task_id: &str,
) -> Result<Option<UnifiedDeliveryVerdict>, String> {
    Ok(
        load_live_verdict_with_branch(store, vault_root, repo_key, task_id)
            .await?
            .map(|(verdict, _)| verdict),
    )
}

/// Core backend evaluation for auto-archive / replacement-task archive gating.
///
/// Strictly validates both the original task (and its latest revision / frozen criteria digests)
/// and the target/replacement task (and its revision / live verdict). Empty criteria sets or
/// same-ID-different-meaning criteria NEVER pass.
#[allow(clippy::too_many_lines)]
pub(crate) async fn evaluate_task_archive_core(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    original_task_id: &str,
    replacement_task_id: Option<&str>,
) -> Result<ArchiveEvaluation, String> {
    let target_id = replacement_task_id.unwrap_or(original_task_id);
    let current_state = store
        .get_task_archive_state(repo_key, original_task_id)
        .await
        .map_err(safe_store_error)?;

    let orig_payload = store
        .agent_task_payload(repo_key, original_task_id, true)
        .await
        .map_err(safe_store_error)?
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let Some(orig_task) = orig_payload else {
        return Ok(ArchiveEvaluation {
            original_task_id: original_task_id.to_owned(),
            replacement_task_id: replacement_task_id.map(str::to_owned),
            eligible: false,
            blocking_reasons: vec![format!(
                "missing_original_task::Original task '{original_task_id}' was not found."
            )],
            verdict_digest: None,
            replacement_fingerprint: None,
            current_state,
        });
    };
    let orig_rev = orig_task["revision"].as_u64().unwrap_or(0);
    let orig_goal = orig_task["goal"].as_str().unwrap_or("").trim();
    let orig_ac_text = orig_task["acceptanceCriteria"].as_str().unwrap_or("");

    let Some(target_verdict) =
        load_live_verdict_for_task(store, vault_root, repo_key, target_id).await?
    else {
        return Ok(ArchiveEvaluation {
            original_task_id: original_task_id.to_owned(),
            replacement_task_id: replacement_task_id.map(str::to_owned),
            eligible: false,
            blocking_reasons: vec![
                "missing_verification::Target task has no verified delivery record.".into(),
            ],
            verdict_digest: None,
            replacement_fingerprint: None,
            current_state,
        });
    };

    let mut blocking = target_verdict.blocking_reasons.clone();
    if !target_verdict.can_auto_archive {
        blocking.push(format!(
            "archive_gate_blocked::Task '{}' overall status is '{:?}' and cannot be archived.",
            target_id, target_verdict.overall_status
        ));
    }
    if target_verdict.criteria.is_empty() {
        blocking.push(format!(
            "empty_criteria::Task '{target_id}' has zero acceptance criteria and cannot be auto-archived."
        ));
    }

    if let Some(repl_id) = replacement_task_id
        && repl_id != original_task_id
    {
        let repl_payload = store
            .agent_task_payload(repo_key, repl_id, true)
            .await
            .map_err(safe_store_error)?
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
        let Some(repl_task) = repl_payload else {
            blocking.push(format!(
                "missing_replacement_task::Replacement task '{repl_id}' was not found."
            ));
            return Ok(ArchiveEvaluation {
                original_task_id: original_task_id.to_owned(),
                replacement_task_id: Some(repl_id.to_owned()),
                eligible: false,
                blocking_reasons: blocking,
                verdict_digest: Some(target_verdict.verdict_digest),
                replacement_fingerprint: Some(target_verdict.current_fingerprint),
                current_state,
            });
        };
        let repl_rev = repl_task["revision"].as_u64().unwrap_or(0);
        let repl_goal = repl_task["goal"].as_str().unwrap_or("").trim();
        if repl_rev == 0 || target_verdict.task_revision != repl_rev {
            blocking.push(format!(
                "replacement_revision_mismatch::Replacement task '{repl_id}' revision ({repl_rev}) does not match verified verdict revision ({}).",
                target_verdict.task_revision
            ));
        }
        if orig_goal.is_empty() || orig_goal != repl_goal {
            blocking.push(format!(
                "replacement_goal_mismatch::Replacement task '{repl_id}' goal does not match original task '{original_task_id}'."
            ));
        }

        // Load original task's latest frozen (criterion_id, definition_digest) pairs for orig_rev.
        let orig_rev_i64 = i64::try_from(orig_rev).unwrap_or(-1);
        let frozen_for_rev = store
            .list_acceptance_criteria_for_task(repo_key, original_task_id, Some(orig_rev_i64))
            .await
            .map_err(safe_store_error)?;
        let latest_orig_rules: Vec<(String, String)> = if frozen_for_rev.is_empty() {
            let raw_lines: Vec<String> = orig_ac_text
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(str::to_owned)
                .collect();
            criteria::parse_acceptance_criteria_rules(&raw_lines)
                .into_iter()
                .map(|r| (r.criterion_id.to_ascii_uppercase(), r.definition_digest))
                .collect()
        } else {
            let max_plan_ver = frozen_for_rev
                .iter()
                .map(|r| r.plan_version)
                .max()
                .unwrap_or(0);
            frozen_for_rev
                .iter()
                .filter(|r| r.plan_version == max_plan_ver)
                .map(|r| {
                    (
                        r.criterion_id.to_ascii_uppercase(),
                        r.definition_digest.clone(),
                    )
                })
                .collect()
        };

        if latest_orig_rules.is_empty() {
            blocking.push(format!(
                "missing_original_criteria::Original task '{original_task_id}' has no frozen acceptance criteria; replacement archive cannot pass on an empty set."
            ));
        } else {
            let passed_exact: BTreeSet<(String, String)> = target_verdict
                .criteria
                .iter()
                .filter(|c| c.status == VerdictStatus::Passed)
                .map(|c| {
                    (
                        c.criterion_id.to_ascii_uppercase(),
                        c.definition_digest.clone(),
                    )
                })
                .collect();
            for (orig_cid, orig_digest) in &latest_orig_rules {
                if !passed_exact.contains(&(orig_cid.clone(), orig_digest.clone())) {
                    blocking.push(format!(
                        "replacement_incomplete::Replacement task '{repl_id}' has not verified original criterion '{orig_cid}' with exact frozen definition digest '{}'.",
                        &orig_digest[..12.min(orig_digest.len())]
                    ));
                }
            }
        }
    } else if orig_rev == 0 || target_verdict.task_revision != orig_rev {
        blocking.push(format!(
            "original_revision_mismatch::Task '{original_task_id}' revision ({orig_rev}) does not match verified verdict revision ({}).",
            target_verdict.task_revision
        ));
    }

    let eligible = blocking.is_empty() && target_verdict.can_auto_archive;
    Ok(ArchiveEvaluation {
        original_task_id: original_task_id.to_owned(),
        replacement_task_id: replacement_task_id.map(str::to_owned),
        eligible,
        blocking_reasons: blocking,
        verdict_digest: Some(target_verdict.verdict_digest),
        replacement_fingerprint: Some(target_verdict.current_fingerprint),
        current_state,
    })
}

/// Core backend gate for Docs writeback re-verification.
pub(crate) async fn verify_docs_writeback_core(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    task_id: &str,
    expected_criteria: &[ExpectedCriterionDigest],
    expected_fingerprint: Option<&str>,
) -> Result<DocsWritebackGateResult, String> {
    let verdict = load_live_verdict_for_task(store, vault_root, repo_key, task_id)
        .await?
        .ok_or_else(|| "missing_verdict::Task has no approved delivery record.".to_owned())?;
    let mut blocking = verdict.blocking_reasons.clone();

    if let Some(expected_fp) = expected_fingerprint
        && expected_fp != verdict.current_fingerprint
    {
        blocking.push(format!(
            "fingerprint_changed::Worktree fingerprint changed (expected '{expected_fp}', live '{}').",
            verdict.current_fingerprint
        ));
    }
    if !verdict.can_writeback_docs {
        blocking.push(format!(
            "docs_writeback_blocked::Delivery verdict '{:?}' does not allow Docs writeback.",
            verdict.overall_status
        ));
    }

    let by_id: BTreeMap<String, &CriterionVerdict> = verdict
        .criteria
        .iter()
        .map(|c| (c.criterion_id.to_ascii_uppercase(), c))
        .collect();
    let mut verified_ids = Vec::new();
    for expected in expected_criteria {
        let key = expected.criterion_id.to_ascii_uppercase();
        let Some(actual) = by_id.get(&key) else {
            blocking.push(format!(
                "criterion_missing::Requested Docs writeback criterion '{}' does not exist in frozen rules.",
                expected.criterion_id
            ));
            continue;
        };
        if !expected.definition_digest.is_empty()
            && actual.definition_digest != expected.definition_digest
        {
            blocking.push(format!(
                "criterion_digest_mismatch::Criterion '{}' definition changed since UI rendered.",
                expected.criterion_id
            ));
            continue;
        }
        if actual.status != VerdictStatus::Passed {
            blocking.push(format!(
                "criterion_not_passed::Criterion '{}' status is '{:?}'.",
                expected.criterion_id, actual.status
            ));
            continue;
        }
        verified_ids.push(actual.criterion_id.clone());
    }
    if expected_criteria.is_empty() {
        verified_ids = verdict
            .criteria
            .iter()
            .filter(|c| c.status == VerdictStatus::Passed)
            .map(|c| c.criterion_id.clone())
            .collect();
    }

    let allowed = blocking.is_empty() && verdict.can_writeback_docs;
    Ok(DocsWritebackGateResult {
        allowed,
        blocking_reasons: blocking,
        verified_criterion_ids: verified_ids,
        current_fingerprint: verdict.current_fingerprint.clone(),
        verdict_digest: verdict.verdict_digest.clone(),
        verdict,
    })
}

/// Core backend gate for PR creation / merge readiness re-verification.
pub(crate) async fn verify_pr_readiness_core(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    task_id: &str,
    expected_head_sha: Option<&str>,
    expected_fingerprint: Option<&str>,
) -> Result<PrReadinessGateResult, String> {
    let (verdict, branch_head) =
        load_live_verdict_with_branch(store, vault_root, repo_key, task_id)
            .await?
            .ok_or_else(|| "missing_verdict::Task has no approved delivery record.".to_owned())?;
    let mut blocking = verdict.blocking_reasons.clone();

    if let Some(expected_fp) = expected_fingerprint
        && expected_fp != verdict.current_fingerprint
    {
        blocking.push(format!(
            "fingerprint_changed::Worktree fingerprint changed (expected '{expected_fp}', live '{}').",
            verdict.current_fingerprint
        ));
    }
    let full_head_sha = branch_head.as_ref().map(|(_, oid)| oid.clone());
    if branch_head.is_none() {
        blocking.push(
            "pr_branch_unavailable::Task checkout is not on a publishable branch matching verified HEAD."
                .into(),
        );
    }
    if let Some(expected_head) = expected_head_sha.map(str::trim).filter(|s| !s.is_empty()) {
        let matches_full = full_head_sha.as_deref().is_some_and(|oid| {
            oid == expected_head || (expected_head.len() >= 7 && oid.starts_with(expected_head))
        });
        let matches_short = verdict.current_head_commit.as_deref().is_some_and(|head| {
            head == expected_head || (head.len() >= 7 && expected_head.starts_with(head))
        });
        if !(matches_full || (full_head_sha.is_none() && matches_short)) {
            blocking.push(format!(
                "head_changed::Worktree HEAD changed (expected '{expected_head}', live '{:?}').",
                full_head_sha
                    .as_deref()
                    .or(verdict.current_head_commit.as_deref())
            ));
        }
    }
    if verdict.overall_status != VerdictStatus::Passed
        || verdict.legacy_record_needs_reverification
        || !verdict.can_create_pr
    {
        blocking.push(format!(
            "pr_gate_blocked::Delivery verdict '{:?}' (can_create_pr={}) does not allow creating or merging a PR.",
            verdict.overall_status, verdict.can_create_pr
        ));
    }
    let allowed = blocking.is_empty() && verdict.can_create_pr && branch_head.is_some();
    Ok(PrReadinessGateResult {
        allowed,
        blocking_reasons: blocking,
        head_sha: full_head_sha.or_else(|| verdict.current_head_commit.clone()),
        current_fingerprint: verdict.current_fingerprint.clone(),
        verdict_digest: verdict.verdict_digest.clone(),
        verdict,
    })
}

#[tauri::command]
pub(crate) async fn get_agent_delivery_verdict(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    task_id: String,
) -> Result<Option<UnifiedDeliveryVerdict>, String> {
    verify_project(&app, &project_path, &repo_key)?;
    if let Some(submission) = app_state
        .store
        .latest_pipeline_plan_for_task(&repo_key, &task_id)
        .await
        .map_err(safe_store_error)?
    {
        let identity = checkout_identity(
            &app,
            &project_path,
            &repo_key,
            Path::new(&submission.worktree_path),
        )
        .await?;
        if identity != submission.worktree_identity {
            return Err("worktree_changed::The task worktree has been replaced.".into());
        }
    }
    load_live_verdict_for_task(&app_state.store, &default_vault_root(), &repo_key, &task_id).await
}

#[tauri::command]
pub(crate) async fn evaluate_agent_task_archive(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    original_task_id: String,
    replacement_task_id: Option<String>,
) -> Result<ArchiveEvaluation, String> {
    verify_project(&app, &project_path, &repo_key)?;
    evaluate_task_archive_core(
        &app_state.store,
        &default_vault_root(),
        &repo_key,
        &original_task_id,
        replacement_task_id.as_deref(),
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn save_agent_task_archive_choice(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    task_id: String,
    choice: String,
    replacement_task_id: Option<String>,
    expected_verdict_digest: Option<String>,
) -> Result<StoredTaskArchiveState, String> {
    verify_trusted_main_window_label(window.label())?;
    verify_project(&app, &project_path, &repo_key)?;
    let status = match choice.trim() {
        "archive" | "archived" => "archived",
        "keep_open" | "kept_open" => "kept_open",
        "restore" | "active" => "active",
        _ => return Err("invalid_archive_choice::Unsupported archive choice.".into()),
    };

    let mut replacement_plan_id = None;
    let mut replacement_plan_version = None;
    let mut replacement_fingerprint = None;
    let mut verdict_digest = None;
    let reason = if status == "archived" {
        let eval = evaluate_task_archive_core(
            &app_state.store,
            &default_vault_root(),
            &repo_key,
            &task_id,
            replacement_task_id.as_deref(),
        )
        .await?;
        if !eval.eligible {
            return Err(format!(
                "archive_gate_rejected::{}",
                eval.blocking_reasons.join("; ")
            ));
        }
        if let Some(expected) = expected_verdict_digest.as_deref()
            && eval.verdict_digest.as_deref() != Some(expected)
        {
            return Err(
                "archive_verdict_stale::Live delivery verdict changed since the archive prompt was opened."
                    .into(),
            );
        }
        let target_id = replacement_task_id.as_deref().unwrap_or(&task_id);
        if let Some(sub) = app_state
            .store
            .latest_pipeline_plan_for_task(&repo_key, target_id)
            .await
            .map_err(safe_store_error)?
        {
            replacement_plan_id = Some(sub.plan_id);
            replacement_plan_version = Some(sub.plan_version);
        }
        replacement_fingerprint = eval.replacement_fingerprint;
        verdict_digest = eval.verdict_digest;
        "Backend verified all acceptance criteria and current checkout fingerprint.".to_owned()
    } else if status == "kept_open" {
        "User chose to keep task open.".to_owned()
    } else {
        "Task restored to active state.".to_owned()
    };

    let state = StoredTaskArchiveState {
        repo_key: repo_key.clone(),
        task_id,
        status: status.to_owned(),
        reason,
        replacement_task_id,
        replacement_plan_id,
        replacement_plan_version,
        replacement_fingerprint,
        verdict_digest,
        updated_at_ms: Utc::now().timestamp_millis(),
    };
    app_state
        .store
        .upsert_task_archive_state(&state)
        .await
        .map_err(safe_store_error)?;
    emit_change(&app, &repo_key);
    Ok(state)
}

#[tauri::command]
pub(crate) async fn list_agent_task_archive_states(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
) -> Result<Vec<StoredTaskArchiveState>, String> {
    verify_project(&app, &project_path, &repo_key)?;
    app_state
        .store
        .list_task_archive_states(&repo_key)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn verify_agent_docs_writeback(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    task_id: String,
    expected_criteria: Vec<ExpectedCriterionDigest>,
    expected_fingerprint: Option<String>,
) -> Result<DocsWritebackGateResult, String> {
    verify_project(&app, &project_path, &repo_key)?;
    verify_docs_writeback_core(
        &app_state.store,
        &default_vault_root(),
        &repo_key,
        &task_id,
        &expected_criteria,
        expected_fingerprint.as_deref(),
    )
    .await
}

#[tauri::command]
pub(crate) async fn verify_agent_pr_readiness(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    task_id: String,
    expected_head_sha: Option<String>,
    expected_fingerprint: Option<String>,
) -> Result<PrReadinessGateResult, String> {
    verify_project(&app, &project_path, &repo_key)?;
    verify_pr_readiness_core(
        &app_state.store,
        &default_vault_root(),
        &repo_key,
        &task_id,
        expected_head_sha.as_deref(),
        expected_fingerprint.as_deref(),
    )
    .await
}

/// Read-only inspection of a controlled artifact (screenshot PNG/JPEG/WebP data URL or bounded text
/// report preview) after full on-disk symlink + byte-size + SHA-256 verification.
pub(crate) async fn inspect_controlled_artifact_core(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    artifact_id: &str,
) -> Result<ControlledArtifactInspection, String> {
    const MAX_INLINE_IMAGE_BYTES: i64 = 2 * 1024 * 1024;
    const MAX_INLINE_TEXT_BYTES: usize = 16 * 1024;

    let clean_id = artifact_id.trim();
    if clean_id.is_empty() {
        return Err("missing_artifact_id::Artifact ID is required.".into());
    }
    let artifact = store
        .get_controlled_artifact(repo_key, clean_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| {
            format!("artifact_not_found::Controlled artifact '{clean_id}' was not found.")
        })?;
    let full_path = adapters::verify_controlled_artifact_on_disk(vault_root, &artifact)?;

    let mut image_data_url = None;
    let mut preview_text = None;
    if matches!(
        artifact.mime_type.as_str(),
        "image/png" | "image/jpeg" | "image/webp"
    ) && artifact.byte_size <= MAX_INLINE_IMAGE_BYTES
    {
        let bytes = std::fs::read(&full_path).map_err(|err| {
            format!("artifact_unreadable::Unable to read image artifact '{clean_id}': {err}")
        })?;
        let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes);
        image_data_url = Some(format!("data:{};base64,{encoded}", artifact.mime_type));
    } else if matches!(
        artifact.kind.as_str(),
        "test_report" | "log" | "perf_sample"
    ) || artifact.mime_type.starts_with("text/")
        || artifact.mime_type == "application/json"
    {
        let bytes = std::fs::read(&full_path).map_err(|err| {
            format!("artifact_unreadable::Unable to read text artifact '{clean_id}': {err}")
        })?;
        let slice = &bytes[..bytes.len().min(MAX_INLINE_TEXT_BYTES)];
        let mut text = String::from_utf8_lossy(slice).into_owned();
        if bytes.len() > MAX_INLINE_TEXT_BYTES {
            text.push_str("\n… [truncated for preview]");
        }
        preview_text = Some(text);
    }

    Ok(ControlledArtifactInspection {
        id: artifact.id,
        kind: artifact.kind,
        mime_type: artifact.mime_type,
        file_name: artifact.file_name,
        byte_size: artifact.byte_size,
        sha256: artifact.sha256,
        preview_text,
        image_data_url,
    })
}

fn select_retest_target_run(method: CriterionMethod, runs: &[PipelineRun]) -> Option<&PipelineRun> {
    let mut latest_by_step: BTreeMap<&str, &PipelineRun> = BTreeMap::new();
    for run in runs {
        latest_by_step
            .entry(run.step_id.as_str())
            .and_modify(|cur| {
                if run.attempt > cur.attempt {
                    *cur = run;
                }
            })
            .or_insert(run);
    }
    match method {
        CriterionMethod::AutomatedTest
        | CriterionMethod::RuntimeInteraction
        | CriterionMethod::PerformanceSample => latest_by_step
            .get(TEST_STEP_ID)
            .copied()
            .or_else(|| latest_by_step.values().copied().find(|r| !r.writes)),
        CriterionMethod::CodeReview => latest_by_step
            .values()
            .copied()
            .find(|r| !r.writes && r.step_id != TEST_STEP_ID),
        CriterionMethod::HumanExperience => None,
    }
}

/// Validates criterion retest eligibility and either dispatches a real authorized retry attempt
/// through `recover_pipeline_run` or returns actionable next-step guidance without mutating state.
#[allow(clippy::too_many_lines)]
pub(crate) async fn retest_criterion_core(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    task_id: &str,
    criterion_id: &str,
) -> Result<RetestRequestResult, String> {
    let clean_cid = criterion_id.trim();
    if clean_cid.is_empty() {
        return Err("missing_criterion_id::Criterion ID is required.".into());
    }
    let submission = store
        .latest_pipeline_plan_for_task(repo_key, task_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "missing_submission::Task has no approved plan to retest.".to_owned())?;
    let row = store
        .get_orchestrator_plan(&submission.plan_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "missing_plan::Approved plan record was not found.".to_owned())?;
    let mut plan: OrchestratorPlan = serde_json::from_str(&row.payload_json)
        .map_err(|_| "invalid_plan::Approved plan payload could not be decoded.".to_owned())?;
    let config: ExecutionConfig = serde_json::from_str(&submission.execution_json)
        .map_err(|_| "invalid_submission::Execution config could not be decoded.".to_owned())?;

    if !plan.approved
        || plan.approved_version != Some(plan.version)
        || i64::try_from(plan.version).ok() != Some(submission.plan_version)
    {
        return Err(
            "retest_unauthorized::Plan version is not currently approved; re-approve the plan before retesting."
                .into(),
        );
    }
    let (_, _, task_cancelled) = store
        .pipeline_usage(&submission)
        .await
        .map_err(safe_store_error)?;
    if task_cancelled {
        return Err(
            "retest_cancelled::Task execution was cancelled; replan and re-approve to re-run."
                .into(),
        );
    }
    let live_task = task_binding(store, &submission, true).await?;
    if live_task.stage.as_deref() == Some("cancelled") {
        return Err("task_cancelled::Cancelled tasks cannot be retested.".into());
    }
    if live_task.revision != config.task_revision {
        return Ok(RetestRequestResult {
            accepted: false,
            action: "requires_replan".to_owned(),
            plan_id: submission.plan_id,
            plan_version: submission.plan_version,
            criterion_id: clean_cid.to_owned(),
            target_step_id: None,
            message: format!(
                "Task revision changed (v{} -> v{}); replan and re-approve before retesting '{clean_cid}'.",
                config.task_revision, live_task.revision
            ),
        });
    }

    let verdict = load_live_verdict_for_task(store, vault_root, repo_key, task_id)
        .await?
        .ok_or_else(|| "missing_verdict::Task has no live delivery verdict.".to_owned())?;
    let crit = verdict
        .criteria
        .iter()
        .find(|item| item.criterion_id.eq_ignore_ascii_case(clean_cid))
        .ok_or_else(|| {
            format!(
                "criterion_not_found::Criterion '{clean_cid}' is not part of the frozen rules for plan '{}' v{}.",
                submission.plan_id, submission.plan_version
            )
        })?;
    if crit.status == VerdictStatus::Passed {
        return Err(format!(
            "criterion_already_passed::Criterion '{}' already passed on the current checkout.",
            crit.criterion_id
        ));
    }

    let runs = store
        .pipeline_submission_runs(&submission)
        .await
        .map_err(safe_store_error)?;
    if runs.iter().any(|run| {
        matches!(
            run.state,
            PipelineRunState::Queued
                | PipelineRunState::Claimed
                | PipelineRunState::Running
                | PipelineRunState::AwaitingApproval
        )
    }) {
        return Err(
            "retest_already_active::A verification or implementation step is already active for this plan."
                .into(),
        );
    }

    if crit.method == CriterionMethod::HumanExperience {
        return Ok(RetestRequestResult {
            accepted: false,
            action: "record_human_feedback".to_owned(),
            plan_id: submission.plan_id,
            plan_version: submission.plan_version,
            criterion_id: crit.criterion_id.clone(),
            target_step_id: None,
            message: format!(
                "Criterion '{}' requires human experience verification on the current build. Submit build-bound feedback below.",
                crit.criterion_id
            ),
        });
    }
    if crit.status == VerdictStatus::Unconfigured {
        return Err(format!(
            "test_command_unconfigured::Criterion '{}' requires a configured local test command in Project Settings before retesting.",
            crit.criterion_id
        ));
    }

    let checkout = compute_workspace_fingerprint(&submission.worktree_path).await;
    if checkout.issue.is_some() || plan_workspace_changed(&plan, &checkout) {
        return Ok(RetestRequestResult {
            accepted: false,
            action: "requires_replan".to_owned(),
            plan_id: submission.plan_id,
            plan_version: submission.plan_version,
            criterion_id: crit.criterion_id.clone(),
            target_step_id: None,
            message: format!(
                "Checkout changed since plan v{} was verified. Replan or re-approve on the updated worktree to retest '{}'.",
                submission.plan_version, crit.criterion_id
            ),
        });
    }

    let Some(target_run) = select_retest_target_run(crit.method, &runs) else {
        return Ok(RetestRequestResult {
            accepted: false,
            action: "requires_replan".to_owned(),
            plan_id: submission.plan_id,
            plan_version: submission.plan_version,
            criterion_id: crit.criterion_id.clone(),
            target_step_id: None,
            message: format!(
                "No authorized verification step run exists for '{}'. Replan and approve a verification run.",
                crit.criterion_id
            ),
        });
    };

    let requeued = store
        .recover_pipeline_run(repo_key, &target_run.id, true)
        .await
        .map_err(safe_store_error)?;
    if !requeued {
        return Ok(RetestRequestResult {
            accepted: false,
            action: "requires_replan".to_owned(),
            plan_id: submission.plan_id,
            plan_version: submission.plan_version,
            criterion_id: crit.criterion_id.clone(),
            target_step_id: Some(target_run.step_id.clone()),
            message: format!(
                "Step '{}' cannot be re-dispatched under the previous attempt; replan or re-approve to run a fresh verification check for '{}'.",
                target_run.step_id, crit.criterion_id
            ),
        });
    }

    if let Some(step) = plan.steps.iter_mut().find(|s| s.id == target_run.step_id) {
        "pending".clone_into(&mut step.state);
        step.stale = true;
    }
    plan.updated_at = Utc::now().to_rfc3339();
    let updated_json = serde_json::to_string(&plan)
        .map_err(|_| "invalid_plan::Updated plan could not be serialized.".to_owned())?;
    store
        .upsert_orchestrator_plan(
            &plan.id,
            &plan.repo_key,
            &plan.worktree_path,
            &plan.status,
            &updated_json,
            &row.created_at,
            &plan.updated_at,
        )
        .await
        .map_err(safe_store_error)?;

    Ok(RetestRequestResult {
        accepted: true,
        action: "requeued".to_owned(),
        plan_id: submission.plan_id,
        plan_version: submission.plan_version,
        criterion_id: crit.criterion_id.clone(),
        target_step_id: Some(target_run.step_id.clone()),
        message: format!(
            "Queued an authorized retry for '{}' on step '{}'.",
            crit.criterion_id, target_run.step_id
        ),
    })
}

#[tauri::command]
pub(crate) async fn inspect_agent_controlled_artifact(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    artifact_id: String,
) -> Result<ControlledArtifactInspection, String> {
    verify_project(&app, &project_path, &repo_key)?;
    inspect_controlled_artifact_core(
        &app_state.store,
        &default_vault_root(),
        &repo_key,
        &artifact_id,
    )
    .await
}

#[tauri::command]
pub(crate) async fn retest_agent_criterion(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    task_id: String,
    criterion_id: String,
) -> Result<RetestRequestResult, String> {
    verify_trusted_main_window_label(window.label())?;
    verify_project(&app, &project_path, &repo_key)?;
    if let Some(submission) = app_state
        .store
        .latest_pipeline_plan_for_task(&repo_key, &task_id)
        .await
        .map_err(safe_store_error)?
    {
        let identity = checkout_identity(
            &app,
            &project_path,
            &repo_key,
            Path::new(&submission.worktree_path),
        )
        .await?;
        if identity != submission.worktree_identity {
            return Err("worktree_changed::The task worktree has been replaced.".into());
        }
    }
    let result = retest_criterion_core(
        &app_state.store,
        &default_vault_root(),
        &repo_key,
        &task_id,
        &criterion_id,
    )
    .await?;
    if result.accepted {
        queue_changed(&app, &repo_key);
    }
    emit_change(&app, &repo_key);
    Ok(result)
}
