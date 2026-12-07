import { useEffect, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { useI18n } from "../../../i18n";
import type { WorktreeBootstrapConfigPreview } from "../../../platform/agent-cli-driver";
import type { NativeAgentToolStatus } from "../../../platform/agent-tools";
import { ActionIcon } from "../../ActionIcon";
import type { AgentNativeTool } from "../../code-view/agents/agent-types";
import { AgentEngineBrandIcon } from "../model-picker/AgentEngineBrandIcon";
import {
  COMPARE_RUN_MAX_CANDIDATES,
  COMPARE_RUN_MIN_CANDIDATES,
  STREAMABLE_COMPARE_TOOLS,
  buildDefaultCompareCandidates,
  type CompareDraftCandidate,
} from "./compare-run";

export interface AgentCompareLaunchRequest {
  prompt: string;
  candidates: CompareDraftCandidate[];
}

export function AgentCompareModal({
  initialPrompt,
  baseCommit,
  baseBranch,
  bootstrapConfig,
  nativeTools,
  defaultTool,
  toolLabels,
  launching,
  onDismiss,
  onLaunch,
}: {
  initialPrompt: string;
  baseCommit: string | null;
  baseBranch: string | null;
  bootstrapConfig: WorktreeBootstrapConfigPreview | null;
  nativeTools: readonly NativeAgentToolStatus[];
  defaultTool: AgentNativeTool;
  toolLabels: Record<AgentNativeTool, string>;
  launching: boolean;
  onDismiss: () => void;
  onLaunch: (request: AgentCompareLaunchRequest) => void;
}) {
  const { t } = useI18n();
  const [prompt, setPrompt] = useState(initialPrompt);
  const [candidates, setCandidates] = useState<CompareDraftCandidate[]>(() =>
    buildDefaultCompareCandidates(nativeTools, defaultTool, toolLabels),
  );
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && !launching) {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [launching, onDismiss]);

  const installedSet = new Set(
    nativeTools.filter((item) => item.available).map((item) => item.id),
  );

  function updateCandidate(id: string, patch: Partial<CompareDraftCandidate>) {
    setCandidates((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  }

  function addCandidate() {
    if (candidates.length >= COMPARE_RUN_MAX_CANDIDATES) return;
    const usedTools = new Set(candidates.map((c) => c.tool));
    const nextTool = STREAMABLE_COMPARE_TOOLS.find(
      (tool) => installedSet.has(tool) && !usedTools.has(tool),
    ) ?? candidates[0]?.tool ?? "claude_code";
    const index = candidates.length + 1;
    setCandidates((prev) => [
      ...prev,
      {
        id: `cand-${Date.now().toString(36)}-${index}`,
        label: `${toolLabels[nextTool] ?? nextTool} #${index}`,
        tool: nextTool,
        model: null,
      },
    ]);
  }

  function removeCandidate(id: string) {
    if (candidates.length <= COMPARE_RUN_MIN_CANDIDATES) return;
    setCandidates((prev) => prev.filter((item) => item.id !== id));
  }

  const hasBootstrapRules = Boolean(
    bootstrapConfig && bootstrapConfig.configSources.length > 0,
  );
  const canLaunch = !launching
    && prompt.trim().length > 0
    && candidates.length >= COMPARE_RUN_MIN_CANDIDATES
    && candidates.every((c) => c.label.trim().length > 0);

  return (
    <div
      className="agents-compare-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !launching) {
          onDismiss();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="agents-compare-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("agentsWorkspace.compare.modalTitle")}
      >
        <header className="agents-compare-modal-header">
          <div className="agents-compare-modal-title-group">
            <h3>{t("agentsWorkspace.compare.modalTitle")}</h3>
            <p>{t("agentsWorkspace.compare.modalSubtitle")}</p>
          </div>
          <button
            type="button"
            className="agents-compare-close-btn"
            aria-label={t("agentsWorkspace.compare.dismiss")}
            disabled={launching}
            onClick={onDismiss}
          >
            <ActionIcon name="close" />
          </button>
        </header>

        <div className="agents-compare-meta-strip">
          <span className="agents-compare-meta-pill">
            <ActionIcon name="git" />
            <span>
              {t("agentsWorkspace.compare.baseCommitLabel")}:{" "}
              <code>{baseBranch ? `${baseBranch}@` : ""}{(baseCommit ?? "HEAD").slice(0, 8)}</code>
            </span>
          </span>
          <span
            className="agents-compare-meta-pill"
            data-tone={hasBootstrapRules ? "active" : "muted"}
            title={
              hasBootstrapRules && bootstrapConfig
                ? t("agentsWorkspace.worktreeBootstrapSources", {
                  sources: bootstrapConfig.configSources.join(", "),
                })
                : undefined
            }
          >
            <ActionIcon name="folder" />
            <span>
              {hasBootstrapRules && bootstrapConfig
                ? t("agentsWorkspace.worktreeBootstrapBadge", {
                  copy: bootstrapConfig.copyPatterns.length,
                  symlink: bootstrapConfig.symlinkPaths.length,
                })
                : t("agentsWorkspace.worktreeBootstrapNone")}
            </span>
          </span>
        </div>

        <div className="agents-compare-modal-body">
          <label className="agents-compare-field">
            <span className="agents-compare-field-label">
              {t("agentsWorkspace.compare.promptLabel")}
            </span>
            <textarea
              className="agents-compare-textarea"
              rows={4}
              value={prompt}
              disabled={launching}
              placeholder={t("agentsWorkspace.compare.promptPlaceholder")}
              onChange={(event) => setPrompt(event.currentTarget.value)}
            />
          </label>

          <div className="agents-compare-candidates-section">
            <div className="agents-compare-section-row">
              <span className="agents-compare-field-label">
                {t("agentsWorkspace.compare.candidatesLabel")}
              </span>
              {candidates.length < COMPARE_RUN_MAX_CANDIDATES && (
                <button
                  type="button"
                  className="agents-workspace-link-btn"
                  disabled={launching}
                  onClick={addCandidate}
                >
                  + {t("agentsWorkspace.compare.addCandidate")}
                </button>
              )}
            </div>

            <div className="agents-compare-candidate-list">
              {candidates.map((candidate, index) => {
                const installed = installedSet.size === 0 || installedSet.has(candidate.tool);
                return (
                  <div key={candidate.id} className="agents-compare-candidate-row">
                    <span className="agents-compare-candidate-index">{index + 1}</span>
                    <span className="agents-compare-engine-icon" aria-hidden="true">
                      <AgentEngineBrandIcon tool={candidate.tool} />
                    </span>
                    <input
                      type="text"
                      className="agents-compare-input agents-compare-label-input"
                      value={candidate.label}
                      disabled={launching}
                      placeholder={t("agentsWorkspace.compare.candidateNamePlaceholder")}
                      aria-label={`${t("agentsWorkspace.compare.candidateNamePlaceholder")} ${index + 1}`}
                      onChange={(event) =>
                        updateCandidate(candidate.id, { label: event.currentTarget.value })
                      }
                    />
                    <select
                      className="agents-compare-select"
                      value={candidate.tool}
                      disabled={launching}
                      aria-label={`Engine ${index + 1}`}
                      onChange={(event) => {
                        const nextTool = event.currentTarget.value as AgentNativeTool;
                        updateCandidate(candidate.id, { tool: nextTool });
                      }}
                    >
                      {STREAMABLE_COMPARE_TOOLS.map((tool) => (
                        <option key={tool} value={tool}>
                          {toolLabels[tool] ?? tool}
                          {installedSet.size > 0 && !installedSet.has(tool)
                            ? ` (${t("agentsWorkspace.compare.notInstalledHint")})`
                            : ""}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      className="agents-compare-input agents-compare-model-input"
                      value={candidate.model ?? ""}
                      disabled={launching}
                      placeholder={t("agentsWorkspace.compare.modelPlaceholder")}
                      aria-label={`${t("agentsWorkspace.compare.modelPlaceholder")} ${index + 1}`}
                      onChange={(event) =>
                        updateCandidate(candidate.id, {
                          model: event.currentTarget.value.trim() || null,
                        })
                      }
                    />
                    {candidates.length > COMPARE_RUN_MIN_CANDIDATES && (
                      <button
                        type="button"
                        className="agents-compare-remove-btn"
                        aria-label={t("agentsWorkspace.compare.removeCandidate")}
                        title={t("agentsWorkspace.compare.removeCandidate")}
                        disabled={launching}
                        onClick={() => removeCandidate(candidate.id)}
                      >
                        <ActionIcon name="close" />
                      </button>
                    )}
                    {!installed && (
                      <span className="agents-compare-uninstalled-note">
                        {t("agentsWorkspace.compare.notInstalledHint")}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <footer className="agents-compare-modal-footer">
          <Button
            type="button"
            variant="secondary"
            size="small"
            disabled={launching}
            onClick={onDismiss}
          >
            {t("agentsWorkspace.rosterCancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="small"
            disabled={!canLaunch}
            onClick={() =>
              onLaunch({
                prompt: prompt.trim(),
                candidates: candidates.map((c) => ({
                  ...c,
                  label: c.label.trim(),
                })),
              })
            }
          >
            {launching
              ? t("agentsWorkspace.compare.starting")
              : t("agentsWorkspace.compare.startAction")}
          </Button>
        </footer>
      </div>
    </div>
  );
}
