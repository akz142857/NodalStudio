import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { Translate } from "../../i18n/messages";
import {
  archiveAgentDeliveryReport,
  canonicalTaskBuildId,
  exportAgentDeliveryReport,
  generateAgentDeliveryReport,
  importExternalDeliveryClaim,
  inspectAgentControlledArtifact,
  listAgentDeliveryReports,
  listAgentProductFeedback,
  recordAgentProductFeedback,
  retestAgentCriterion,
  splitFeedbackAspects,
  type ControlledArtifactInspection,
  type DeliveryReportKind,
  type ExportReportResult,
  type FeedbackVerdict,
  type ImportedExternalClaimResult,
  type ProductFeedbackAspectInput,
  type RetestRequestResult,
  type StoredDeliveryReport,
  type StoredProductFeedback,
  type UnifiedDeliveryVerdict,
} from "../../platform/delivery-evidence";
import { ActionIcon } from "../ActionIcon";
import { LeadRecoveryStrip } from "./LeadRecoveryStrip";
import { buildDeviceUnavailableScenario } from "./lead-error-recovery";
import {
  isDeliveryReportCurrent,
  selectPrimaryDeliveryReport,
} from "./delivery-report-freshness";
import "./delivery-evidence.css";

const REPORT_KINDS: readonly DeliveryReportKind[] = [
  "delivery_report",
  "review_report",
  "dev_report",
  "task_brief",
  "project_overview_roadmap",
];

function dimensionLabel(dimension: string, t: Translate): string {
  switch (dimension) {
    case "implementation":
      return t("deliveryEvidence.dimension.implementation");
    case "independent_review":
      return t("deliveryEvidence.dimension.independent_review");
    case "project_tests":
      return t("deliveryEvidence.dimension.project_tests");
    case "runtime_verification":
      return t("deliveryEvidence.dimension.runtime_verification");
    case "human_experience":
      return t("deliveryEvidence.dimension.human_experience");
    default:
      return dimension;
  }
}

function feedbackVerdictLabel(verdict: string, t: Translate): string {
  switch (verdict) {
    case "accepted":
      return t("deliveryEvidence.feedback.accepted");
    case "needs_adjustment":
      return t("deliveryEvidence.feedback.needs_adjustment");
    case "not_tested":
      return t("deliveryEvidence.feedback.not_tested");
    default:
      return verdict;
  }
}

export interface DeliveryEvidencePanelProps {
  projectPath: string;
  repoKey: string;
  taskId: string;
  milestoneId?: string | null;
  verdict?: UnifiedDeliveryVerdict | null;
  buildId?: string | null;
  buildDigest?: string | null;
  headCommit?: string | null;
  activeWorktreePath?: string | null;
  onOpenCodeDiff?: (path: string, view: "local" | "branch") => void;
  onOpenDocsSource?: () => void;
  onChanged?: () => void;
}

export function DeliveryEvidencePanel(props: DeliveryEvidencePanelProps) {
  const contextKey = `${props.projectPath}\0${props.repoKey}\0${props.taskId}\0${props.milestoneId ?? ""}\0${props.verdict?.planId ?? ""}\0${props.verdict?.planVersion ?? ""}`;
  return <DeliveryEvidencePanelInner key={contextKey} {...props} />;
}

