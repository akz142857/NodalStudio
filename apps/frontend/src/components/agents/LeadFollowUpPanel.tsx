import { useMemo, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import {
  NATIVE_TOOL_LABELS,
  supportsEnforcedReadOnly,
  type AgentNativeTool,
  type ReviewEngine,
} from "../../platform/agent-engine-registry";
import {
  acknowledgeLeadFollowUpAlert,
  authorizeRequirementExtraBudget,
  evidenceLostReasonMessageKey,
  formatDurationCompact,
  formatLedgerTokens,
  isEvidenceLostAlert,
  isLedgerBudgetExhausted,
  permissionResultMessageKey,
  setAgentLeadFollowUpControl,
  triggerKindMessageKey,
  type LeadFollowUpMode,
  type LeadFollowUpSnapshot,
} from "../../platform/lead-follow-up";
import "./lead-follow-up.css";

interface Props {
  projectPath: string;
  repoKey: string;
  activeTopicId?: string;
  leadEngine?: AgentNativeTool;
  leadModel?: string | null;
  availableEngines?: readonly AgentNativeTool[];
  followUp?: LeadFollowUpSnapshot;
  onOpenMilestone?: (milestoneId?: string | null) => void;
  onChanged?: () => void;
}

const EXTRA_BUDGET_UNITS = 2;

export function LeadFollowUpPanel({
  projectPath,
  repoKey,
  activeTopicId,
  leadEngine,
  leadModel,
  availableEngines,
  followUp,
  onOpenMilestone,
  onChanged,
}: Props) {
  const { t } = useI18n();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showModelConfig, setShowModelConfig] = useState(false);
  const [showAllAlerts, setShowAllAlerts] = useState(false);

  const readOnlyEngines = useMemo(() => {
    const set = new Set<ReviewEngine>();
    if (leadEngine && supportsEnforcedReadOnly(leadEngine)) {
      set.add(leadEngine);
    }
    for (const eng of availableEngines ?? []) {
      if (supportsEnforcedReadOnly(eng)) {
        set.add(eng);
      }
    }
    return [...set];
  }, [leadEngine, availableEngines]);

  const defaultReadOnlyEngine =
    leadEngine && supportsEnforcedReadOnly(leadEngine)
      ? leadEngine
      : (readOnlyEngines[0] ?? "");

  const [trackedRepoKey, setTrackedRepoKey] = useState(repoKey);
  const [selectedEngine, setSelectedEngine] = useState<string>(
    () => followUp?.consumer.approvedEngine ?? defaultReadOnlyEngine,
  );
  const [selectedModel, setSelectedModel] = useState<string>(
    () => followUp?.consumer.approvedModel ?? leadModel ?? "",
  );
  const [consentChecked, setConsentChecked] = useState(false);

  // Reset form & explicit consent immediately when switching repositories so approval never carries across projects.
  if (trackedRepoKey !== repoKey) {
    setTrackedRepoKey(repoKey);
    setShowModelConfig(false);
    setShowAllAlerts(false);
    setConsentChecked(false);
    setError(null);
    setSelectedEngine(followUp?.consumer.approvedEngine ?? defaultReadOnlyEngine);
    setSelectedModel(followUp?.consumer.approvedModel ?? leadModel ?? "");
  }

  const isRepoMatch = Boolean(followUp && followUp.consumer.repoKey === repoKey);
  const isNewTopic = activeTopicId === "new";
  const isSpecificTopic = Boolean(activeTopicId && activeTopicId !== "all" && activeTopicId !== "new");

  const resolvedDispatchReasons = useMemo(
    () => followUp?.resolvedDispatchReasons ?? {},
    [followUp],
  );

  const resolvedAssessmentIds = useMemo(() => {
    const set = new Set<string>();
    if (!followUp || !isRepoMatch) return set;
    for (const dispatch of followUp.topicDispatches ?? []) {
      if (dispatch.repoKey !== repoKey) continue;
      if (dispatch.acknowledged || Boolean(resolvedDispatchReasons[dispatch.dispatchKey])) {
        set.add(dispatch.assessmentId);
      }
    }
    return set;
  }, [followUp, isRepoMatch, repoKey, resolvedDispatchReasons]);

  const summaries = useMemo(() => {
    if (!followUp || !isRepoMatch || isNewTopic) return [];
    const list = followUp.topicSummaries;
    if (!isSpecificTopic) {
      return list.slice(0, 4);
    }
    return list.filter(item => item.topic === activeTopicId).slice(0, 4);
  }, [followUp, isRepoMatch, isNewTopic, isSpecificTopic, activeTopicId]);

  const activeSummaries = useMemo(
    () => summaries.filter(item => !item.historical),
    [summaries],
  );

  const historicalSummaries = useMemo(
    () => summaries.filter(item => Boolean(item.historical)),
    [summaries],
  );

  const allActiveAlerts = useMemo(() => {
    if (!followUp || !isRepoMatch || isNewTopic) return [];
    const list = followUp.activeAlerts.filter(
      item => !resolvedAssessmentIds.has(item.assessmentId),
    );
    const filtered = isSpecificTopic
      ? list.filter(item => item.topic === activeTopicId)
      : list;
    return [...filtered].sort((a, b) => {
      const sevDiff = Number(a.severity !== "critical") - Number(b.severity !== "critical");
      if (sevDiff !== 0) return sevDiff;
      return b.updatedAtMs - a.updatedAtMs;
    });
  }, [followUp, isRepoMatch, isNewTopic, isSpecificTopic, activeTopicId, resolvedAssessmentIds]);

  const activeAlerts = useMemo(
    () => (showAllAlerts ? allActiveAlerts : allActiveAlerts.slice(0, 3)),
    [allActiveAlerts, showAllAlerts],
  );
  const hiddenAlertCount = Math.max(0, allActiveAlerts.length - activeAlerts.length);

  const allActiveAlertIds = useMemo(
    () => new Set(allActiveAlerts.map(alert => alert.assessmentId)),
    [allActiveAlerts],
  );

  const summaryByAssessmentId = useMemo(
    () => new Map(activeSummaries.map(summary => [summary.latestAssessmentId, summary])),
    [activeSummaries],
  );

  const standaloneActiveSummaries = useMemo(
    () => activeSummaries.filter(summary => !allActiveAlertIds.has(summary.latestAssessmentId)),
    [activeSummaries, allActiveAlertIds],
  );

  const dispatches = useMemo(() => {
    if (!followUp || !isRepoMatch || isNewTopic) return [];
    const list = (followUp.topicDispatches ?? []).filter(d => d.repoKey === repoKey);
    const filtered = isSpecificTopic ? list.filter(d => d.topic === activeTopicId) : list;
    const summaryIds = new Set(summaries.map(s => s.latestAssessmentId));
    return filtered.filter(
      d => !summaryIds.has(d.assessmentId) && !allActiveAlertIds.has(d.assessmentId),
    ).slice(0, 8);
  }, [followUp, isRepoMatch, isNewTopic, isSpecificTopic, activeTopicId, repoKey, summaries, allActiveAlertIds]);

  const activeDispatches = useMemo(
    () =>
      dispatches
        .filter(d => !d.acknowledged && !resolvedDispatchReasons[d.dispatchKey])
        .slice(0, 4),
    [dispatches, resolvedDispatchReasons],
  );

  const historicalItems = useMemo(() => {
    const items: Array<{
      id: string;
      triggerKind: string;
      conclusion: string;
      completedSummary: string | null;
      updatedAtMs: number;
    }> = [];
    const seen = new Set<string>(allActiveAlertIds);
    for (const summary of historicalSummaries) {
      if (seen.has(summary.latestAssessmentId)) continue;
      seen.add(summary.latestAssessmentId);
      items.push({
        id: summary.key,
        triggerKind: summary.triggerKind,
        conclusion: summary.conclusion,
        completedSummary: summary.completedSummary,
        updatedAtMs: summary.updatedAtMs,
      });
    }
    for (const dispatch of dispatches) {
      if (!dispatch.acknowledged && !resolvedDispatchReasons[dispatch.dispatchKey]) continue;
      if (seen.has(dispatch.assessmentId)) continue;
      seen.add(dispatch.assessmentId);
      items.push({
        id: dispatch.dispatchKey,
        triggerKind: dispatch.triggerKind,
        conclusion: dispatch.conclusion,
        completedSummary: dispatch.completedSummary,
        updatedAtMs: dispatch.updatedAtMs,
      });
    }
    return items.slice(0, 6);
  }, [historicalSummaries, dispatches, resolvedDispatchReasons, allActiveAlertIds]);

  const ledgers = useMemo(() => {
    if (!followUp || !isRepoMatch || isNewTopic) return [];
    const list = followUp.costLedgers.filter(item => item.repoKey === repoKey);
    const scoped = isSpecificTopic
      ? list.filter(item => item.topic === activeTopicId)
      : list;
    return [...scoped]
      .sort((a, b) => {
        const exhDiff = Number(isLedgerBudgetExhausted(b)) - Number(isLedgerBudgetExhausted(a));
        if (exhDiff !== 0) return exhDiff;
        return b.updatedAtMs - a.updatedAtMs;
      })
      .slice(0, 3);
  }, [followUp, isRepoMatch, isNewTopic, isSpecificTopic, activeTopicId, repoKey]);

  const primaryLedgers = useMemo(() => {
    const exhausted = ledgers.filter(item => isLedgerBudgetExhausted(item));
    return exhausted.length > 0 ? exhausted : ledgers.slice(0, 1);
  }, [ledgers]);

  const extraLedgers = useMemo(() => {
    const shownIds = new Set(primaryLedgers.map(item => item.rootRequirementId));
    return ledgers.filter(item => !shownIds.has(item.rootRequirementId));
  }, [ledgers, primaryLedgers]);

  if (!followUp || !isRepoMatch) return null;

  const { consumer, pendingOutboxCount } = followUp;
  const hasTopicContent =
    activeAlerts.length > 0 ||
    activeSummaries.length > 0 ||
    activeDispatches.length > 0 ||
    historicalItems.length > 0 ||
    ledgers.length > 0;
  const hasContent =
    hasTopicContent ||
    (!isSpecificTopic &&
      !isNewTopic &&
      (consumer.paused || consumer.modelAssessmentEnabled || pendingOutboxCount > 0));

  if (!hasContent) return null;

  async function toggleMode() {
    const nextMode: LeadFollowUpMode =
      consumer.mode === "advisory_only" ? "authorized_auto" : "advisory_only";
    setBusyKey("mode");
    setError(null);
    try {
      await setAgentLeadFollowUpControl(projectPath, repoKey, { mode: nextMode });
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function togglePause() {
    setBusyKey("pause");
    setError(null);
    try {
      await setAgentLeadFollowUpControl(projectPath, repoKey, {
        paused: !consumer.paused,
        pausedReason: !consumer.paused ? "user_paused" : null,
      });
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function enableLockedModel() {
    const engine = (selectedEngine || defaultReadOnlyEngine).trim();
    const model = selectedModel.trim();
    if (!engine) {
      setError(t("leadFollowUp.modelLock.noReadOnlyEngines"));
      return;
    }
    if (!model) {
      setError(t("leadFollowUp.modelLock.missingModel"));
      return;
    }
    setBusyKey("model_enable");
    setError(null);
    try {
      await setAgentLeadFollowUpControl(projectPath, repoKey, {
        modelAssessmentEnabled: true,
        approvedEngine: engine,
        approvedModel: model,
      });
      setConsentChecked(false);
      setShowModelConfig(false);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function disableLockedModel() {
    setBusyKey("model_disable");
    setError(null);
    try {
      await setAgentLeadFollowUpControl(projectPath, repoKey, {
        modelAssessmentEnabled: false,
        approvedEngine: "",
        approvedModel: "",
      });
      setConsentChecked(false);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function dismissAlert(assessmentId: string) {
    setBusyKey(`ack:${assessmentId}`);
    setError(null);
    try {
      await acknowledgeLeadFollowUpAlert(projectPath, repoKey, assessmentId);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function authorizeMoreBudget(rootRequirementId: string) {
    setBusyKey(`budget:${rootRequirementId}`);
    setError(null);
    try {
      await authorizeRequirementExtraBudget(projectPath, repoKey, rootRequirementId, EXTRA_BUDGET_UNITS);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  const effectiveEngineValue = selectedEngine || defaultReadOnlyEngine;
  const lockedEngineLabel = consumer.approvedEngine
    ? (NATIVE_TOOL_LABELS[consumer.approvedEngine as ReviewEngine] ?? consumer.approvedEngine)
    : "";

  return (
    <section
      className="lead-followup-panel"
      aria-label={t("leadFollowUp.title")}
      data-paused={consumer.paused}
      data-mode={consumer.mode}
    >
      <header className="lead-followup-header">
        <div className="lead-followup-title-row">
          <strong>{t("leadFollowUp.title")}</strong>
          <span className="lead-followup-badge" data-state={consumer.paused ? "paused" : consumer.mode}>
            {consumer.paused
              ? t("leadFollowUp.status.paused")
              : consumer.mode === "advisory_only"
                ? t("leadFollowUp.mode.advisoryOnly")
                : t("leadFollowUp.mode.authorizedAuto")}
          </span>
          <span
            className="lead-followup-badge"
            data-state={consumer.modelAssessmentEnabled ? "model_locked" : "advisory_only"}
          >
            {consumer.modelAssessmentEnabled && consumer.approvedEngine
              ? t("leadFollowUp.modelLock.locked", {
                  engine: lockedEngineLabel,
                  model: consumer.approvedModel ?? "—",
                })
              : t("leadFollowUp.modelLock.off")}
          </span>
          {pendingOutboxCount > 0 && (
            <small>{t("leadFollowUp.pendingEvents", { count: pendingOutboxCount })}</small>
          )}
        </div>
        <div className="lead-followup-controls">
          <Button
            size="small"
            variant="ghost"
            disabled={busyKey !== null}
            onClick={() => void toggleMode()}
          >
            {consumer.mode === "advisory_only"
              ? t("leadFollowUp.action.enableAuthorizedAuto")
              : t("leadFollowUp.action.switchAdvisoryOnly")}
          </Button>
          {consumer.modelAssessmentEnabled ? (
            <Button
              size="small"
              variant="ghost"
              disabled={busyKey !== null}
              onClick={() => void disableLockedModel()}
            >
              {t("leadFollowUp.modelLock.disable")}
            </Button>
          ) : (
            <Button
              size="small"
              variant="ghost"
              disabled={busyKey !== null}
              aria-expanded={showModelConfig}
              onClick={() => {
                if (!showModelConfig) {
                  setSelectedEngine(defaultReadOnlyEngine);
                  setSelectedModel(leadModel ?? "");
                  setConsentChecked(false);
                }
                setShowModelConfig(prev => !prev);
              }}
            >
              {t("leadFollowUp.modelLock.configure")}
            </Button>
          )}
          <Button
            size="small"
            variant="ghost"
            disabled={busyKey !== null}
            onClick={() => void togglePause()}
          >
            {consumer.paused
              ? t("leadFollowUp.action.resume")
              : t("leadFollowUp.action.pause")}
          </Button>
        </div>
      </header>

      {showModelConfig && !consumer.modelAssessmentEnabled && (
        <div className="lead-followup-model-form" role="region" aria-label={t("leadFollowUp.modelLock.title")}>
          <p className="lead-followup-model-disclosure">{t("leadFollowUp.modelLock.disclosure")}</p>
          {readOnlyEngines.length === 0 ? (
            <p className="lead-followup-error">{t("leadFollowUp.modelLock.noReadOnlyEngines")}</p>
          ) : (
            <>
              <div className="lead-followup-model-fields">
                <label>
                  <span>{t("leadFollowUp.modelLock.engineLabel")}</span>
                  <select
                    aria-label={t("leadFollowUp.modelLock.engineLabel")}
                    value={effectiveEngineValue}
                    onChange={e => {
                      setSelectedEngine(e.currentTarget.value);
                      setConsentChecked(false);
                    }}
                  >
                    {readOnlyEngines.map(eng => (
                      <option key={eng} value={eng}>
                        {NATIVE_TOOL_LABELS[eng]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{t("leadFollowUp.modelLock.modelLabel")}</span>
                  <input
                    type="text"
                    aria-label={t("leadFollowUp.modelLock.modelLabel")}
                    placeholder={t("leadFollowUp.modelLock.modelPlaceholder")}
                    value={selectedModel}
                    onChange={e => {
                      setSelectedModel(e.currentTarget.value);
                      setConsentChecked(false);
                    }}
                  />
                </label>
              </div>
              <label className="lead-followup-model-consent">
                <input
                  type="checkbox"
                  checked={consentChecked}
                  onChange={e => setConsentChecked(e.currentTarget.checked)}
                />
                <span>{t("leadFollowUp.modelLock.consentLabel")}</span>
              </label>
              <div className="lead-followup-controls">
                <Button
                  size="small"
                  variant="primary"
                  disabled={busyKey !== null || !consentChecked || !selectedModel.trim()}
                  onClick={() => void enableLockedModel()}
                >
                  {t("leadFollowUp.modelLock.enable")}
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {error && (
        <p className="lead-followup-error" role="status" aria-live="polite">
          {error}
        </p>
      )}

      {/* Non-focus-stealing polite banner for critical/attention reminders scoped to this topic */}
      {activeAlerts.length > 0 && (
        <div
          className="lead-followup-alerts"
          role="status"
          aria-live="polite"
          aria-label={t("leadFollowUp.alertsHeading")}
        >
          {activeAlerts.map(alert => {
            const evidenceLost = isEvidenceLostAlert(alert);
            const canAcknowledge = !evidenceLost && alert.acknowledgeable !== false;
            const linkedSummary = summaryByAssessmentId.get(alert.assessmentId);
            const permKey = linkedSummary
              ? permissionResultMessageKey(linkedSummary.permissionResult)
              : null;
            const version = alert.versionLabel || linkedSummary?.versionLabel || "—";
            const conclusionText = evidenceLost
              ? t("leadUx.evidenceLost.conclusion", {
                  version,
                  reason: t(
                    evidenceLostReasonMessageKey(
                      alert.evidenceReasonCode ?? linkedSummary?.evidenceReasonCode,
                    ),
                  ),
                })
              : alert.conclusion;
            const decisionText = evidenceLost
              ? t("leadUx.evidenceLost.decisionNeeded", { version })
              : alert.decisionNeeded;
            const nextStepText = evidenceLost
              ? t("leadUx.evidenceLost.nextStep", { version })
              : alert.nextStep;
            return (
              <div
                key={alert.assessmentId}
                className="lead-followup-alert"
                data-severity={alert.severity}
                data-alert-kind={evidenceLost ? "live_evidence_invalidated" : "persisted"}
              >
                <div className="lead-followup-alert-body">
                  <div className="lead-followup-card-head">
                    <strong>
                      {t(
                        alert.severity === "critical"
                          ? "leadFollowUp.severity.critical"
                          : "leadFollowUp.severity.attention",
                      )}
                      {" · "}
                      {t(triggerKindMessageKey(alert.triggerKind))}
                    </strong>
                    {permKey && <small>{t(permKey)}</small>}
                  </div>
                  <span>{conclusionText}</span>
                  {linkedSummary && (
                    <div className="lead-followup-card-meta">
                      {linkedSummary.completedSummary && (
                        <span>
                          {t("leadFollowUp.completedLabel", {
                            text: linkedSummary.completedSummary,
                          })}
                        </span>
                      )}
                      {!evidenceLost && linkedSummary.pendingVerification && (
                        <span>
                          {t("leadFollowUp.pendingVerificationLabel", {
                            text: linkedSummary.pendingVerification,
                          })}
                        </span>
                      )}
                    </div>
                  )}
                  {!evidenceLost && linkedSummary && linkedSummary.blockers.length > 0 && (
                    <ul className="lead-followup-blockers">
                      {linkedSummary.blockers.slice(0, 3).map((blocker, idx) => (
                        <li key={`${linkedSummary.key}-b-${idx}`}>{blocker}</li>
                      ))}
                    </ul>
                  )}
                  {decisionText && (
                    <small>
                      {t("leadFollowUp.decisionNeededLabel", { text: decisionText })}
                    </small>
                  )}
                  {nextStepText && (
                    <small>{t("leadFollowUp.nextStepLabel", { text: nextStepText })}</small>
                  )}
                </div>
                <div className="lead-followup-alert-actions">
                  {evidenceLost && onOpenMilestone && (
                    <Button
                      size="small"
                      variant="secondary"
                      disabled={busyKey !== null}
                      onClick={() => onOpenMilestone(alert.milestoneId)}
                    >
                      {t("leadUx.action.inspectEvidence")}
                    </Button>
                  )}
                  {canAcknowledge && (
                    <Button
                      size="small"
                      variant="ghost"
                      disabled={busyKey !== null}
                      onClick={() => void dismissAlert(alert.assessmentId)}
                    >
                      {t("leadFollowUp.action.acknowledge")}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
          {allActiveAlerts.length > 3 && (
            <div className="lead-followup-controls">
              <Button
                size="small"
                variant="ghost"
                aria-expanded={showAllAlerts}
                onClick={() => setShowAllAlerts(prev => !prev)}
              >
                {showAllAlerts
                  ? t("leadUx.alerts.showLess")
                  : t("leadUx.alerts.showMore", { count: hiddenAlertCount })}
              </Button>
            </div>
          )}
        </div>
      )}

      {standaloneActiveSummaries.length > 0 && (
        <div className="lead-followup-summaries">
          {standaloneActiveSummaries.map(summary => {
            const permKey = permissionResultMessageKey(summary.permissionResult);
            return (
              <article
                key={summary.key}
                className="lead-followup-card"
                data-severity={summary.severity}
              >
                <div className="lead-followup-card-head">
                  <strong>{t(triggerKindMessageKey(summary.triggerKind))}</strong>
                  {permKey && <small>{t(permKey)}</small>}
                </div>
                <div>{summary.conclusion}</div>
                <div className="lead-followup-card-meta">
                  {summary.completedSummary && (
                    <span>{t("leadFollowUp.completedLabel", { text: summary.completedSummary })}</span>
                  )}
                  {summary.pendingVerification && (
                    <span>{t("leadFollowUp.pendingVerificationLabel", { text: summary.pendingVerification })}</span>
                  )}
                </div>
                {summary.blockers.length > 0 && (
                  <ul className="lead-followup-blockers">
                    {summary.blockers.slice(0, 3).map((blocker, idx) => (
                      <li key={`${summary.key}-b-${idx}`}>{blocker}</li>
                    ))}
                  </ul>
                )}
                {summary.nextStep && (
                  <small className="lead-followup-next">
                    {t("leadFollowUp.nextStepLabel", { text: summary.nextStep })}
                  </small>
                )}
              </article>
            );
          })}
        </div>
      )}

      {activeDispatches.length > 0 && (
        <div className="lead-followup-summaries" aria-label={t("leadFollowUp.dispatchesHeading")}>
          {activeDispatches.map(dispatch => (
            <article
              key={dispatch.dispatchKey}
              className="lead-followup-card"
              data-severity={dispatch.severity}
            >
              <div className="lead-followup-card-head">
                <strong>{t(triggerKindMessageKey(dispatch.triggerKind))}</strong>
              </div>
              <div>{dispatch.conclusion}</div>
              {dispatch.decisionNeeded && (
                <small>{t("leadFollowUp.decisionNeededLabel", { text: dispatch.decisionNeeded })}</small>
              )}
              {dispatch.nextStep && (
                <small className="lead-followup-next">
                  {t("leadFollowUp.nextStepLabel", { text: dispatch.nextStep })}
                </small>
              )}
            </article>
          ))}
        </div>
      )}

      {historicalItems.length > 0 && (
        <details className="lead-followup-history">
          <summary>{t("leadUx.history.toggle", { count: historicalItems.length })}</summary>
          <div className="lead-followup-history-list">
            {historicalItems.map(item => (
              <article key={item.id} className="lead-followup-card" data-historical="true">
                <div className="lead-followup-card-head">
                  <strong>{t(triggerKindMessageKey(item.triggerKind))}</strong>
                  <span className="lead-followup-badge" data-state="historical">
                    {t("leadUx.history.badge")}
                  </span>
                </div>
                <div>{item.conclusion}</div>
                {item.completedSummary && (
                  <div className="lead-followup-card-meta">
                    <span>{t("leadFollowUp.completedLabel", { text: item.completedSummary })}</span>
                  </div>
                )}
              </article>
            ))}
          </div>
        </details>
      )}

      {ledgers.length > 0 && (
        <div className="lead-followup-ledgers" aria-label={t("leadFollowUp.costHeading")}>
          {primaryLedgers.map(ledger => {
            const reworkCap = ledger.maxReworkLimit + ledger.extraBudgetAuthorized;
            const startCap = ledger.maxStartLimit + ledger.extraBudgetAuthorized * 2;
            const assessmentCap = ledger.maxAssessmentLimit + ledger.extraBudgetAuthorized;
            const exhausted = isLedgerBudgetExhausted(ledger);
            const tokenText = formatLedgerTokens(
              ledger,
              t("leadFollowUp.tokens.unknown"),
              t(`leadFollowUp.tokenSource.${ledger.tokenSource}`),
            );
            return (
              <div key={ledger.rootRequirementId} className="lead-followup-ledger-row">
                <div className="lead-followup-ledger-metrics">
                  <span>{t("leadFollowUp.cost.runs", { count: ledger.runCount })}</span>
                  <span>
                    {t("leadFollowUp.cost.rework", {
                      used: ledger.reworkCount,
                      limit: reworkCap,
                    })}
                  </span>
                  <span>
                    {t("leadFollowUp.cost.starts", {
                      used: ledger.startCount,
                      limit: startCap,
                    })}
                  </span>
                  <span>
                    {t("leadFollowUp.cost.assessments", {
                      used: ledger.modelAssessmentCount,
                      limit: assessmentCap,
                    })}
                  </span>
                  <span>
                    {t("leadFollowUp.cost.duration", {
                      value: formatDurationCompact(ledger.totalDurationMs),
                    })}
                  </span>
                  <span>{t("leadFollowUp.cost.tokens", { value: tokenText })}</span>
                  {exhausted && (
                    <span className="lead-followup-exhausted">{t("leadFollowUp.cost.exhausted")}</span>
                  )}
                </div>
                {exhausted && (
                  <Button
                    size="small"
                    variant="ghost"
                    disabled={busyKey !== null}
                    onClick={() => void authorizeMoreBudget(ledger.rootRequirementId)}
                  >
                    {t("leadFollowUp.action.authorizeExtraBudget", {
                      rework: EXTRA_BUDGET_UNITS,
                      starts: EXTRA_BUDGET_UNITS * 2,
                      assessments: EXTRA_BUDGET_UNITS,
                    })}
                  </Button>
                )}
              </div>
            );
          })}
          {extraLedgers.length > 0 && (
            <details className="lead-followup-history">
              <summary>{t("leadUx.cost.moreLedgers", { count: extraLedgers.length })}</summary>
              <div className="lead-followup-history-list">
                {extraLedgers.map(ledger => {
                  const reworkCap = ledger.maxReworkLimit + ledger.extraBudgetAuthorized;
                  const startCap = ledger.maxStartLimit + ledger.extraBudgetAuthorized * 2;
                  const assessmentCap = ledger.maxAssessmentLimit + ledger.extraBudgetAuthorized;
                  const tokenText = formatLedgerTokens(
                    ledger,
                    t("leadFollowUp.tokens.unknown"),
                    t(`leadFollowUp.tokenSource.${ledger.tokenSource}`),
                  );
                  return (
                    <div key={ledger.rootRequirementId} className="lead-followup-ledger-row">
                      <div className="lead-followup-ledger-metrics">
                        <span>{t("leadFollowUp.cost.runs", { count: ledger.runCount })}</span>
                        <span>
                          {t("leadFollowUp.cost.rework", {
                            used: ledger.reworkCount,
                            limit: reworkCap,
                          })}
                        </span>
                        <span>
                          {t("leadFollowUp.cost.starts", {
                            used: ledger.startCount,
                            limit: startCap,
                          })}
                        </span>
                        <span>
                          {t("leadFollowUp.cost.assessments", {
                            used: ledger.modelAssessmentCount,
                            limit: assessmentCap,
                          })}
                        </span>
                        <span>
                          {t("leadFollowUp.cost.duration", {
                            value: formatDurationCompact(ledger.totalDurationMs),
                          })}
                        </span>
                        <span>{t("leadFollowUp.cost.tokens", { value: tokenText })}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
