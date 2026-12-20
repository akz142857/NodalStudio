import { DialogGrip } from "../../design-system/DialogGrip";
import { orderedPlanSteps } from "./pipeline-progress";
import { useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import { ActionIcon } from "../ActionIcon";
import type { AgentNativeTool, AgentRoleRecord } from "../code-view/agents/agent-types";
import {
  cleanListItemPrefix,
  planStatusLabel,
  stepModeLabel,
  stepStateLabel,
  type ActiveDelegationEntry,
  type MissionReaderTarget,
  type OrchestratorVerdictEntry,
} from "./agent-orchestration";
import { AgentAvatar, resolveAgentIdentity } from "./avatar";
import { AgentContentCanvas, type AgentTableRef } from "./renderer";

export interface AgentMissionReaderProps {
  target: MissionReaderTarget;
  onChangeTarget: (next: MissionReaderTarget) => void;
  onDismiss: () => void;
  plan: OrchestratorPlan | null;
  delegations: readonly ActiveDelegationEntry[];
  sessions: readonly AgentRoleRecord[];
  toolLabels: Record<AgentNativeTool, string>;
  verdict: OrchestratorVerdictEntry | null;
  onCopy: (text: string) => void;
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }) => void;
  knownTables?: readonly AgentTableRef[];
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
  worktreePath?: string | null;
}

