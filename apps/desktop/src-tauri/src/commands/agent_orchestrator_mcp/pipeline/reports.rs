//! P3-04: Delivery reports (5 native types), controlled manual export with CAS/concurrency
//! protection and read-back verification, and strictly unverified external claim import.

use std::{
    collections::{BTreeSet, HashMap},
    fmt::Write as _,
    fs::{self, OpenOptions},
    io::Write as _,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use snapshot_store::{
    LocalSnapshotStore,
    delivery_evidence::{NewDeliveryReport, StoredDeliveryReport, sha256_hex},
};
use tauri::{AppHandle, State};
use uuid::Uuid;

use super::{
    AppState,
    adapters::default_vault_root,
    adjudication::{UnifiedDeliveryVerdict, load_live_verdict_for_task},
    emit_change,
    milestones::verify_trusted_main_window_label,
    project_scope, safe_store_error, verify_project,
};
use crate::commands::agent_orchestrator_mcp::compute_workspace_fingerprint;

const MAX_EXTERNAL_IMPORT_BYTES: u64 = 4 * 1024 * 1024;

pub(crate) const VALID_REPORT_KINDS: [&str; 5] = [
    "project_overview_roadmap",
    "task_brief",
    "dev_report",
    "review_report",
    "delivery_report",
];

fn path_locks() -> &'static Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn acquire_path_lock(path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let mut guard = path_locks()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard
        .entry(path.to_path_buf())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// Detects fixed project/requirement document language from text so UI locale switching
/// never drifts report headings or SHA-256 digests.
pub(crate) fn detect_fixed_language(explicit: Option<&str>, sample_texts: &[&str]) -> String {
    if let Some(lang) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        if lang.to_ascii_lowercase().starts_with("zh") {
            return "zh-CN".to_owned();
        }
        return "en".to_owned();
    }
    let has_cjk = sample_texts.iter().any(|text| {
        text.chars().any(|ch| {
            matches!(
                ch as u32,
                0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3000..=0x303F | 0xFF00..=0xFFEF
            )
        })
    });
    if has_cjk {
        "zh-CN".to_owned()
    } else {
        "en".to_owned()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GenerateReportInput {
    pub project_path: String,
    pub repo_key: String,
    pub report_kind: String,
    pub scope_id: String,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub milestone_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportFirstChange {
    pub line: usize,
    pub expected_line: String,
    pub disk_line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportReportResult {
    pub exported: bool,
    pub conflict: bool,
    pub relative_path: String,
    pub written_digest: Option<String>,
    pub disk_digest: Option<String>,
    pub first_change: Option<ExportFirstChange>,
    pub export_version: i64,
    pub worktree_baseline_changed: bool,
    pub new_worktree_fingerprint: Option<String>,
    pub report: StoredDeliveryReport,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalEvidenceCheck {
    pub path: String,
    pub declared_sha256: Option<String>,
    pub actual_sha256: Option<String>,
    pub status: String, // "matched_unverified" | "digest_mismatch" | "missing_file" | "unsafe_path"
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportedExternalClaimResult {
    pub report: StoredDeliveryReport,
    pub status: String, // always "external_unverified"
    pub integrity_issues: Vec<String>,
    pub evidence_checks: Vec<ExternalEvidenceCheck>,
}

fn first_line_diff(expected: &str, disk: &str) -> ExportFirstChange {
    let exp_lines: Vec<&str> = expected.lines().collect();
    let disk_lines: Vec<&str> = disk.lines().collect();
    let max_len = exp_lines.len().max(disk_lines.len());
    for idx in 0..max_len {
        let e = exp_lines.get(idx).copied().unwrap_or("");
        let d = disk_lines.get(idx).copied().unwrap_or("");
        if e != d {
            return ExportFirstChange {
                line: idx + 1,
                expected_line: e.chars().take(160).collect(),
                disk_line: d.chars().take(160).collect(),
            };
        }
    }
    ExportFirstChange {
        line: 1,
        expected_line: String::new(),
        disk_line: String::new(),
    }
}

/// Validates a project-relative export path (forbids absolute paths, traversal, `.git`, NUL, symlinks).
pub(crate) fn is_allowed_document_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("md")
                || ext.eq_ignore_ascii_case("markdown")
                || ext.eq_ignore_ascii_case("txt")
        })
}

fn validate_safe_relative_export_path(
    root: &Path,
    relative_path: &str,
    require_doc_extension: bool,
) -> Result<(String, PathBuf), String> {
    let trimmed = relative_path.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("unsafe_export_path::Export path must be a non-empty relative path.".into());
    }
    let rel = Path::new(&trimmed);
    if rel.is_absolute() {
        return Err("unsafe_export_path::Export path must be relative to the project root.".into());
    }
    let mut normalized_parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.eq_ignore_ascii_case(".git") || s.is_empty() {
                    return Err("unsafe_export_path::Accessing .git is forbidden.".into());
                }
                normalized_parts.push(s.into_owned());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(
                    "unsafe_export_path::Parent traversal or root prefix is forbidden in export path."
                        .into(),
                );
            }
        }
    }
    if normalized_parts.is_empty() {
        return Err("unsafe_export_path::Export path cannot be empty.".into());
    }
    let canonical_root = root
        .canonicalize()
        .map_err(|_| "unsafe_export_path::Project root cannot be canonicalized.".to_owned())?;
    let mut cursor = canonical_root.clone();
    for (idx, part) in normalized_parts.iter().enumerate() {
        cursor.push(part);
        if let Ok(meta) = fs::symlink_metadata(&cursor) {
            if meta.file_type().is_symlink() {
                return Err(
                    "unsafe_export_symlink::Refusing to access through or onto a symbolic link."
                        .into(),
                );
            }
            if idx + 1 == normalized_parts.len() && meta.is_dir() {
                return Err("unsafe_export_path::Target path is an existing directory.".into());
            }
        }
    }
    if !cursor.starts_with(&canonical_root) {
        return Err("unsafe_export_path::Target path escapes the authorized project root.".into());
    }
    if require_doc_extension && !is_allowed_document_extension(&cursor) {
        return Err(
            "unsafe_export_type::Only Markdown or plain-text document extensions (.md, .markdown, .txt) are permitted."
                .into(),
        );
    }
    Ok((normalized_parts.join("/"), cursor))
}

