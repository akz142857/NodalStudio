import { DialogGrip } from "../../../design-system/DialogGrip";
import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import type { WorktreeBootstrapConfigPreview } from "../../../platform/agent-cli-driver";
import type { NativeAgentModelCatalog, NativeAgentToolStatus } from "../../../platform/agent-tools";
import { ActionIcon } from "../../ActionIcon";
import { formatCommandShortcut, usesAppleKeyboard } from "../../command-shortcuts";
import { isKeyboardComposing } from "../../keyboard-composition";
import type { AgentNativeTool, AgentWorkspaceDefaults } from "../../code-view/agents/agent-types";
import { AgentAvatar } from "../avatar";
import { AgentCapabilityPicker, type AgentCapabilityUpdate } from "../model-picker/AgentCapabilityPicker";
import type { ResolvedAgentRuntime } from "../model-picker/engine-capabilities";
import {
  COMPARE_RUN_MAX_CANDIDATES,
  COMPARE_RUN_MIN_CANDIDATES,
  type CompareAgentOption,
} from "./compare-run";

type CompareRuntimeOverrides = Partial<Pick<ResolvedAgentRuntime, "model" | "reasoningEffort" | "fastMode" | "cliSandbox">>;
const SPECIALIST_SEARCH_THRESHOLD = 6;

export interface AgentCompareLaunchRequest {
  prompt: string;
  agents: Array<{ id: string; overrides?: CompareRuntimeOverrides }>;
}