export function AgentMissionReader({
  target,
  onChangeTarget,
  onDismiss,
  plan,
  delegations,
  sessions,
  toolLabels,
  verdict,
  onCopy,
  onOpenFilePath,
  knownTables,
  onLocateTable,
  onOpenSqlInQuery,
  onRunInTerminal,
  worktreePath,
}: AgentMissionReaderProps) {
  const { t } = useI18n();
  const [isFullscreen, setIsFullscreen] = useState(false);

  const activeDelegationForArtifact = target.kind === "artifact"
    ? delegations.find((d) => d.artifact?.id === target.artifactId) ?? null
    : null;
  const activeArtifact = activeDelegationForArtifact?.artifact ?? null;

  const heading = target.kind === "artifact"
    ? (activeArtifact?.title ?? t("agentsWorkspace.orchestrator.peekReport"))
    : (plan?.title ?? t("agentsWorkspace.orchestrator.readerTitlePlan"));

  const fullscreenLabel = isFullscreen
    ? t("agentsWorkspace.orchestrator.exitFullscreen")
    : t("agentsWorkspace.orchestrator.enterFullscreen");

  const content = (
    <div
      className={isFullscreen ? "agents-mission-reader-backdrop ds-surface" : "agents-mission-reader-backdrop"}
      data-fullscreen={isFullscreen ? "true" : "false"}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onDismiss();
        }
      }}
    >
      <section
        className="agents-mission-reader-sheet"
        data-fullscreen={isFullscreen ? "true" : "false"}
      >
        <header
          className="agents-mission-reader-header"
          onDoubleClick={(event) => {
            if ((event.target as HTMLElement).closest("button")) return;
            setIsFullscreen((prev) => !prev);
          }}
        >
          <div className="agents-mission-reader-title-group">
            {target.kind === "artifact" && plan && (
              <button
                type="button"
                className="agents-mission-reader-back"
                onClick={() => onChangeTarget({ kind: "plan", planId: plan.id })}
              >
                <ActionIcon name="chevronLeft" />
                <span>{t("agentsWorkspace.orchestrator.backToPlan")}</span>
              </button>
            )}
            <div className="agents-mission-reader-title-row">
              <h3>{heading}</h3>
              {target.kind === "plan" && plan && (
                <>
                  <span className="agents-mission-count-pill">{plan.autonomyLevel}</span>
                  <span
                    className="agents-orch-badge"
                    data-tone={
                      plan.status === "accepted"
                        ? "ok"
                        : plan.status === "awaiting_approval"
                          ? "warn"
                          : plan.status === "blocked" || plan.status === "needs_changes"
                          ? "warn"
                            : "accent"
                    }
                  >
                    {plan.status === "blocked" ? t(plan.preflightIssues?.length
                      ? "agentsWorkspace.evidence.planBlocked" : "agentsWorkspace.evidence.acceptanceBlocked")
                      : planStatusLabel(plan.status, plan.approved, t)}
                  </span>
                </>
              )}
              {target.kind === "artifact" && activeArtifact && activeDelegationForArtifact && (
                <>
                  <span className="agents-mission-count-pill">
                    {activeArtifact.targetRoleLabel} · {toolLabels[activeArtifact.targetTool]}
                  </span>
                  <span className="agents-mission-count-pill">
                    {stepModeLabel(activeDelegationForArtifact.mode, t)}
                  </span>
                  {activeDelegationForArtifact.beforeFingerprint
                    && activeDelegationForArtifact.beforeFingerprint !== "unavailable"
                    && activeDelegationForArtifact.afterFingerprint === activeDelegationForArtifact.beforeFingerprint
                    && activeDelegationForArtifact.mode !== "write"
                    && activeDelegationForArtifact.status === "completed"
                    && !activeDelegationForArtifact.contractViolation && (
                      <span className="agents-orch-badge" data-tone="ok">
                        {t("agentsWorkspace.orchestrator.zeroMutationVerified")}
                      </span>
                    )}
                </>
              )}
            </div>
          </div>

          <div className="agents-mission-reader-header-actions">
            {target.kind === "artifact" && activeArtifact && (
              <Button
                type="button"
                variant="secondary"
                size="small"
                onClick={() => onCopy(activeArtifact.content)}
              >
                {t("codeReview.copy")}
              </Button>
            )}
            <button
              type="button"
              className="agent-profile-sheet-close"
              aria-label={fullscreenLabel}
              aria-pressed={isFullscreen}
              title={fullscreenLabel}
              onClick={() => setIsFullscreen((prev) => !prev)}
            >
              <ActionIcon name={isFullscreen ? "collapse" : "expand"} />
            </button>
            <button
              type="button"
              className="agent-profile-sheet-close"
              data-modal-focus
              aria-label={t("agentsWorkspace.rosterClose")}
              title={t("agentsWorkspace.rosterClose")}
              onClick={onDismiss}
            >
              <ActionIcon name="close" />
            </button>
          </div>
        </header>

        <div className="agents-mission-reader-body">
          {target.kind === "artifact" && activeArtifact ? (
            <div className="agents-mission-reader-markdown">
              <AgentContentCanvas
                key={activeArtifact.id}
                text={activeArtifact.content}
                isStreaming={false}
                onCopy={onCopy}
                onOpenFilePath={onOpenFilePath}
                knownTables={knownTables}
                onLocateTable={onLocateTable}
                onOpenSqlInQuery={onOpenSqlInQuery}
                onRunInTerminal={onRunInTerminal}
                worktreePath={worktreePath}
                className="agents-chat-markdown"
              />
            </div>
          ) : target.kind === "artifact" ? (
            <p role="status">{t("agentsWorkspace.evidence.reportUnavailable")}</p>
          ) : plan ? (
            <div className="agents-mission-reader-sections">
              {Boolean(plan.preflightIssues?.length) && (
                <section className="agents-mission-reader-section" role="status">
                  <h4>{t("agentsWorkspace.evidence.planBlocked")}</h4>
                  <ul className="agents-mission-reader-ul">
                    {plan.preflightIssues?.map(({ stepId, reason }) => (
                      <li key={`${stepId ?? ""}:${reason}`}>
                        {stepId && plan.steps.find((step) => step.id === stepId)?.title
                          ? <>{plan.steps.find((step) => step.id === stepId)?.title} · </> : null}
                        {t(`agentsWorkspace.evidence.preflight.${reason}`)}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {plan.acceptanceCriteria.length > 0 && (
                <section className="agents-mission-reader-section">
                  <h4>{t("agentsWorkspace.orchestrator.doneCriteria")}</h4>
                  <ol className="agents-mission-reader-ol">
                    {plan.acceptanceCriteria.map((criterion, idx) => (
                      <li key={`reader-c-${idx}`}>{cleanListItemPrefix(criterion)}</li>
                    ))}
                  </ol>
                </section>
              )}

              {plan.constraints.length > 0 && (
                <section className="agents-mission-reader-section">
                  <h4>{t("agentsWorkspace.orchestrator.constraintsTitle")}</h4>
                  <ul className="agents-mission-reader-ul">
                    {plan.constraints.map((constraint, idx) => (
                      <li key={`reader-con-${idx}`}>{cleanListItemPrefix(constraint)}</li>
                    ))}
                  </ul>
                </section>
              )}

              {plan.steps.length > 0 && (
                <section className="agents-mission-reader-section">
                  <h4>{t("agentsWorkspace.mission.stepsTitle")}</h4>
                  <ul className="agents-mission-reader-steps">
                    {orderedPlanSteps(plan).map((step, idx) => {
                      const role = !step.localTest && sessions.find((s) => s.id === step.assigneeRoleId);
                      const identity = role ? resolveAgentIdentity(role) : null;
                      const artifactId = step.artifactId && delegations
                        .find((entry) => entry.artifact?.id === step.artifactId)?.artifact?.id;
                      const tone = step.contractViolation || step.state === "failed"
                        ? "danger"
                        : step.stale
                          ? "warn"
                          : step.state === "completed"
                            ? "ok"
                            : step.state === "running"
                              ? "accent"
                              : "neutral";
                      return (
                        <li key={step.id} className="agents-mission-reader-step-row">
                          <span className="agents-decision-step-idx">{idx + 1}</span>
                          {identity && (
                            <AgentAvatar
                              portraitId={identity.portraitId}
                              size="xs"
                              badge={step.state === "running" ? "running" : null}
                            />
                          )}
                          <div className="agents-mission-reader-step-copy">
                            <strong>{step.localTest ? t("agentPipeline.detail.test") : step.title}</strong>
                            <span>
                              {step.localTest ? t("agentPipeline.engine.local_test") : step.assigneeLabel}
                              {!step.localTest && step.assigneeTool ? ` · ${toolLabels[step.assigneeTool]}` : ""}{!step.localTest && step.assigneeModel && " · " + step.assigneeModel}
                              {" · "}
                              {stepModeLabel(step.mode, t)}
                              {step.crossEngine ? ` · ${t("agentsWorkspace.orchestrator.crossEngineBadge")}` : ""}
                            </span>
                          </div>
                          <span className="agents-orch-badge" data-tone={tone}>
                            {plan.status === "blocked" && step.state === "pending" && step.attempt === 0
                              ? t("agentsWorkspace.evidence.notDispatched") : stepStateLabel(step.state, step.stale, t)}
                          </span>
                          {artifactId && (
                            <button
                              type="button"
                              className="agents-orch-inline-link"
                              onClick={() => onChangeTarget({ kind: "artifact", artifactId })}
                            >
                              {t("agentsWorkspace.orchestrator.peekReport")}
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {verdict && (
                <section className="agents-mission-reader-section">
                  <div className="agents-mission-reader-verdict" data-verdict={verdict.verdict}>
                    <div className="agents-mission-verdict-head">
                      <strong>{verdict.verdict === "blocked" ? t("agentsWorkspace.evidence.acceptanceBlocked")
                        : t(`agentsWorkspace.orchestrator.verdict.${verdict.verdict}`)}</strong>
                      {verdict.diffFingerprint && (
                        <code className="agents-orch-fp">{verdict.diffFingerprint.slice(0, 8)}</code>
                      )}
                    </div>
                    <p className="agents-orch-verdict-summary">{verdict.summary}</p>
                    {Boolean(verdict.gateFailures?.length) && <ul className="agents-mission-reader-ul">
                      {verdict.gateFailures?.map((reason) => <li key={reason}>{reason}</li>)}
                    </ul>}
                    {verdict.verifiedCriteria.length > 0 && (
                      <>
                        <h4>{t("agentsWorkspace.evidence.leadReview")}</h4>
                        <ul className="agents-orch-verified-list">
                          {verdict.verifiedCriteria.map((vc, idx) => (
                            <li key={`reader-vc-${idx}`} data-passed={verdict.verdict === "accepted" ? vc.passed : undefined}>
                              <span className="agents-orch-vc-mark" aria-hidden="true">
                                {verdict.verdict === "accepted" ? (vc.passed ? "✓" : "✕") : "•"}
                              </span>
                              <div>
                                <strong>{cleanListItemPrefix(vc.criterion)}</strong>
                                {vc.evidence && <p>{vc.evidence}</p>}
                              </div>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                </section>
              )}
            </div>
          ) : null}
        </div>

        {!isFullscreen && <DialogGrip windowKey="mission-reader" minWidth={460} />}
      </section>
    </div>
  );

  return (
    <ModalSurface label={heading} onDismiss={() => {
      if (isFullscreen) setIsFullscreen(false);
      else onDismiss();
    }}>
      {content}
    </ModalSurface>
  );
}