fn render_verdict_section(verdict: &UnifiedDeliveryVerdict, zh: bool) -> String {
    let mut out = String::new();
    let label = |cn: &'static str, en: &'static str| if zh { cn } else { en };
    let _ = writeln!(
        out,
        "## {}",
        label("统一交付裁决", "Unified Delivery Verdict")
    );
    let _ = writeln!(
        out,
        "- {}: `{:?}`",
        label("总状态", "Overall Status"),
        verdict.overall_status
    );
    let _ = writeln!(
        out,
        "- {}: `{}`",
        label("工作区指纹", "Workspace Fingerprint"),
        verdict.current_fingerprint
    );
    if let Some(ref head) = verdict.current_head_commit {
        let _ = writeln!(out, "- {}: `{head}`", label("HEAD 提交", "HEAD Commit"));
    }
    let _ = writeln!(
        out,
        "- {}: `{}`\n",
        label("裁决摘要", "Verdict Digest"),
        verdict.verdict_digest
    );
    let _ = writeln!(
        out,
        "### {}",
        label("五维状态", "Five Verification Dimensions")
    );
    for dim in &verdict.dimensions {
        let evs = if dim.evidence_ids.is_empty() {
            "none".to_owned()
        } else {
            dim.evidence_ids.join(", ")
        };
        let _ = writeln!(
            out,
            "- `{}`: `{:?}` — {} (evidence: {evs})",
            dim.dimension, dim.status, dim.summary
        );
    }
    let _ = writeln!(
        out,
        "\n### {}",
        label("逐项验收条目", "Acceptance Criteria")
    );
    for item in &verdict.criteria {
        let ev_ids: Vec<&str> = item.evidence.iter().map(|e| e.id.as_str()).collect();
        let _ = writeln!(
            out,
            "- [{}] (`{}`, `{:?}`, build=`{}`) — {} | digest=`{}` | evidence=[{}]",
            item.criterion_id,
            item.method.as_str(),
            item.status,
            item.applicable_build.as_str(),
            item.statement,
            &item.definition_digest[..12.min(item.definition_digest.len())],
            ev_ids.join(", ")
        );
        for reason in &item.failure_reasons {
            let _ = writeln!(out, "  - {}: {reason}", label("原因", "Reason"));
        }
    }
    if !verdict.blocking_reasons.is_empty() {
        let _ = writeln!(
            out,
            "\n### {}",
            label("阻断项与未验证项", "Blocking & Unverified Items")
        );
        for reason in &verdict.blocking_reasons {
            let _ = writeln!(out, "- {reason}");
        }
    }
    out
}

/// Generates one of the 5 native delivery reports directly from `SQLite`/Git facts
/// in a fixed language and persists a new revision while pinning referenced records against LRU.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn generate_delivery_report_core(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    project_root: &Path,
    repo_key: &str,
    report_kind: &str,
    scope_id: &str,
    explicit_language: Option<&str>,
    milestone_id: Option<&str>,
) -> Result<StoredDeliveryReport, String> {
    generate_delivery_report_inner(
        store,
        vault_root,
        project_root,
        repo_key,
        report_kind,
        scope_id,
        explicit_language,
        milestone_id,
        false,
    )
    .await
}