export function AgentCompareModal({
  initialPrompt,
  baseCommit,
  baseBranch,
  bootstrapConfig,
  agents,
  nativeTools,
  toolLabels,
  workspaceDefaults,
  catalogs,
  onLoadCatalog,
  refreshingTool,
  onRefreshModels,
  launching,
  onDismiss,
  onLaunch,
}: {
  initialPrompt: string;
  baseCommit: string | null;
  baseBranch: string | null;
  bootstrapConfig: WorktreeBootstrapConfigPreview | null;
  agents: readonly CompareAgentOption[];
  nativeTools?: readonly NativeAgentToolStatus[];
  toolLabels: Record<AgentNativeTool, string>;
  workspaceDefaults: AgentWorkspaceDefaults;
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>;
  onLoadCatalog: (tool: AgentNativeTool) => void;
  refreshingTool?: AgentNativeTool | null;
  onRefreshModels?: (tool: AgentNativeTool) => void;
  launching: boolean;
  onDismiss: () => void;
  onLaunch: (request: AgentCompareLaunchRequest) => Promise<string | null>;
}) {
  const { t } = useI18n();
  const appleKeyboard = usesAppleKeyboard();
  const [prompt, setPrompt] = useState(initialPrompt);
  const [checkedAgentIds, setCheckedAgentIds] = useState<string[]>([]);
  const [openPickerId, setOpenPickerId] = useState<string | null>(null);
  const [popupHost, setPopupHost] = useState<HTMLDivElement | null>(null);
  const [agentSearch, setAgentSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const selectionFocusRef = useRef<HTMLInputElement | null>(null);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const dialogId = useId();
  const [overrides, setOverrides] = useState<Record<string, CompareRuntimeOverrides>>({});
  const selectedAgents = agents.filter((agent) => checkedAgentIds.includes(agent.id));
  const selectionFull = selectedAgents.length >= COMPARE_RUN_MAX_CANDIDATES;
  const showSearch = agents.length > SPECIALIST_SEARCH_THRESHOLD;
  const search = showSearch ? agentSearch.trim().toLocaleLowerCase() : "";
  const unselectedAgents = showSearch ? agents.filter((agent) => !checkedAgentIds.includes(agent.id)
    && [agent.label, toolLabels[agent.runtime.tool]].some((label) => label.toLocaleLowerCase().includes(search))) : [];
  const visibleAgents = showSearch ? [...selectedAgents, ...unselectedAgents] : agents;
  const selectionStatus = selectionFull && agents.length > COMPARE_RUN_MAX_CANDIDATES
    ? t("agentsWorkspace.compare.selectionFull", { max: COMPARE_RUN_MAX_CANDIDATES })
    : t("agentsWorkspace.compare.selectedCount", {
      count: selectedAgents.length,
      max: COMPARE_RUN_MAX_CANDIDATES,
    });

  useLayoutEffect(() => {
    const input = selectionFocusRef.current;
    if (!input) return;
    selectionFocusRef.current = null;
    (input.isConnected ? input : searchRef.current)?.focus({ preventScroll: true });
  }, [checkedAgentIds]);

  function toggleAgent(agent: CompareAgentOption, input: HTMLInputElement) {
    if (showSearch && document.activeElement === input) selectionFocusRef.current = input;
    const selectedIds = selectedAgents.map(({ id }) => id);
    if (selectedIds.includes(agent.id)) {
      setCheckedAgentIds(selectedIds.filter((id) => id !== agent.id));
      if (openPickerId === agent.id) setOpenPickerId(null);
    } else if (!selectionFull) {
      setCheckedAgentIds([...selectedIds, agent.id]);
      onLoadCatalog(agent.runtime.tool);
    }
  }

  const hasBootstrapRules = Boolean(
    bootstrapConfig && bootstrapConfig.configSources.length > 0,
  );
  const canLaunch = !launching
    && prompt.trim().length > 0
    && selectedAgents.length >= COMPARE_RUN_MIN_CANDIDATES;

  async function launchComparison() {
    if (!canLaunch) return;
    setLaunchError(null);
    setOpenPickerId(null);
    const error = await onLaunch({
      prompt: prompt.trim(),
      agents: selectedAgents.map(({ id }) => ({ id, overrides: overrides[id] })),
    });
    if (error) setLaunchError(error);
  }

  function handleShortcut(event: KeyboardEvent<HTMLDivElement>) {
    const hasCommand = appleKeyboard ? event.metaKey : event.ctrlKey;
    if (openPickerId || event.key !== "Enter" || !hasCommand || event.shiftKey || event.altKey
      || event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void launchComparison();
  }

  function updateAgentSettings(agentId: string, update: AgentCapabilityUpdate) {
    const { reasoningEffort, fastMode, cliSandbox } = update.runtime;
    setOverrides((previous) => ({
      ...previous,
      [agentId]: {
        model: update.model,
        reasoningEffort,
        fastMode,
        cliSandbox: cliSandbox === "inherit" ? undefined : cliSandbox,
      },
    }));
  }

  return (
    <ModalSurface
      labelledBy={`${dialogId}-title`}
      describedBy={`${dialogId}-description`}
      onDismiss={() => { if (!launching) onDismiss(); }}
    >
      <div className="agents-compare-backdrop" ref={setPopupHost}>
        <div className="agents-compare-modal" onKeyDown={handleShortcut}>
          <header className="agents-compare-modal-header">
            <h3 id={`${dialogId}-title`}>{t("agentsWorkspace.compare.modalTitle")}</h3>
            <p id={`${dialogId}-description`}>{t("agentsWorkspace.compare.modalSubtitle")}</p>
          </header>

          <div className="agents-compare-modal-body">
            <label className="agents-compare-field">
              <span className="agents-compare-field-label">{t("agentsWorkspace.compare.promptLabel")}</span>
              <textarea
                className="agents-compare-textarea"
                rows={3}
                wrap="soft"
                data-modal-focus
                value={prompt}
                required
                disabled={launching}
                placeholder={t("agentsWorkspace.compare.promptPlaceholder")}
                onChange={(event) => setPrompt(event.currentTarget.value)}
              />
            </label>

            <section aria-labelledby={`${dialogId}-agents`}>
              <div className="agents-compare-candidate-heading">
                <h4 className="agents-compare-field-label" id={`${dialogId}-agents`}>
                  {t("agentsWorkspace.compare.candidatesLabel")}
                </h4>
                <span className="agents-compare-selection-count" role="status" id={`${dialogId}-selection-status`}>
                  {selectionStatus}
                </span>
              </div>

              {agents.length < COMPARE_RUN_MIN_CANDIDATES && (
                <p className="agents-compare-selection-hint">{t("agentsWorkspace.compare.needAgents")}</p>
              )}

              {showSearch && (
                <label className="agents-compare-agent-search">
                  <ActionIcon name="search" />
                  <input
                    type="search"
                    ref={searchRef}
                    aria-label={t("agentsWorkspace.compare.searchAgents")}
                    placeholder={t("agentsWorkspace.compare.searchAgents")}
                    value={agentSearch}
                    disabled={launching}
                    onChange={(event) => setAgentSearch(event.currentTarget.value)}
                  />
                </label>
              )}

              {visibleAgents.length > 0 && (
                <ul className="agents-compare-candidate-list" data-scrollable={showSearch || undefined}>
                  {visibleAgents.map((agent, index) => {
                    const checked = checkedAgentIds.includes(agent.id);
                    const pinned = showSearch && checked;
                    const id = `${dialogId}-agent-${agent.id}`;
                    const override = overrides[agent.id];
                    const runtime: ResolvedAgentRuntime = {
                      ...agent.runtime,
                      model: override?.model === undefined ? agent.runtime.model : override.model,
                      reasoningEffort: override?.reasoningEffort ?? agent.runtime.reasoningEffort,
                      fastMode: override?.fastMode ?? agent.runtime.fastMode,
                      cliSandbox: override?.cliSandbox ?? agent.runtime.cliSandbox,
                      rawCliSandbox: override?.cliSandbox ?? agent.runtime.rawCliSandbox,
                    };
                    const atLimit = selectionFull && !checked;

                    return (
                      <li
                        key={agent.id}
                        data-pinned={pinned || undefined}
                        style={pinned ? { "--agents-compare-pinned-index": index } as CSSProperties : undefined}
                      >
                        <div className="agents-compare-candidate-row">
                          <label className="agents-compare-candidate-select">
                            <input
                              type="checkbox"
                              aria-labelledby={`${id}-name`}
                              aria-describedby={atLimit ? `${id}-engine ${dialogId}-selection-status` : `${id}-engine`}
                              checked={checked}
                              disabled={launching || atLimit}
                              onChange={(event) => toggleAgent(agent, event.currentTarget)}
                            />
                            <span className="agents-compare-candidate-avatar" aria-hidden="true">
                              <AgentAvatar portraitId={agent.portraitId} size="sm" />
                            </span>
                            <span className="agents-compare-candidate-label">
                              <span className="agents-compare-candidate-name" id={`${id}-name`}>{agent.label}</span>
                              <span className="agents-compare-candidate-engine" id={`${id}-engine`}>
                                {toolLabels[runtime.tool]}
                              </span>
                            </span>
                          </label>
                          {checked && (
                            <AgentCapabilityPicker
                              open={openPickerId === agent.id && !launching}
                              onOpenChange={(open) => {
                                setOpenPickerId((current) => open ? agent.id : current === agent.id ? null : current);
                              }}
                              resolved={runtime}
                              workspaceDefaults={workspaceDefaults}
                              nativeTools={nativeTools}
                              toolLabels={toolLabels}
                              catalogs={catalogs}
                              refreshingTool={refreshingTool}
                              onRefreshModels={onRefreshModels}
                              onChange={(change) => updateAgentSettings(agent.id, change)}
                              portalHost={popupHost}
                              triggerLabel={t("agentsWorkspace.compare.agentSettings", { agent: agent.label })}
                              disabled={launching}
                            />
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              {search && unselectedAgents.length === 0 && (
                <p className="agents-compare-selection-hint" role="status">
                  {t(visibleAgents.length > 0 ? "agentsWorkspace.compare.noOtherAgents" : "agentsWorkspace.compare.noAgents")}
                </p>
              )}
            </section>
          </div>

          <footer className="agents-compare-modal-footer">
            {launchError && (
              <div className="agents-compare-launch-error" role="alert">
                <ActionIcon name="warning" />
                <span>{launchError}</span>
              </div>
            )}
            <div className="agents-compare-baseline">
              <span className="agents-compare-baseline-ref">
                <ActionIcon name="git" />
                <span>{t("agentsWorkspace.compare.baseCommitLabel")}</span>
                <code title={baseCommit ?? undefined}>
                  {baseBranch ? `${baseBranch}@` : ""}{(baseCommit ?? "HEAD").slice(0, 8)}
                </code>
              </span>
              {hasBootstrapRules && bootstrapConfig && (
                <span title={t("agentsWorkspace.worktreeBootstrapSources", { sources: bootstrapConfig.configSources.join(", ") })}>
                  {t("agentsWorkspace.worktreeBootstrapBadge", {
                    copy: bootstrapConfig.copyPatterns.length,
                    symlink: bootstrapConfig.symlinkPaths.length,
                  })}
                </span>
              )}
            </div>
            <div className="agents-compare-footer-actions">
              <Button type="button" variant="secondary" size="small" disabled={launching} onClick={onDismiss}>
                {t("agentsWorkspace.rosterCancel")}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="small"
                disabled={!canLaunch}
                busy={launching}
                aria-keyshortcuts={appleKeyboard ? "Meta+Enter" : "Control+Enter"}
                title={canLaunch ? formatCommandShortcut("Mod+Enter", appleKeyboard) : undefined}
                onClick={() => void launchComparison()}
              >
                {launching
                  ? t("agentsWorkspace.compare.starting")
                  : t("agentsWorkspace.compare.startAction")}
              </Button>
            </div>
          </footer>
          <DialogGrip windowKey="agent-compare" minWidth={560} />
        </div>
      </div>
    </ModalSurface>
  );
}
