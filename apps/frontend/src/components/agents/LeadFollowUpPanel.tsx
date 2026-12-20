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
  formatDurationCompact,
  formatLedgerTokens,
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
  onChanged,
}: Props) {
  const { t } = useI18n();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showModelConfig, setShowModelConfig] = useState(false);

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
    setConsentChecked(false);
    setError(null);
    setSelectedEngine(followUp?.consumer.approvedEngine ?? defaultReadOnlyEngine);
    setSelectedModel(followUp?.consumer.approvedModel ?? leadModel ?? "");
  }

  const isRepoMatch = Boolean(followUp && followUp.consumer.repoKey === repoKey);
  const isNewTopic = activeTopicId === "new";
  const isSpecificTopic = Boolean(activeTopicId && activeTopicId !== "all" && activeTopicId !== "new");

  const summaries = useMemo(() => {
    if (!followUp || !isRepoMatch || isNewTopic) return [];
    const list = followUp.topicSummaries;
    if (!isSpecificTopic) {
      return list.slice(0, 4);
    }
    return list.filter(item => item.topic === activeTopicId).slice(0, 4);
  }, [followUp, isRepoMatch, isNewTopic, isSpecificTopic, activeTopicId]);

  const activeAlerts = useMemo(() => {
    if (!followUp || !isRepoMatch || isNewTopic) return [];
    const list = followUp.activeAlerts;
    if (!isSpecificTopic) {
      return list.slice(0, 3);
    }
    return list.filter(item => item.topic === activeTopicId).slice(0, 3);
  }, [followUp, isRepoMatch, isNewTopic, isSpecificTopic, activeTopicId]);

  const dispatches = useMemo(() => {
    if (!followUp || !isRepoMatch || isNewTopic) return [];
    const list = (followUp.topicDispatches ?? []).filter(d => d.repoKey === repoKey);
    const filtered = isSpecificTopic ? list.filter(d => d.topic === activeTopicId) : list;
    const summaryIds = new Set(summaries.map(s => s.latestAssessmentId));
    return filtered.filter(d => !summaryIds.has(d.assessmentId)).slice(0, 4);
  }, [followUp, isRepoMatch, isNewTopic, isSpecificTopic, activeTopicId, repoKey, summaries]);

  const ledgers = useMemo(() => {
    if (!followUp || !isRepoMatch || isNewTopic) return [];
    const list = followUp.costLedgers.filter(item => item.repoKey === repoKey);
    if (!isSpecificTopic) {
      return list.slice(0, 3);
    }
    return list.filter(item => item.topic === activeTopicId).slice(0, 3);
  }, [followUp, isRepoMatch, isNewTopic, isSpecificTopic, activeTopicId, repoKey]);

  if (!followUp || !isRepoMatch) return null;

  const { consumer, pendingOutboxCount } = followUp;
  const hasTopicContent =
    activeAlerts.length > 0 ||
    summaries.length > 0 ||
    dispatches.length > 0 ||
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
          {activeAlerts.map(alert => (
            <div
              key={alert.assessmentId}
              className="lead-followup-alert"
              data-severity={alert.severity}
            >
              <div className="lead-followup-alert-body">
                <strong>
                  {t(
                    alert.severity === "critical"
                      ? "leadFollowUp.severity.critical"
                      : "leadFollowUp.severity.attention",
                  )}
                  {" · "}
                  {t(triggerKindMessageKey(alert.triggerKind))}
                </strong>
                <span>{alert.conclusion}</span>
                {alert.decisionNeeded && (
                  <small>
                    {t("leadFollowUp.decisionNeededLabel", { text: alert.decisionNeeded })}
                  </small>
                )}
                {alert.nextStep && (
                  <small>{t("leadFollowUp.nextStepLabel", { text: alert.nextStep })}</small>
                )}
              </div>
              <Button
                size="small"
                variant="ghost"
                disabled={busyKey !== null}
                onClick={() => void dismissAlert(alert.assessmentId)}
              >
                {t("leadFollowUp.action.acknowledge")}
              </Button>
            </div>
          ))}
        </div>
      )}

      {summaries.length > 0 && (
        <div className="lead-followup-summaries">
          {summaries.map(summary => {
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

      {dispatches.length > 0 && (
        <div className="lead-followup-summaries" aria-label={t("leadFollowUp.dispatchesHeading")}>
          {dispatches.map(dispatch => (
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

      {ledgers.length > 0 && (
        <div className="lead-followup-ledgers" aria-label={t("leadFollowUp.costHeading")}>
          {ledgers.map(ledger => {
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
        </div>
      )}
    </section>
  );
}