/// Automatically generates or refreshes an in-app report on execution/review/delivery transitions
/// idempotently by content digest (never writing to the repository and never duplicating identical
/// revisions across polls or repeated notifications, while preserving all earlier revisions).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn generate_delivery_report_idempotent_core(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    project_root: &Path,
    repo_key: &str,
    report_kind: &str,
    scope_id: &str,
    explicit_language: Option<&str>,
    milestone_id: Option<&str>,
) -> Result<StoredDeliveryReport, String> {
    generate_delivery_report_inner(
        store,
        vault_root,
        project_root,
        repo_key,
        report_kind,
        scope_id,
        explicit_language,
        milestone_id,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn generate_delivery_report_inner(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    project_root: &Path,
    repo_key: &str,
    report_kind: &str,
    scope_id: &str,
    explicit_language: Option<&str>,
    milestone_id: Option<&str>,
    idempotent_by_digest: bool,
) -> Result<StoredDeliveryReport, String> {
    if !VALID_REPORT_KINDS.contains(&report_kind) {
        return Err(format!(
            "invalid_report_kind::Unsupported report kind '{report_kind}'."
        ));
    }
    let scope_clean = scope_id.trim();
    if scope_clean.is_empty() {
        return Err("missing_scope_id::Report scopeId is required.".into());
    }

    let mut evidence_ids = BTreeSet::new();
    let mut plan_ids = BTreeSet::new();
    let mut artifact_ids = BTreeSet::new();

    let verdict_opt = if report_kind == "project_overview_roadmap" {
        None
    } else {
        load_live_verdict_for_task(store, vault_root, repo_key, scope_clean)
            .await
            .ok()
            .flatten()
    };

    let task_payload = store
        .agent_task_payload(repo_key, scope_clean, true)
        .await
        .map_err(safe_store_error)?
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let task_title = task_payload
        .as_ref()
        .and_then(|v| v["title"].as_str())
        .unwrap_or(scope_clean)
        .to_owned();
    let task_goal = task_payload
        .as_ref()
        .and_then(|v| v["goal"].as_str())
        .unwrap_or("")
        .to_owned();

    let scope_info = project_scope(project_root).ok();
    let brief = if let Some(ref s) = scope_info {
        store
            .get_project_brief(&s.repository_id)
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    let brief_goal = brief.as_ref().map_or("", |b| b.goal.as_str());
    let language = detect_fixed_language(explicit_language, &[&task_title, &task_goal, brief_goal]);
    let zh = language == "zh-CN";

    if let Some(ref v) = verdict_opt {
        plan_ids.insert(v.plan_id.clone());
        for dim in &v.dimensions {
            for id in &dim.evidence_ids {
                evidence_ids.insert(id.clone());
            }
        }
        for crit in &v.criteria {
            for ev in &crit.evidence {
                evidence_ids.insert(ev.id.clone());
                for art in &ev.artifact_ids {
                    artifact_ids.insert(art.clone());
                }
            }
        }
    }

    let feedback_rows = store
        .list_product_feedback_for_task(repo_key, scope_clean, milestone_id)
        .await
        .unwrap_or_default();
    for fb in &feedback_rows {
        if let Some(ref pid) = fb.plan_id {
            plan_ids.insert(pid.clone());
        }
        if let Some(ref eid) = fb.evidence_id {
            evidence_ids.insert(eid.clone());
        }
    }

    let now_ms = Utc::now().timestamp_millis();
    let mut md = String::new();

    let title = match report_kind {
        "project_overview_roadmap" => {
            let heading = if zh {
                "项目概览与路线图报告"
            } else {
                "Project Overview & Roadmap Report"
            };
            let _ = writeln!(md, "# {heading}\n");
            if let Some(ref b) = brief {
                let _ = writeln!(md, "## {}", if zh { "项目目标" } else { "Project Goal" });
                let _ = writeln!(md, "{}\n", b.goal);
                if !b.scope_summary.trim().is_empty() {
                    let _ = writeln!(md, "## {}", if zh { "范围边界" } else { "Scope Summary" });
                    let _ = writeln!(md, "{}\n", b.scope_summary);
                }
                if !b.exclusions.trim().is_empty() {
                    let _ = writeln!(
                        md,
                        "## {}",
                        if zh {
                            "非目标排除项"
                        } else {
                            "Exclusions"
                        }
                    );
                    let _ = writeln!(md, "{}\n", b.exclusions);
                }
            }
            if let Some(ref s) = scope_info {
                let decisions = store
                    .list_project_decisions(&s.repository_id, true)
                    .await
                    .unwrap_or_default();
                let _ = writeln!(
                    md,
                    "## {}",
                    if zh {
                        "生效项目决策"
                    } else {
                        "Active Project Decisions"
                    }
                );
                if decisions.is_empty() {
                    let _ = writeln!(md, "- {}\n", if zh { "暂无已确认决策" } else { "None" });
                } else {
                    for dec in decisions.iter().take(40) {
                        let _ = writeln!(
                            md,
                            "- [{}] ({}, rev {}): {}",
                            dec.id, dec.kind, dec.revision, dec.text
                        );
                    }
                    let _ = writeln!(md);
                }
            }
            let milestones = store.list_milestones(repo_key).await.unwrap_or_default();
            let _ = writeln!(
                md,
                "## {}",
                if zh {
                    "里程碑与阶段状态"
                } else {
                    "Milestones & Roadmap"
                }
            );
            for graph in &milestones {
                let ms = &graph.milestone;
                let _ = writeln!(
                    md,
                    "- **{}** (`{}`) — status=`{}`",
                    ms.title, ms.id, graph.summary.status
                );
            }
            let plans = store
                .list_orchestrator_plans(Some(repo_key))
                .await
                .unwrap_or_default();
            for p in plans.iter().take(20) {
                plan_ids.insert(p.id.clone());
            }
            format!("{heading}: {repo_key}")
        }
        "task_brief" => {
            let heading = if zh { "任务简报" } else { "Task Brief" };
            let _ = writeln!(md, "# {heading}: {task_title}\n");
            let _ = writeln!(md, "- Task ID: `{scope_clean}`");
            let _ = writeln!(md, "- {}: {task_goal}\n", if zh { "目标" } else { "Goal" });
            let frozen = store
                .list_acceptance_criteria_for_task(repo_key, scope_clean, None)
                .await
                .unwrap_or_default();
            let _ = writeln!(
                md,
                "## {}",
                if zh {
                    "冻结验收规则"
                } else {
                    "Frozen Acceptance Rules"
                }
            );
            if frozen.is_empty() {
                let _ = writeln!(
                    md,
                    "- {}\n",
                    if zh {
                        "尚未冻结验收规则"
                    } else {
                        "No frozen acceptance criteria recorded yet."
                    }
                );
            } else {
                for rule in &frozen {
                    plan_ids.insert(rule.plan_id.clone());
                    let _ = writeln!(
                        md,
                        "- [{}] (`{}`, owner=`{}`, build=`{}`, digest=`{}`): {}",
                        rule.criterion_id,
                        rule.method,
                        rule.owner,
                        rule.applicable_build,
                        &rule.definition_digest[..12.min(rule.definition_digest.len())],
                        rule.statement
                    );
                }
            }
            format!("{heading}: {task_title}")
        }
        "dev_report" => {
            let heading = if zh {
                "开发实现报告"
            } else {
                "Development Report"
            };
            let _ = writeln!(md, "# {heading}: {task_title}\n");
            if let Some(ref v) = verdict_opt {
                let _ = writeln!(md, "{}", render_verdict_section(v, zh));
            }
            let evs = store
                .list_verification_evidence_for_task(repo_key, scope_clean)
                .await
                .unwrap_or_default();
            let _ = writeln!(
                md,
                "## {}",
                if zh {
                    "原生执行证据索引"
                } else {
                    "Native Execution Evidence Index"
                }
            );
            for ev in evs.iter().take(40) {
                evidence_ids.insert(ev.id.clone());
                let _ = writeln!(
                    md,
                    "- `{}` (`{}`, `{}`, role=`{}`): {}",
                    ev.id, ev.evidence_type, ev.status, ev.origin_role, ev.summary
                );
            }
            format!("{heading}: {task_title}")
        }
        "review_report" => {
            let heading = if zh {
                "独立审查报告"
            } else {
                "Independent Review Report"
            };
            let _ = writeln!(md, "# {heading}: {task_title}\n");
            if let Some(ref v) = verdict_opt {
                let _ = writeln!(md, "{}", render_verdict_section(v, zh));
            } else {
                let _ = writeln!(
                    md,
                    "- {}\n",
                    if zh {
                        "暂无已批准交付记录，无法判定通过。"
                    } else {
                        "No approved delivery record found; cannot mark passed."
                    }
                );
            }
            format!("{heading}: {task_title}")
        }
        _ => {
            // delivery_report
            let heading = if zh {
                "最终交付报告"
            } else {
                "Delivery Report"
            };
            let _ = writeln!(md, "# {heading}: {task_title}\n");
            if let Some(ref v) = verdict_opt {
                let _ = writeln!(md, "{}", render_verdict_section(v, zh));
            } else {
                let _ = writeln!(
                    md,
                    "- {}\n",
                    if zh {
                        "尚无有效交付裁决记录。"
                    } else {
                        "No active delivery verdict found."
                    }
                );
            }
            if !feedback_rows.is_empty() {
                let _ = writeln!(
                    md,
                    "\n## {}",
                    if zh {
                        "构建绑定用户体验历史"
                    } else {
                        "Build-Bound Experience Feedback History"
                    }
                );
                for fb in &feedback_rows {
                    let _ = writeln!(
                        md,
                        "- `{}` build=`{}` (digest=`{}`) aspect=`{}` verdict=`{}` preserve=`{}` — {}",
                        fb.id,
                        fb.build_id,
                        &fb.build_digest[..12.min(fb.build_digest.len())],
                        fb.aspect,
                        fb.verdict,
                        fb.preserve_behavior,
                        fb.note
                    );
                }
            }
            format!("{heading}: {task_title}")
        }
    };

    let metadata = json!({
        "schemaVersion": 1,
        "reportKind": report_kind,
        "scopeId": scope_clean,
        "language": language,
        "verdictDigest": verdict_opt.as_ref().map(|v| v.verdict_digest.clone()),
        "overallStatus": verdict_opt.as_ref().map(|v| v.overall_status),
        "headCommit": verdict_opt.as_ref().and_then(|v| v.current_head_commit.clone()),
        "fingerprint": verdict_opt.as_ref().map(|v| v.current_fingerprint.clone()),
        "evidenceIds": evidence_ids.iter().cloned().collect::<Vec<_>>(),
        "referencedPlanIds": plan_ids.iter().cloned().collect::<Vec<_>>(),
        "referencedArtifactIds": artifact_ids.iter().cloned().collect::<Vec<_>>(),
    });

    let content_digest = sha256_hex(&md);
    if idempotent_by_digest {
        let existing = store
            .list_delivery_reports(repo_key, Some(scope_clean), Some(report_kind), false)
            .await
            .unwrap_or_default();
        if let Some(latest) = existing.into_iter().find(|r| {
            r.source_origin == "native_generated"
                && r.content_digest == content_digest
                && r.language == language
        }) {
            return Ok(latest);
        }
    }

    store
        .create_delivery_report(&NewDeliveryReport {
            id: format!("rep_{}", Uuid::new_v4().simple()),
            repo_key: repo_key.to_owned(),
            report_kind: report_kind.to_owned(),
            scope_id: scope_clean.to_owned(),
            title,
            language,
            content_markdown: md,
            metadata_json: metadata.to_string(),
            evidence_ids: evidence_ids.into_iter().collect(),
            referenced_plan_ids: plan_ids.into_iter().collect(),
            referenced_artifact_ids: artifact_ids.into_iter().collect(),
            source_origin: "native_generated".to_owned(),
            created_at_ms: now_ms,
        })
        .await
        .map_err(safe_store_error)
}

/// Controlled manual export of a persisted report with per-path mutex serialization,
/// strict atomic no-clobber (`create_new(true)`), idempotent same-content recognition,
/// diff reporting on conflict (NEVER allowing caller-supplied digests to overwrite user edits),
/// read-back SHA-256 verification, and explicit worktree baseline detection.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) async fn export_delivery_report_core(
    store: &LocalSnapshotStore,
    project_root: &Path,
    repo_key: &str,
    report_id: &str,
    relative_path: &str,
    _expected_disk_digest: Option<&str>,
    as_revisioned_path: bool,
    active_worktree_path: Option<&Path>,
) -> Result<ExportReportResult, String> {
    let report = store
        .get_delivery_report(repo_key, report_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "report_not_found::Delivery report not found in this project.".to_owned())?;

    let body = &report.content_markdown;
    if body.len() as u64 > MAX_EXTERNAL_IMPORT_BYTES {
        return Err(
            "export_too_large::Report content exceeds controlled 4 MiB export limit.".into(),
        );
    }
    let body_digest = sha256_hex(body);

    let effective_rel = if as_revisioned_path {
        let p = Path::new(relative_path.trim());
        let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("report");
        let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("md");
        let parent_prefix = match p.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => {
                format!("{}/", parent.to_string_lossy().replace('\\', "/"))
            }
            _ => String::new(),
        };
        let mut chosen = format!("{parent_prefix}{stem}.r{}.{ext}", report.revision);
        for suffix in 0usize..32 {
            let candidate = if suffix == 0 {
                format!("{parent_prefix}{stem}.r{}.{ext}", report.revision)
            } else {
                format!("{parent_prefix}{stem}.r{}.{suffix}.{ext}", report.revision)
            };
            let (_, cand_path) =
                validate_safe_relative_export_path(project_root, &candidate, true)?;
            match fs::symlink_metadata(&cand_path) {
                Err(_) => {
                    chosen = candidate;
                    break;
                }
                Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {
                    if let Ok(existing) = fs::read_to_string(&cand_path)
                        && sha256_hex(&existing) == body_digest
                    {
                        chosen = candidate;
                        break;
                    }
                }
                Ok(_) => {}
            }
        }
        chosen
    } else {
        relative_path.trim().to_owned()
    };

    let (clean_rel, target_path) =
        validate_safe_relative_export_path(project_root, &effective_rel, true)?;
    let path_lock = acquire_path_lock(&target_path);
    let _guard = path_lock.lock().await;

    let mut already_identical = false;
    // Strict no-clobber check: NEVER overwrite an existing file with different content,
    // regardless of any caller-supplied digest.
    if let Ok(meta) = fs::symlink_metadata(&target_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(
                "unsafe_export_symlink::Target export path is a symlink or directory.".into(),
            );
        }
        if meta.len() > MAX_EXTERNAL_IMPORT_BYTES {
            return Err(
                "export_existing_too_large::Existing file exceeds 4 MiB inspection limit.".into(),
            );
        }
        let disk_content = fs::read_to_string(&target_path)
            .map_err(|err| format!("export_read_failed::Unable to read existing file: {err}"))?;
        let disk_digest = sha256_hex(&disk_content);
        if disk_digest != body_digest {
            return Ok(ExportReportResult {
                exported: false,
                conflict: true,
                relative_path: clean_rel,
                written_digest: None,
                disk_digest: Some(disk_digest),
                first_change: Some(first_line_diff(body, &disk_content)),
                export_version: report.export_version,
                worktree_baseline_changed: false,
                new_worktree_fingerprint: None,
                report,
            });
        }
        already_identical = true;
    }

    if !already_identical {
        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                format!("export_io_failed::Failed to create parent directories: {err}")
            })?;
        }
        // Re-validate no symlink was introduced before atomic create_new write.
        let (_, revalidated_path) =
            validate_safe_relative_export_path(project_root, &clean_rel, true)?;
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&revalidated_path)
        {
            Ok(mut f) => {
                f.write_all(body.as_bytes())
                    .and_then(|()| f.sync_all())
                    .map_err(|err| {
                        let _ = fs::remove_file(&revalidated_path);
                        format!("export_io_failed::Unable to write exported report: {err}")
                    })?;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                let meta = fs::symlink_metadata(&revalidated_path).map_err(|e| {
                    format!("export_read_failed::Unable to inspect concurrent file: {e}")
                })?;
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(
                        "unsafe_export_symlink::Concurrent path became a symlink or directory."
                            .into(),
                    );
                }
                let disk_content = fs::read_to_string(&revalidated_path).map_err(|e| {
                    format!("export_read_failed::Unable to read concurrent file: {e}")
                })?;
                let disk_digest = sha256_hex(&disk_content);
                if disk_digest != body_digest {
                    return Ok(ExportReportResult {
                        exported: false,
                        conflict: true,
                        relative_path: clean_rel,
                        written_digest: None,
                        disk_digest: Some(disk_digest),
                        first_change: Some(first_line_diff(body, &disk_content)),
                        export_version: report.export_version,
                        worktree_baseline_changed: false,
                        new_worktree_fingerprint: None,
                        report,
                    });
                }
            }
            Err(err) => {
                return Err(format!(
                    "export_io_failed::Unable to create exported report atomically: {err}"
                ));
            }
        }
    }

    // Read-back verification after atomic no-clobber publish
    let read_back = fs::read_to_string(&target_path).map_err(|err| {
        format!("export_readback_failed::Unable to read back exported file: {err}")
    })?;
    let read_back_digest = sha256_hex(&read_back);
    if read_back_digest != body_digest {
        return Err(
            "export_readback_mismatch::Exported file digest did not match after read-back.".into(),
        );
    }

    let updated = store
        .record_delivery_report_export(
            repo_key,
            report_id,
            &clean_rel,
            &read_back_digest,
            Utc::now().timestamp_millis(),
        )
        .await
        .map_err(safe_store_error)?;

    // Check if export landed inside an active task worktree and report baseline change explicitly.
    let mut worktree_baseline_changed = false;
    let mut new_worktree_fingerprint = None;
    if let Some(wt) = active_worktree_path
        && let Ok(canon_wt) = wt.canonicalize()
        && target_path.starts_with(&canon_wt)
    {
        let fp = compute_workspace_fingerprint(&wt.to_string_lossy()).await;
        worktree_baseline_changed = true;
        new_worktree_fingerprint = Some(fp.fingerprint);
    }

    Ok(ExportReportResult {
        exported: true,
        conflict: false,
        relative_path: clean_rel,
        written_digest: Some(read_back_digest.clone()),
        disk_digest: Some(read_back_digest),
        first_change: None,
        export_version: updated.export_version,
        worktree_baseline_changed,
        new_worktree_fingerprint,
        report: updated,
    })
}