function DeliveryEvidencePanelInner({
  projectPath,
  repoKey,
  taskId,
  milestoneId = null,
  verdict,
  buildId,
  buildDigest,
  headCommit = null,
  activeWorktreePath = null,
  onOpenCodeDiff,
  onOpenDocsSource,
  onChanged,
}: DeliveryEvidencePanelProps) {
  const { t } = useI18n();

  const [reports, setReports] = useState<StoredDeliveryReport[]>([]);
  const [feedbackHistory, setFeedbackHistory] = useState<StoredProductFeedback[]>([]);
  const [reportsError, setReportsError] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [retestNotice, setRetestNotice] = useState<RetestRequestResult | null>(null);
  const [inspectedArtifact, setInspectedArtifact] = useState<ControlledArtifactInspection | null>(
    null,
  );
  const [artifactError, setArtifactError] = useState<string | null>(null);

  const [reportKind, setReportKind] = useState<DeliveryReportKind>("delivery_report");
  const [reportLanguage, setReportLanguage] = useState<"" | "zh-CN" | "en">("");
  const [exportTargetId, setExportTargetId] = useState<string | null>(null);
  const [exportPath, setExportPath] = useState(`docs/delivery/${taskId}-report.md`);
  const [asRevisionedPath, setAsRevisionedPath] = useState(true);
  const [lastExport, setLastExport] = useState<ExportReportResult | null>(null);

  const [importPath, setImportPath] = useState("");
  const [lastImport, setLastImport] = useState<ImportedExternalClaimResult | null>(null);

  const [feedbackNote, setFeedbackNote] = useState("");
  const [feedbackCriterionId, setFeedbackCriterionId] = useState("");
  const [feedbackVerdict, setFeedbackVerdict] = useState<FeedbackVerdict>("accepted");
  const [preserveBehavior, setPreserveBehavior] = useState(false);
  const [createDefectTodo, setCreateDefectTodo] = useState(true);
  const [splitMode, setSplitMode] = useState(false);
  const [showDeviceGuide, setShowDeviceGuide] = useState(false);
  const [expandedReportId, setExpandedReportId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const feedbackInputRef = useRef<HTMLTextAreaElement>(null);
  const reportsSectionRef = useRef<HTMLDivElement>(null);

  const effectiveBuildDigest = buildDigest || verdict?.currentFingerprint || "";
  const effectiveBuildId = milestoneId
    ? buildId || effectiveBuildDigest
    : verdict && effectiveBuildDigest
      ? canonicalTaskBuildId(verdict.planId, verdict.planVersion, effectiveBuildDigest)
      : buildId || effectiveBuildDigest;
  const effectiveHead = headCommit ?? verdict?.currentHeadCommit ?? null;

  const selectedCriterionDigest = useMemo(() => {
    if (!feedbackCriterionId) return null;
    return (
      verdict?.criteria.find((c) => c.criterionId === feedbackCriterionId)?.definitionDigest ??
      null
    );
  }, [verdict, feedbackCriterionId]);

  const refreshData = useCallback(async () => {
    if (!projectPath || !repoKey || !taskId) return;
    const seq = ++requestSeqRef.current;
    const [reportsRes, feedbackRes] = await Promise.allSettled([
      listAgentDeliveryReports(projectPath, repoKey, { includeArchived: true }),
      listAgentProductFeedback(projectPath, repoKey, taskId, milestoneId),
    ]);
    if (!mountedRef.current || requestSeqRef.current !== seq) return;
    if (reportsRes.status === "fulfilled") {
      setReports(
        reportsRes.value.filter(
          (rep) => rep.scopeId === taskId || rep.reportKind === "project_overview_roadmap",
        ),
      );
      setReportsError(null);
    } else {
      setReportsError(String(reportsRes.reason));
    }
    if (feedbackRes.status === "fulfilled") {
      setFeedbackHistory(feedbackRes.value);
      setFeedbackError(null);
    } else {
      setFeedbackError(String(feedbackRes.reason));
    }
  }, [projectPath, repoKey, taskId, milestoneId]);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    const seq = ++requestSeqRef.current;
    void (async () => {
      if (!projectPath || !repoKey || !taskId) return;
      const [reportsRes, feedbackRes] = await Promise.allSettled([
        listAgentDeliveryReports(projectPath, repoKey, { includeArchived: true }),
        listAgentProductFeedback(projectPath, repoKey, taskId, milestoneId),
      ]);
      if (!active || requestSeqRef.current !== seq) return;
      if (reportsRes.status === "fulfilled") {
        setReports(
          reportsRes.value.filter(
            (rep) => rep.scopeId === taskId || rep.reportKind === "project_overview_roadmap",
          ),
        );
        setReportsError(null);
      } else {
        setReportsError(String(reportsRes.reason));
      }
      if (feedbackRes.status === "fulfilled") {
        setFeedbackHistory(feedbackRes.value);
        setFeedbackError(null);
      } else {
        setFeedbackError(String(feedbackRes.reason));
      }
    })();
    return () => {
      active = false;
      mountedRef.current = false;
    };
  }, [projectPath, repoKey, taskId, milestoneId]);

  const previewSplitItems = useMemo<ProductFeedbackAspectInput[]>(() => {
    if (!splitMode || !feedbackNote.trim()) return [];
    return splitFeedbackAspects(
      feedbackNote,
      feedbackVerdict,
      feedbackCriterionId || null,
      selectedCriterionDigest,
    );
  }, [splitMode, feedbackNote, feedbackVerdict, feedbackCriterionId, selectedCriterionDigest]);

  const handleInspectArtifact = async (artifactId: string) => {
    setBusyAction(`artifact:${artifactId}`);
    setArtifactError(null);
    try {
      const inspected = await inspectAgentControlledArtifact(projectPath, repoKey, artifactId);
      if (!mountedRef.current) return;
      setInspectedArtifact(inspected);
    } catch (error) {
      if (!mountedRef.current) return;
      setInspectedArtifact(null);
      setArtifactError(String(error));
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleRetest = async (criterionId: string) => {
    setBusyAction(`retest:${criterionId}`);
    setActionError(null);
    setRetestNotice(null);
    try {
      const res = await retestAgentCriterion(projectPath, repoKey, taskId, criterionId);
      if (!mountedRef.current) return;
      setRetestNotice(res);
      if (res.action === "record_human_feedback") {
        setFeedbackCriterionId(criterionId);
      }
      if (res.accepted) {
        onChanged?.();
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(String(error));
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleGenerateReport = async () => {
    setBusyAction("generate");
    setActionError(null);
    try {
      await generateAgentDeliveryReport({
        projectPath,
        repoKey,
        reportKind,
        scopeId: reportKind === "project_overview_roadmap" ? repoKey : taskId,
        language: reportLanguage || null,
        milestoneId,
      });
      if (!mountedRef.current) return;
      await refreshData();
      onChanged?.();
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(String(error));
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleArchiveReport = async (reportId: string, archived: boolean) => {
    setBusyAction(`archive:${reportId}`);
    setActionError(null);
    try {
      await archiveAgentDeliveryReport(projectPath, repoKey, reportId, archived);
      if (!mountedRef.current) return;
      await refreshData();
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(String(error));
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleExportReport = async (reportId: string) => {
    setBusyAction(`export:${reportId}`);
    setActionError(null);
    try {
      const result = await exportAgentDeliveryReport({
        projectPath,
        repoKey,
        reportId,
        relativePath: exportPath,
        asRevisionedPath,
        activeWorktreePath,
      });
      if (!mountedRef.current) return;
      setLastExport(result);
      await refreshData();
      onChanged?.();
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(String(error));
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleImportExternal = async () => {
    if (!importPath.trim()) return;
    setBusyAction("import");
    setActionError(null);
    try {
      const result = await importExternalDeliveryClaim({
        projectPath,
        repoKey,
        scopeId: taskId,
        relativePath: importPath.trim(),
      });
      if (!mountedRef.current) return;
      setLastImport(result);
      setImportPath("");
      await refreshData();
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(String(error));
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleSubmitFeedback = async () => {
    if (!feedbackNote.trim() || !effectiveBuildDigest) return;
    setBusyAction("feedback");
    setActionError(null);
    try {
      const items: ProductFeedbackAspectInput[] =
        splitMode && previewSplitItems.length > 0
          ? previewSplitItems
          : [
              {
                criterionId: feedbackCriterionId || null,
                criterionDigest: selectedCriterionDigest,
                aspect: feedbackCriterionId || "overall",
                verdict: feedbackVerdict,
                note: feedbackNote.trim(),
                preserveBehavior: feedbackVerdict === "accepted" && preserveBehavior,
                createDefectTodo: feedbackVerdict === "needs_adjustment" && createDefectTodo,
              },
            ];
      await recordAgentProductFeedback({
        projectPath,
        repoKey,
        taskId,
        taskRevision: verdict?.taskRevision ?? null,
        planId: verdict?.planId ?? null,
        planVersion: verdict?.planVersion ?? null,
        milestoneId,
        buildId: effectiveBuildId,
        buildDigest: effectiveBuildDigest,
        headCommit: effectiveHead,
        items,
      });
      if (!mountedRef.current) return;
      setFeedbackNote("");
      await refreshData();
      onChanged?.();
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(String(error));
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const freshnessCtx = useMemo(
    () => ({
      repoKey,
      taskId,
      verdict,
      buildDigest: effectiveBuildDigest || null,
      headCommit: effectiveHead,
    }),
    [effectiveBuildDigest, effectiveHead, repoKey, taskId, verdict],
  );

  const isReportCurrentBuild = useCallback(
    (rep: StoredDeliveryReport): boolean => isDeliveryReportCurrent(rep, freshnessCtx),
    [freshnessCtx],
  );

  const primaryReport = useMemo(
    () => selectPrimaryDeliveryReport(reports, freshnessCtx),
    [reports, freshnessCtx],
  );

  const primaryReportHistorical = Boolean(primaryReport && !isReportCurrentBuild(primaryReport));

  return (
    <section className="delivery-evidence-panel" aria-label={t("deliveryEvidence.title")}>
      {actionError && (
        <p role="alert" className="delivery-warning-banner">
          {actionError}
        </p>
      )}

      {verdict && (
        <div className="delivery-evidence-card">
          <header className="delivery-evidence-header">
            <strong>{t("deliveryEvidence.unifiedVerdict")}</strong>
            <span className="delivery-status-chip" data-status={verdict.overallStatus}>
              {t(`deliveryEvidence.status.${verdict.overallStatus}`)}
            </span>
          </header>

          {verdict.legacyRecordNeedsReverification && (
            <p className="delivery-warning-banner" role="alert">
              {t("deliveryEvidence.legacyNeedsReverification")}
            </p>
          )}

          {(onOpenDocsSource || (activeWorktreePath && onOpenCodeDiff) || primaryReport) && (
            <div className="lead-trace-links" aria-label={t("leadUx.trace.linksHeading")}>
              {onOpenDocsSource && (
                <Button size="small" variant="ghost" onClick={onOpenDocsSource}>
                  <ActionIcon name="documents" />
                  {t("leadUx.trace.openOriginalScope")}
                </Button>
              )}
              {activeWorktreePath && onOpenCodeDiff && (
                <Button
                  size="small"
                  variant="ghost"
                  onClick={() => onOpenCodeDiff(activeWorktreePath, "local")}
                >
                  <ActionIcon name="diff" />
                  {t("leadUx.trace.openCodeDiff")}
                </Button>
              )}
              {primaryReport && (
                <>
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={() => {
                      setExpandedReportId(primaryReport.id);
                      reportsSectionRef.current?.scrollIntoView?.({ block: "nearest" });
                    }}
                  >
                    <ActionIcon name="report" />
                    {t("leadUx.trace.openReport")}
                  </Button>
                  {primaryReportHistorical && (
                    <span className="milestone-badge" data-status="historical">
                      {t("leadUx.trace.historicalRef")}
                    </span>
                  )}
                </>
              )}
            </div>
          )}

          {(() => {
            const deviceDim = verdict.dimensions.find(
              (dim) =>
                (dim.dimension === "runtime_verification" || dim.dimension === "human_experience") &&
                dim.status === "unavailable",
            );
            if (!deviceDim) return null;
            return (
              <>
                <LeadRecoveryStrip
                  compact
                  scenario={buildDeviceUnavailableScenario({ detail: deviceDim.reasons[0] })}
                  handlers={{
                    onViewSetupGuide: () => setShowDeviceGuide((prev) => !prev),
                    onRecordBuildFeedback: effectiveBuildDigest
                      ? () => {
                          feedbackInputRef.current?.scrollIntoView?.({ block: "nearest" });
                          feedbackInputRef.current?.focus();
                        }
                      : undefined,
                  }}
                />
                {showDeviceGuide && (
                  <p className="delivery-info-banner" role="status">
                    {t("leadUx.error.deviceUnavailable.guide")}
                  </p>
                )}
              </>
            );
          })()}

          <div className="delivery-dimensions-grid">
            {verdict.dimensions.map((dim) => (
              <div key={dim.dimension} className="delivery-dimension-item">
                <div className="delivery-dimension-row">
                  <span>{dimensionLabel(dim.dimension, t)}</span>
                  <span className="delivery-status-chip" data-status={dim.status}>
                    {t(`deliveryEvidence.status.${dim.status}`)}
                  </span>
                </div>
                {dim.reasons.length > 0 && (
                  <small className="delivery-muted">{dim.reasons[0]}</small>
                )}
              </div>
            ))}
          </div>

          {verdict.criteria.length > 0 && (
            <div className="delivery-criteria-list">
              <strong>{t("deliveryEvidence.criteriaTitle")}</strong>
              {verdict.criteria.map((crit) => (
                <div key={`${crit.criterionId}:${crit.definitionDigest}`} className="delivery-criterion-row">
                  <div className="delivery-criterion-top">
                    <code>{crit.criterionId}</code>
                    <span className="delivery-method-tag">{t(`deliveryEvidence.method.${crit.method}`)}</span>
                    <span className="delivery-status-chip" data-status={crit.status}>
                      {t(`deliveryEvidence.status.${crit.status}`)}
                    </span>
                    {crit.canRetest && (
                      <Button
                        size="small"
                        variant="ghost"
                        disabled={busyAction !== null}
                        onClick={() => void handleRetest(crit.criterionId)}
                      >
                        <ActionIcon name="refresh" />
                        {t("deliveryEvidence.retest")}
                      </Button>
                    )}
                  </div>
                  <p className="delivery-criterion-text">{crit.statement}</p>
                  {crit.failureReasons.length > 0 && (
                    <ul className="delivery-reasons-list">
                      {crit.failureReasons.map((reason, idx) => (
                        <li key={idx}>{reason}</li>
                      ))}
                    </ul>
                  )}
                  {crit.evidence.length > 0 && (
                    <div className="delivery-evidence-ids">
                      {crit.evidence.map((ev) => (
                        <span key={ev.id} className="delivery-inline-controls">
                          <code title={ev.summary}>
                            {ev.id} ({ev.evidenceType}:{ev.status})
                          </code>
                          {ev.artifactIds.map((artId) => (
                            <Button
                              key={artId}
                              size="small"
                              variant="ghost"
                              disabled={busyAction !== null}
                              onClick={() => void handleInspectArtifact(artId)}
                            >
                              {t("deliveryEvidence.inspectArtifact", { id: artId.slice(0, 12) })}
                            </Button>
                          ))}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {artifactError && (
            <p role="alert" className="delivery-warning-banner">
              {artifactError}
            </p>
          )}

          {inspectedArtifact && (
            <div className="delivery-artifact-preview" role="region" aria-label={t("deliveryEvidence.artifactPreviewTitle")}>
              <div className="delivery-evidence-header">
                <strong>
                  {t("deliveryEvidence.artifactPreviewTitle")}: {inspectedArtifact.fileName}
                </strong>
                <Button
                  size="small"
                  variant="ghost"
                  onClick={() => setInspectedArtifact(null)}
                >
                  {t("deliveryEvidence.closePreview")}
                </Button>
              </div>
              <small className="delivery-muted">
                {inspectedArtifact.kind} · {inspectedArtifact.mimeType} · SHA-256:{" "}
                <code>{inspectedArtifact.sha256.slice(0, 12)}</code>
              </small>
              {inspectedArtifact.imageDataUrl ? (
                <img
                  src={inspectedArtifact.imageDataUrl}
                  alt={inspectedArtifact.fileName}
                  className="delivery-artifact-image"
                />
              ) : inspectedArtifact.previewText !== null ? (
                <pre className="delivery-report-preview">{inspectedArtifact.previewText}</pre>
              ) : (
                <p className="delivery-muted">
                  {t("deliveryEvidence.artifactNoPreview", {
                    digest: inspectedArtifact.sha256.slice(0, 12),
                  })}
                </p>
              )}
            </div>
          )}

          {retestNotice && (
            <p
              role={retestNotice.accepted ? "status" : "alert"}
              className={
                retestNotice.accepted ? "delivery-info-banner" : "delivery-warning-banner"
              }
            >
              {retestNotice.message}
            </p>
          )}
        </div>
      )}

      <div ref={reportsSectionRef} className="delivery-evidence-card">
        <header className="delivery-evidence-header">
          <strong>{t("deliveryEvidence.reportsTitle")}</strong>
        </header>
        {reportsError && (
          <div role="alert" className="delivery-warning-banner delivery-error-row">
            <span>{t("deliveryEvidence.reportsLoadError", { error: reportsError })}</span>
            <Button size="small" variant="ghost" onClick={() => void refreshData()}>
              {t("deliveryEvidence.retry")}
            </Button>
          </div>
        )}
        <div className="delivery-inline-controls">
          <select
            aria-label={t("deliveryEvidence.reportKind")}
            value={reportKind}
            onChange={(e) => setReportKind(e.target.value as DeliveryReportKind)}
          >
            {REPORT_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {t(`deliveryEvidence.reportKind.${kind}`)}
              </option>
            ))}
          </select>
          <select
            aria-label={t("deliveryEvidence.reportLanguage")}
            value={reportLanguage}
            onChange={(e) => setReportLanguage(e.target.value as "" | "zh-CN" | "en")}
          >
            <option value="">{t("deliveryEvidence.languageAuto")}</option>
            <option value="zh-CN">中文 (zh-CN)</option>
            <option value="en">English (en)</option>
          </select>
          <Button
            size="small"
            variant="primary"
            busy={busyAction === "generate"}
            disabled={busyAction !== null}
            onClick={() => void handleGenerateReport()}
          >
            <ActionIcon name="report" />
            {t("deliveryEvidence.generateReport")}
          </Button>
        </div>

        <div className="delivery-reports-list">
          {reports.map((rep) => {
            const reportHistorical =
              rep.sourceOrigin === "native_generated" && !isReportCurrentBuild(rep);
            return (
              <details
                key={rep.id}
                className="delivery-report-item"
                open={expandedReportId === rep.id || undefined}
                onToggle={(event) => {
                  if (event.currentTarget.open) setExpandedReportId(rep.id);
                  else if (expandedReportId === rep.id) setExpandedReportId(null);
                }}
              >
                <summary>
                  <span>
                    {rep.title} · r{rep.revision} · {rep.language} ·{" "}
                    <code>{rep.contentDigest.slice(0, 10)}</code>
                  </span>
                  {reportHistorical && (
                    <span className="delivery-status-chip" data-status="expired">
                      {t("leadUx.trace.historicalRef")}
                    </span>
                  )}
                  {rep.sourceOrigin === "external_imported" && (
                    <span className="delivery-status-chip" data-status="unconfigured">
                      {t("deliveryEvidence.externalUnverified")}
                    </span>
                  )}
                  {rep.archived && (
                    <span className="delivery-status-chip" data-status="not_required">
                      {t("deliveryEvidence.archived")}
                    </span>
                  )}
                </summary>
              <pre className="delivery-report-preview">{rep.contentMarkdown}</pre>
              <div className="delivery-inline-controls">
                <Button
                  size="small"
                  variant="secondary"
                  onClick={() => {
                    setExportTargetId(rep.id);
                    setExportPath(rep.exportPath || `docs/delivery/${rep.reportKind}-${rep.scopeId}.md`);
                  }}
                >
                  {t("deliveryEvidence.exportManual")}
                </Button>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={busyAction !== null}
                  onClick={() => void handleArchiveReport(rep.id, !rep.archived)}
                >
                  {t(rep.archived ? "deliveryEvidence.unarchive" : "deliveryEvidence.archive")}
                </Button>
              </div>
              {exportTargetId === rep.id && (
                <div className="delivery-export-box">
                  <input
                    type="text"
                    value={exportPath}
                    onChange={(e) => setExportPath(e.target.value)}
                    placeholder="docs/delivery/report.md"
                  />
                  <label className="delivery-checkbox">
                    <input
                      type="checkbox"
                      checked={asRevisionedPath}
                      onChange={(e) => setAsRevisionedPath(e.target.checked)}
                    />
                    {t("deliveryEvidence.exportRevisioned")}
                  </label>
                  <Button
                    size="small"
                    variant="primary"
                    busy={busyAction === `export:${rep.id}`}
                    disabled={busyAction !== null}
                    onClick={() => void handleExportReport(rep.id)}
                  >
                    {t("deliveryEvidence.confirmExport")}
                  </Button>
                </div>
              )}
              </details>
            );
          })}
        </div>

        {lastExport && (
          <div
            role={lastExport.conflict ? "alert" : "status"}
            className={lastExport.conflict ? "delivery-warning-banner" : "delivery-info-banner"}
          >
            {lastExport.conflict ? (
              <>
                <strong>{t("deliveryEvidence.exportConflictTitle")}</strong>
                <p>{t("deliveryEvidence.exportConflictHint", { path: lastExport.relativePath })}</p>
                {lastExport.firstChange && (
                  <pre>
                    {`L${lastExport.firstChange.line}\n- ${lastExport.firstChange.expectedLine}\n+ ${lastExport.firstChange.diskLine}`}
                  </pre>
                )}
              </>
            ) : (
              <>
                <span>
                  {t("deliveryEvidence.exportSuccess", {
                    path: lastExport.relativePath,
                    digest: (lastExport.writtenDigest ?? "").slice(0, 12),
                  })}
                </span>
                {lastExport.worktreeBaselineChanged && (
                  <p>{t("deliveryEvidence.exportBaselineChanged")}</p>
                )}
              </>
            )}
          </div>
        )}

        <details className="delivery-import-box">
          <summary>{t("deliveryEvidence.importExternalTitle")}</summary>
          <p className="delivery-muted">{t("deliveryEvidence.importExternalHint")}</p>
          <div className="delivery-inline-controls">
            <input
              type="text"
              value={importPath}
              onChange={(e) => setImportPath(e.target.value)}
              placeholder={t("deliveryEvidence.importPathPlaceholder")}
            />
            <Button
              size="small"
              variant="secondary"
              disabled={!importPath.trim() || busyAction !== null}
              onClick={() => void handleImportExternal()}
            >
              {t("deliveryEvidence.importExternalAction")}
            </Button>
          </div>
          {lastImport && (
            <div className="delivery-info-banner" role="status">
              <strong>{t("deliveryEvidence.externalUnverified")}</strong>:{" "}
              <code>{lastImport.report.id}</code>
              {lastImport.integrityIssues.length > 0 && (
                <ul className="delivery-reasons-list">
                  {lastImport.integrityIssues.map((issue, idx) => (
                    <li key={idx}>{issue}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </details>
      </div>

      <div className="delivery-evidence-card">
        <header className="delivery-evidence-header">
          <strong>{t("deliveryEvidence.feedbackTitle")}</strong>
          {effectiveBuildDigest && (
            <code className="delivery-muted">
              build:{effectiveBuildId.slice(0, 24)} · fp:{effectiveBuildDigest.slice(0, 10)}
            </code>
          )}
        </header>

        {feedbackError && (
          <div role="alert" className="delivery-warning-banner delivery-error-row">
            <span>{t("deliveryEvidence.feedbackLoadError", { error: feedbackError })}</span>
            <Button size="small" variant="ghost" onClick={() => void refreshData()}>
              {t("deliveryEvidence.retry")}
            </Button>
          </div>
        )}

        {!effectiveBuildDigest ? (
          <p className="delivery-muted">{t("deliveryEvidence.feedbackNoBuild")}</p>
        ) : (
          <div className="delivery-feedback-form">
            <div className="delivery-inline-controls">
              <select
                aria-label={t("deliveryEvidence.feedbackCriterion")}
                value={feedbackCriterionId}
                onChange={(e) => setFeedbackCriterionId(e.target.value)}
              >
                <option value="">{t("deliveryEvidence.feedbackAllCriteria")}</option>
                {(verdict?.criteria ?? []).map((c) => (
                  <option key={c.criterionId} value={c.criterionId}>
                    {c.criterionId} · {c.statement.slice(0, 48)}
                  </option>
                ))}
              </select>
              <select
                aria-label={t("deliveryEvidence.feedbackVerdict")}
                value={feedbackVerdict}
                onChange={(e) => setFeedbackVerdict(e.target.value as FeedbackVerdict)}
              >
                <option value="accepted">{t("deliveryEvidence.feedback.accepted")}</option>
                <option value="needs_adjustment">{t("deliveryEvidence.feedback.needs_adjustment")}</option>
                <option value="not_tested">{t("deliveryEvidence.feedback.not_tested")}</option>
              </select>
            </div>
            <textarea
              ref={feedbackInputRef}
              rows={2}
              value={feedbackNote}
              onChange={(e) => setFeedbackNote(e.target.value)}
              placeholder={t("deliveryEvidence.feedbackPlaceholder")}
            />
            <div className="delivery-inline-controls">
              <label className="delivery-checkbox">
                <input
                  type="checkbox"
                  checked={splitMode}
                  onChange={(e) => setSplitMode(e.target.checked)}
                />
                {t("deliveryEvidence.feedbackSplitAspects")}
              </label>
              {!splitMode && feedbackVerdict === "accepted" && (
                <label className="delivery-checkbox">
                  <input
                    type="checkbox"
                    checked={preserveBehavior}
                    onChange={(e) => setPreserveBehavior(e.target.checked)}
                  />
                  {t("deliveryEvidence.feedbackPreserveDecision")}
                </label>
              )}
              {!splitMode && feedbackVerdict === "needs_adjustment" && (
                <label className="delivery-checkbox">
                  <input
                    type="checkbox"
                    checked={createDefectTodo}
                    onChange={(e) => setCreateDefectTodo(e.target.checked)}
                  />
                  {t("deliveryEvidence.feedbackCreateDefect")}
                </label>
              )}
              <Button
                size="small"
                variant="primary"
                disabled={!feedbackNote.trim() || busyAction !== null}
                onClick={() => void handleSubmitFeedback()}
              >
                {t("deliveryEvidence.feedbackSubmit")}
              </Button>
            </div>
            {splitMode && previewSplitItems.length > 0 && (
              <ul className="delivery-split-preview">
                {previewSplitItems.map((item, idx) => (
                  <li key={idx}>
                    <strong>{item.aspect}</strong> ({feedbackVerdictLabel(item.verdict, t)}): {item.note}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {feedbackHistory.length > 0 && (
          <div className="delivery-feedback-history">
            <strong>{t("deliveryEvidence.feedbackHistory")}</strong>
            {feedbackHistory.map((fb) => {
              const isCurrentBuild = Boolean(effectiveBuildDigest && fb.buildDigest === effectiveBuildDigest);
              return (
                <div key={fb.id} className="delivery-feedback-row">
                  <div className="delivery-criterion-top">
                    <code>{fb.buildId.slice(0, 12)}</code>
                    <span>{fb.aspect}</span>
                    <span
                      className="delivery-status-chip"
                      data-status={
                        !isCurrentBuild && fb.verdict === "accepted"
                          ? "expired"
                          : fb.verdict === "accepted"
                            ? "passed"
                            : fb.verdict === "needs_adjustment"
                              ? "failed"
                              : "not_run"
                      }
                    >
                      {feedbackVerdictLabel(fb.verdict, t)}
                      {!isCurrentBuild ? ` · ${t("deliveryEvidence.status.expired")}` : ""}
                    </span>
                  </div>
                  <p className="delivery-criterion-text">{fb.note}</p>
                  {(fb.linkedDecisionId || fb.linkedDefectTaskId) && (
                    <div className="delivery-evidence-ids">
                      {fb.linkedDecisionId && <code>P1:{fb.linkedDecisionId}</code>}
                      {fb.linkedDefectTaskId && <code>TODO:{fb.linkedDefectTaskId}</code>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