fn parse_claimed_evidence_refs(markdown: &str) -> Vec<(String, Option<String>)> {
    let mut refs = Vec::new();
    // Support JSON front-matter or markdown lines like `EVIDENCE_FILE: path sha256=<hex>`
    for line in markdown.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("EVIDENCE_FILE:") {
            let parts: Vec<&str> = rest.split_whitespace().collect();
            if let Some(path) = parts.first() {
                let declared = parts
                    .iter()
                    .find_map(|p| p.strip_prefix("sha256="))
                    .map(str::to_ascii_lowercase);
                refs.push(((*path).to_owned(), declared));
            }
        }
    }
    refs
}

/// Imports an external report/claim file as strictly `external_unverified`.
/// Never runs commands, never writes passing verification evidence, and checks referenced
/// local files and declared SHA-256 digests for tampering or swaps.
#[allow(clippy::too_many_lines)]
pub(crate) async fn import_external_delivery_claim_core(
    store: &LocalSnapshotStore,
    project_root: &Path,
    repo_key: &str,
    scope_id: &str,
    relative_path: &str,
    declared_evidence_files: &[(String, Option<String>)],
) -> Result<ImportedExternalClaimResult, String> {
    let (clean_rel, target_path) =
        validate_safe_relative_export_path(project_root, relative_path, true)?;
    let meta = fs::symlink_metadata(&target_path)
        .map_err(|_| "import_missing_file::External report file does not exist.".to_owned())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(
            "import_unsafe_file::External report must be a regular non-symlink file.".into(),
        );
    }
    if meta.len() > MAX_EXTERNAL_IMPORT_BYTES {
        return Err("import_too_large::External report exceeds 4 MiB limit.".into());
    }
    let content = fs::read_to_string(&target_path)
        .map_err(|_| "import_invalid_utf8::External report must be valid UTF-8 text.".to_owned())?;

    let mut all_refs = parse_claimed_evidence_refs(&content);
    all_refs.extend(declared_evidence_files.iter().cloned());

    let mut evidence_checks = Vec::new();
    let mut integrity_issues = Vec::new();
    for (ref_path, declared_sha) in all_refs {
        match validate_safe_relative_export_path(project_root, &ref_path, false) {
            Err(err) => {
                integrity_issues.push(format!(
                    "Unsafe referenced evidence path '{ref_path}': {err}"
                ));
                evidence_checks.push(ExternalEvidenceCheck {
                    path: ref_path,
                    declared_sha256: declared_sha,
                    actual_sha256: None,
                    status: "unsafe_path".into(),
                    detail: err,
                });
            }
            Ok((verified_ref_path, abs_ref)) => match fs::symlink_metadata(&abs_ref) {
                Err(_) => {
                    let detail =
                        format!("Referenced evidence file '{verified_ref_path}' is missing.");
                    integrity_issues.push(detail.clone());
                    evidence_checks.push(ExternalEvidenceCheck {
                        path: verified_ref_path,
                        declared_sha256: declared_sha,
                        actual_sha256: None,
                        status: "missing_file".into(),
                        detail,
                    });
                }
                Ok(ref_meta) if ref_meta.file_type().is_symlink() || !ref_meta.is_file() => {
                    let detail = format!(
                        "Referenced evidence path '{verified_ref_path}' is a symlink or directory."
                    );
                    integrity_issues.push(detail.clone());
                    evidence_checks.push(ExternalEvidenceCheck {
                        path: verified_ref_path,
                        declared_sha256: declared_sha,
                        actual_sha256: None,
                        status: "unsafe_path".into(),
                        detail,
                    });
                }
                Ok(ref_meta) if ref_meta.len() > MAX_EXTERNAL_IMPORT_BYTES => {
                    let detail = format!(
                        "Referenced evidence file '{verified_ref_path}' exceeds 4 MiB import limit."
                    );
                    integrity_issues.push(detail.clone());
                    evidence_checks.push(ExternalEvidenceCheck {
                        path: verified_ref_path,
                        declared_sha256: declared_sha,
                        actual_sha256: None,
                        status: "unsafe_path".into(),
                        detail,
                    });
                }
                Ok(_) => match fs::read(&abs_ref) {
                    Err(_) => {
                        let detail = format!(
                            "Referenced evidence file '{verified_ref_path}' is unreadable."
                        );
                        integrity_issues.push(detail.clone());
                        evidence_checks.push(ExternalEvidenceCheck {
                            path: verified_ref_path,
                            declared_sha256: declared_sha,
                            actual_sha256: None,
                            status: "missing_file".into(),
                            detail,
                        });
                    }
                    Ok(bytes) => {
                        let actual = format!("{:x}", Sha256::digest(&bytes));
                        if let Some(ref expected) = declared_sha
                            && !expected.eq_ignore_ascii_case(&actual)
                        {
                            let detail = format!(
                                "Digest mismatch for '{verified_ref_path}': declared '{expected}', actual '{actual}'."
                            );
                            integrity_issues.push(detail.clone());
                            evidence_checks.push(ExternalEvidenceCheck {
                                path: verified_ref_path,
                                declared_sha256: declared_sha,
                                actual_sha256: Some(actual),
                                status: "digest_mismatch".into(),
                                detail,
                            });
                        } else {
                            evidence_checks.push(ExternalEvidenceCheck {
                                path: verified_ref_path,
                                declared_sha256: declared_sha,
                                actual_sha256: Some(actual),
                                status: "matched_unverified".into(),
                                detail: "File exists and digest matches declaration, but remains external_unverified until natively verified.".into(),
                            });
                        }
                    }
                },
            },
        }
    }

    let language = detect_fixed_language(None, &[&content]);
    let metadata = json!({
        "schemaVersion": 1,
        "reportKind": "external_claim",
        "sourceOrigin": "external_imported",
        "importedRelativePath": clean_rel,
        "verificationStatus": "external_unverified",
        "integrityIssues": integrity_issues,
        "evidenceChecks": evidence_checks,
    });

    let report = store
        .create_delivery_report(&NewDeliveryReport {
            id: format!("rep_{}", Uuid::new_v4().simple()),
            repo_key: repo_key.to_owned(),
            report_kind: "external_claim".to_owned(),
            scope_id: scope_id.trim().to_owned(),
            title: format!("External Claim: {clean_rel}"),
            language,
            content_markdown: content,
            metadata_json: metadata.to_string(),
            evidence_ids: Vec::new(),
            referenced_plan_ids: Vec::new(),
            referenced_artifact_ids: Vec::new(),
            source_origin: "external_imported".to_owned(),
            created_at_ms: Utc::now().timestamp_millis(),
        })
        .await
        .map_err(safe_store_error)?;

    Ok(ImportedExternalClaimResult {
        report,
        status: "external_unverified".to_owned(),
        integrity_issues,
        evidence_checks,
    })
}

#[tauri::command]
pub(crate) async fn generate_agent_delivery_report(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    input: GenerateReportInput,
) -> Result<StoredDeliveryReport, String> {
    verify_trusted_main_window_label(window.label())?;
    let root = verify_project(&app, &input.project_path, &input.repo_key)?;
    let report = generate_delivery_report_core(
        &app_state.store,
        &default_vault_root(),
        &root,
        &input.repo_key,
        &input.report_kind,
        &input.scope_id,
        input.language.as_deref(),
        input.milestone_id.as_deref(),
    )
    .await?;
    emit_change(&app, &input.repo_key);
    Ok(report)
}

#[tauri::command]
pub(crate) async fn list_agent_delivery_reports(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    scope_id: Option<String>,
    report_kind: Option<String>,
    include_archived: Option<bool>,
) -> Result<Vec<StoredDeliveryReport>, String> {
    verify_project(&app, &project_path, &repo_key)?;
    app_state
        .store
        .list_delivery_reports(
            &repo_key,
            scope_id.as_deref(),
            report_kind.as_deref(),
            include_archived.unwrap_or(false),
        )
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn archive_agent_delivery_report(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    report_id: String,
    archived: bool,
) -> Result<bool, String> {
    verify_trusted_main_window_label(window.label())?;
    verify_project(&app, &project_path, &repo_key)?;
    let changed = app_state
        .store
        .set_delivery_report_archived(&repo_key, &report_id, archived)
        .await
        .map_err(safe_store_error)?;
    if changed {
        emit_change(&app, &repo_key);
    }
    Ok(changed)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn export_agent_delivery_report(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    report_id: String,
    relative_path: String,
    expected_disk_digest: Option<String>,
    as_revisioned_path: Option<bool>,
    active_worktree_path: Option<String>,
) -> Result<ExportReportResult, String> {
    verify_trusted_main_window_label(window.label())?;
    let root = verify_project(&app, &project_path, &repo_key)?;
    // Never blindly trust client-provided active_worktree_path: resolve the managed task checkout from SQLite.
    let _ = active_worktree_path;
    let managed_worktree = if let Ok(Some(rep)) = app_state
        .store
        .get_delivery_report(&repo_key, &report_id)
        .await
        && let Ok(Some(sub)) = app_state
            .store
            .latest_pipeline_plan_for_task(&repo_key, &rep.scope_id)
            .await
    {
        Some(PathBuf::from(sub.worktree_path))
    } else {
        None
    };
    let result = export_delivery_report_core(
        &app_state.store,
        &root,
        &repo_key,
        &report_id,
        &relative_path,
        expected_disk_digest.as_deref(),
        as_revisioned_path.unwrap_or(false),
        managed_worktree.as_deref(),
    )
    .await?;
    if result.exported {
        emit_change(&app, &repo_key);
    }
    Ok(result)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalEvidenceDeclaration {
    pub path: String,
    #[serde(default)]
    pub sha256: Option<String>,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn import_external_delivery_claim(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    scope_id: String,
    relative_path: String,
    declared_evidence_files: Option<Vec<ExternalEvidenceDeclaration>>,
) -> Result<ImportedExternalClaimResult, String> {
    verify_trusted_main_window_label(window.label())?;
    let root = verify_project(&app, &project_path, &repo_key)?;
    let pairs: Vec<(String, Option<String>)> = declared_evidence_files
        .unwrap_or_default()
        .into_iter()
        .map(|item| (item.path, item.sha256))
        .collect();
    let result = import_external_delivery_claim_core(
        &app_state.store,
        &root,
        &repo_key,
        &scope_id,
        &relative_path,
        &pairs,
    )
    .await?;
    emit_change(&app, &repo_key);
    Ok(result)
}
