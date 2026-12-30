import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { useI18n } from "../../../i18n";
import {
  cancelAgentChatRequest,
  extractEndpointHost,
  getAgentConnectionSecretStatuses,
  parseAgentError,
  sendAgentChatCompletion,
  type AgentChatMessage,
} from "../../../platform/agent-models";
import type { CodeReviewPlatform } from "../../../platform/code-review";
import type { CompiledAgentDbContext } from "../../agents/agent-db-context";
import { IconButton } from "../../IconButton";
import { AgentContextPreviewDialog, type PreparedAgentSend } from "./AgentContextPreviewDialog";
import { AgentHandoffSection } from "./AgentHandoffSection";
import { buildAgentSystemPrompt, parseAgentSpawnProposals } from "./agent-proposals";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  createLeadAgent,
  createSpecialistAgent,
  generateAgentRecordId,
  listAgentConnections,
  listAgentRoles,
  listAgentRuns,
  saveAgentRole,
  saveAgentRun,
} from "./agent-storage";
import {
  LEAD_AGENT_ID,
  type AgentConnectionRecord,
  type AgentContextItemSummary,
  type AgentRoleKey,
  type AgentRoleRecord,
  type AgentRunRecord,
  type AgentSpawnProposal,
} from "./agent-types";
import { exceedsCodeToolLimit } from "../code-text-limits";
import "./agent-panel.css";

const MAX_FILE_CHARS = 12_000;
const MAX_TOTAL_CONTEXT_CHARS = 28_000;

export function CodeReviewAgentsPanel({
  layout = "sidebar",
  projectId,
  projectName = "",
  repoKey,
  worktreePath = null,
  activePath,
  changedPaths,
  baseCommit,
  targetCommit,
  api,
  controlledRoleKey,
  onSelectRoleKey,
  controlledTaskId,
  onSelectTaskId,
  controlledPanelTab,
  onPanelTabChange,
  databaseContext,
  controlledIncludeChangedSummary,
  hideRoleTabs = false,
  hideModeTabs = false,
  onCopy,
  onOpenModelSettings,
}: {
  layout?: "sidebar" | "workspace";
  projectId: string;
  projectName?: string;
  repoKey: string;
  worktreePath?: string | null;
  activePath?: string;
  changedPaths: readonly string[];
  baseCommit: string | null;
  targetCommit: string | null;
  api: CodeReviewPlatform;
  controlledRoleKey?: AgentRoleKey;
  onSelectRoleKey?: (key: AgentRoleKey) => void;
  controlledTaskId?: string;
  onSelectTaskId?: (taskId: string) => void;
  controlledPanelTab?: "chat" | "handoff";
  onPanelTabChange?: (tab: "chat" | "handoff") => void;
  databaseContext?: CompiledAgentDbContext;
  controlledIncludeChangedSummary?: boolean;
  hideRoleTabs?: boolean;
  hideModeTabs?: boolean;
  onCopy: (text: string, notice?: string) => void;
  onOpenModelSettings?: () => void;
}) {
  const { t } = useI18n();
  const [panelTabByRole, setPanelTabByRole] = useState<Record<string, "chat" | "handoff">>({});
  const [connections, setConnections] = useState<AgentConnectionRecord[]>([]);
  const [secretStatuses, setSecretStatuses] = useState<Record<string, boolean>>({});
  const [savedRoles, setSavedRoles] = useState<AgentRoleRecord[]>([]);
  const [runs, setRuns] = useState<AgentRunRecord[]>([]);
  const [internalRoleKey, setInternalRoleKey] = useState<AgentRoleKey>(LEAD_AGENT_ID);
  const requestedRoleKey = controlledRoleKey ?? internalRoleKey;

  const setSelectedRoleKey = (key: AgentRoleKey) => {
    setInternalRoleKey(key);
    onSelectRoleKey?.(key);
  };

  // Per-run selection (starts from agent default; editing creates a one-time override).
  const [selectedConnectionId, setSelectedConnectionId] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [prompt, setPrompt] = useState("");
  const [includeActiveFile, setIncludeActiveFile] = useState(true);
  const [internalIncludeChangedSummary, setInternalIncludeChangedSummary] = useState(true);
  const includeChangedSummary = controlledIncludeChangedSummary ?? internalIncludeChangedSummary;
  const setIncludeChangedSummary = (next: boolean) => setInternalIncludeChangedSummary(next);

  const [prepared, setPrepared] = useState<PreparedAgentSend | null>(null);
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const initializedRoleRef = useRef<string>("");
  const lastRoleScopeRef = useRef<string>("");
  const userPickedInRoleRef = useRef<string>("");

  useEffect(() => {
    let active = true;
    const load = async () => {
      const [conns, roles, runList] = await Promise.all([
        listAgentConnections(),
        listAgentRoles(repoKey),
        listAgentRuns(repoKey),
      ]);
      if (!active) return;
      setConnections(conns);
      setSavedRoles(roles);
      setRuns(runList);
      if (conns.length > 0) {
        const statuses = await getAgentConnectionSecretStatuses(conns.map((c) => c.id));
        if (active) setSecretStatuses(statuses);
      } else {
        setSecretStatuses({});
      }
    };
    void load();
    const onChange = () => {
      void load();
    };
    window.addEventListener(AGENT_RECORDS_CHANGED_EVENT, onChange);
    return () => {
      active = false;
      window.removeEventListener(AGENT_RECORDS_CHANGED_EVENT, onChange);
    };
  }, [repoKey]);

  const effectiveRoles = useMemo<AgentRoleRecord[]>(() => {
    const savedLead = savedRoles.find((r) => r.id === LEAD_AGENT_ID || r.isLead);
    const lead = savedLead
      ? { ...savedLead, id: LEAD_AGENT_ID, roleKey: LEAD_AGENT_ID, isLead: true }
      : createLeadAgent(repoKey, t("agentsWorkspace.leadAgent"), t("agentsWorkspace.leadAgentMandate"));
    const specialists = savedRoles.filter((r) => r.id !== LEAD_AGENT_ID && !r.isLead);
    return [lead, ...specialists];
  }, [repoKey, savedRoles, t]);

  const currentRole = useMemo<AgentRoleRecord>(() => {
    const found = effectiveRoles.find((r) => r.id === requestedRoleKey || r.roleKey === requestedRoleKey);
    return found ?? effectiveRoles[0];
  }, [effectiveRoles, requestedRoleKey]);

  const selectedRoleKey = currentRole.id;
  const defaultTabForRole: "chat" | "handoff" = !currentRole.isLead && currentRole.mode === "native_agent" ? "handoff" : "chat";
  const panelTab = controlledPanelTab ?? panelTabByRole[selectedRoleKey] ?? defaultTabForRole;
  const setPanelTab = (next: "chat" | "handoff") => {
    setPanelTabByRole((prev) => ({ ...prev, [selectedRoleKey]: next }));
    onPanelTabChange?.(next);
  };

  // Sync per-run dropdowns when switching agent or loading defaults for the first time.
  useEffect(() => {
    const roleScope = `${repoKey}:${selectedRoleKey}`;
    const savedDefaultKey = `${currentRole.connectionId ?? ""}:${currentRole.model ?? ""}`;
    const syncKey = `${roleScope}:${savedDefaultKey}:${connections.length}`;
    if (initializedRoleRef.current === syncKey) return;
    const prevSyncKey = initializedRoleRef.current;
    const prevRoleScope = lastRoleScopeRef.current;
    initializedRoleRef.current = syncKey;
    lastRoleScopeRef.current = roleScope;

    const preserveUserChoice = prevRoleScope === roleScope
      && prevSyncKey.startsWith(`${roleScope}:${savedDefaultKey}:`)
      && userPickedInRoleRef.current === roleScope;
    if (preserveUserChoice) return;

    const defaultConn = currentRole.connectionId && connections.some((c) => c.id === currentRole.connectionId)
      ? currentRole.connectionId
      : (connections[0]?.id ?? "");
    const connObj = connections.find((c) => c.id === defaultConn);
    const defaultModel = currentRole.model || connObj?.defaultModel || connObj?.availableModels[0] || "";
    setSelectedConnectionId(defaultConn);
    setSelectedModel(defaultModel);
  }, [connections, currentRole.connectionId, currentRole.model, repoKey, selectedRoleKey]);

  const selectedConnection = useMemo(
    () => connections.find((c) => c.id === selectedConnectionId) ?? null,
    [connections, selectedConnectionId],
  );

  const isOverride = Boolean(
    selectedConnectionId
    && (
      selectedConnectionId !== (currentRole.connectionId ?? "")
      || selectedModel.trim() !== (currentRole.model ?? "")
    ),
  );

  const hasSavedDefault = Boolean(currentRole.connectionId);
  const selectedConnectionHasKey = selectedConnection ? Boolean(secretStatuses[selectedConnection.id]) : false;

  async function handleSaveRoleDefault() {
    if (!selectedConnectionId || !selectedModel.trim()) return;
    const trimmedModel = selectedModel.trim();
    const updated: AgentRoleRecord = {
      ...currentRole,
      mode: "model_api",
      connectionId: selectedConnectionId,
      model: trimmedModel,
    };
    const roleScope = `${repoKey}:${selectedRoleKey}`;
    initializedRoleRef.current = `${roleScope}:${selectedConnectionId}:${trimmedModel}:${connections.length}`;
    lastRoleScopeRef.current = roleScope;
    await saveAgentRole(updated);
    setSavedRoles((prev) => {
      const exists = prev.some((r) => r.id === updated.id || (updated.isLead && r.isLead));
      return exists
        ? prev.map((r) => (r.id === updated.id || (updated.isLead && r.isLead) ? updated : r))
        : [...prev, updated];
    });
    setStatusNotice({
      kind: "ok",
      text: t("codeReview.agents.roleDefaultSaved", { role: currentRole.label }),
    });
  }

  async function handleAdoptProposal(proposal: AgentSpawnProposal) {
    const existing = effectiveRoles.find(
      (r) => r.label.trim().toLowerCase() === proposal.label.trim().toLowerCase(),
    );
    if (existing) {
      setSelectedRoleKey(existing.id);
      return;
    }
    const defaultConn = connections[0] ?? null;
    const nextRole = createSpecialistAgent({
      repoKey,
      label: proposal.label,
      mandate: proposal.mandate,
      mode: proposal.mode,
      connectionId: proposal.mode === "model_api" ? (defaultConn?.id ?? null) : null,
      model: proposal.mode === "model_api" ? (proposal.suggestedModel ?? defaultConn?.defaultModel ?? null) : null,
      nativeTool: proposal.mode === "native_agent" ? (proposal.nativeTool ?? "codex") : null,
      createdBy: "lead_suggestion",
    });
    await saveAgentRole(nextRole);
    setSelectedRoleKey(nextRole.id);
    setStatusNotice({
      kind: "ok",
      text: `${nextRole.label} · ${t("agentsWorkspace.proposalAdopted")}`,
    });
  }

  async function handlePrepareSend() {
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt || !selectedConnection) return;
    const model = selectedModel.trim() || selectedConnection.defaultModel;
    if (!model) {
      setStatusNotice({ kind: "error", text: t("codeReview.agents.modelRequired") });
      return;
    }
    const endpointHost = extractEndpointHost(selectedConnection.endpoint) ?? selectedConnection.endpoint;
    setStatusNotice(null);

    const contextSummary: AgentContextItemSummary[] = [];
    const contextBlocks: string[] = [];
    let usedChars = 0;

    if (databaseContext && databaseContext.markdown.trim()) {
      const budget = Math.max(0, MAX_TOTAL_CONTEXT_CHARS - usedChars);
      const truncated = databaseContext.truncated || databaseContext.markdown.length > budget;
      const slice = databaseContext.markdown.length > budget
        ? databaseContext.markdown.slice(0, budget)
        : databaseContext.markdown;
      usedChars += slice.length;
      for (const item of databaseContext.summary) {
        contextSummary.push({
          ...item,
          truncated: item.truncated || truncated,
          charCount: slice.length,
        });
      }
      contextBlocks.push(slice);
    }

    if (includeActiveFile && activePath && usedChars < MAX_TOTAL_CONTEXT_CHARS) {
      try {
        const fileRes = await api.file(projectId, activePath, false);
        const text = fileRes.after?.state === "text" ? fileRes.after.text : "";
        if (fileRes.after.state === "tooLarge" || exceedsCodeToolLimit(text)) {
          setStatusNotice({ kind: "error", text: t("codeReview.agents.fileLimit") });
          return;
        }
        if (text) {
          const budget = Math.min(MAX_FILE_CHARS, MAX_TOTAL_CONTEXT_CHARS - usedChars);
          const truncated = text.length > budget;
          const slice = truncated ? text.slice(0, budget) : text;
          usedChars += slice.length;
          contextSummary.push({
            kind: "file",
            path: activePath,
            truncated,
            charCount: slice.length,
          });
          contextBlocks.push(`### File: ${activePath}${truncated ? " (truncated)" : ""}\n\`\`\`\n${slice}\n\`\`\``);
        }
      } catch {
        // Ignore unreadable active file and continue with remaining context.
      }
    }

    if (includeChangedSummary && changedPaths.length > 0 && usedChars < MAX_TOTAL_CONTEXT_CHARS) {
      const listText = changedPaths.slice(0, 50).map((p) => `- ${p}`).join("\n");
      const truncated = changedPaths.length > 50;
      contextSummary.push({
        kind: "diff",
        path: t("codeReview.agents.changedFilesSummary", { count: changedPaths.length }),
        truncated,
        charCount: listText.length,
      });
      contextBlocks.push(`### Changed files (${changedPaths.length})\n${listText}`);
    }

    setPrepared({
      connectionId: selectedConnection.id,
      connectionName: selectedConnection.name,
      provider: selectedConnection.provider,
      endpoint: selectedConnection.endpoint,
      endpointHost,
      model,
      isOverride: hasSavedDefault && isOverride,
      prompt: trimmedPrompt,
      contextText: contextBlocks.join("\n\n"),
      contextSummary,
      baseCommit,
      targetCommit,
    });
  }

  async function handleConfirmSend() {
    if (!prepared) return;
    const requestId = generateAgentRecordId("req");
    const runId = generateAgentRecordId("run");
    const startedAt = new Date().toISOString();

    const initialRun: AgentRunRecord = {
      id: runId,
      repoKey,
      taskId: controlledTaskId || null,
      roleId: currentRole.id,
      roleLabel: currentRole.label,
      mode: "model_api",
      isOverride: prepared.isOverride,
      connectionId: prepared.connectionId,
      connectionName: prepared.connectionName,
      provider: prepared.provider,
      model: prepared.model,
      endpointHost: prepared.endpointHost,
      baseCommit: prepared.baseCommit,
      targetCommit: prepared.targetCommit,
      prompt: prepared.prompt,
      contextSummary: prepared.contextSummary,
      responseText: null,
      status: "running",
      errorCode: null,
      errorMessage: null,
      startedAt,
      completedAt: null,
    };

    setPrepared(null);
    setActiveRequestId(requestId);
    setStatusNotice(null);
    await saveAgentRun(initialRun);

    const messages: AgentChatMessage[] = [
      {
        role: "system",
        content: buildAgentSystemPrompt(currentRole),
      },
      {
        role: "user",
        content: prepared.contextText
          ? `${prepared.prompt}\n\n---\nContext:\n${prepared.contextText}`
          : prepared.prompt,
      },
    ];

    try {
      const response = await sendAgentChatCompletion({
        requestId,
        connectionId: prepared.connectionId,
        provider: prepared.provider,
        endpoint: prepared.endpoint,
        model: prepared.model,
        messages,
      });
      await saveAgentRun({
        ...initialRun,
        status: "completed",
        responseText: response.content,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        completedAt: response.completedAt,
      });
      setPrompt("");
    } catch (error) {
      const parsed = parseAgentError(error);
      const isCancelled = parsed.code === "cancelled";
      await saveAgentRun({
        ...initialRun,
        status: isCancelled ? "cancelled" : "failed",
        errorCode: parsed.code,
        errorMessage: parsed.message,
        completedAt: new Date().toISOString(),
      });
      // Preserve prompt draft on failure/cancel so user can retry or switch connection.
      setStatusNotice({ kind: "error", text: parsed.message });
    } finally {
      setActiveRequestId(null);
    }
  }

  async function handleCancelActive() {
    if (!activeRequestId) return;
    await cancelAgentChatRequest(activeRequestId);
  }

  const title = t("codeReview.agents.title");
  const isWorkspace = layout === "workspace";
  const starterPrompts = [
    t("agentsWorkspace.starter.plan"),
    t("agentsWorkspace.starter.schema"),
    t("agentsWorkspace.starter.review"),
  ];

  function renderRunList() {
    return (
      <ul className="code-agents-run-list">
        {runs.slice(0, 20).map((run) => {
          const proposals = parseAgentSpawnProposals(run.responseText);
          return (
            <li key={run.id} className="code-agents-run-card" data-status={run.status}>
              <div className="code-agents-run-header">
                <span className="code-agents-run-role">{run.roleLabel}</span>
                {run.model && <span className="code-agents-run-model">{run.model}</span>}
                {run.isOverride && <span className="code-agents-override-pill">{t("codeReview.agents.oneTimeOverride")}</span>}
                <span className="code-agents-run-status" data-status={run.status}>
                  {t(`codeReview.agents.status.${run.status}`)}
                </span>
              </div>
              <p className="code-agents-run-prompt">{run.prompt}</p>
              {run.responseText && (
                <div className="code-agents-run-response">
                  <pre>{run.responseText}</pre>
                  <Button
                    type="button"
                    size="small"
                    onClick={() => onCopy(run.responseText ?? "", t("codeReview.agents.responseCopied"))}
                  >
                    {t("codeReview.copy")}
                  </Button>
                </div>
              )}
              {proposals.length > 0 && (
                <div className="code-agents-proposals">
                  <strong className="code-agents-proposals-title">
                    {t("agentsWorkspace.proposalTitle")}
                  </strong>
                  <ul className="code-agents-proposal-list">
                    {proposals.map((proposal) => {
                      const alreadyExists = effectiveRoles.some(
                        (r) => r.label.trim().toLowerCase() === proposal.label.trim().toLowerCase(),
                      );
                      return (
                        <li key={proposal.label} className="code-agents-proposal-card">
                          <div className="code-agents-proposal-meta">
                            <strong>{proposal.label}</strong>
                            <span>
                              {proposal.mode === "native_agent" && proposal.nativeTool
                                ? proposal.nativeTool
                                : (proposal.suggestedModel || t("agentsWorkspace.agentModeModel"))}
                            </span>
                          </div>
                          <p>{proposal.reason || proposal.mandate}</p>
                          <Button
                            type="button"
                            size="small"
                            variant={alreadyExists ? "secondary" : "primary"}
                            disabled={alreadyExists}
                            onClick={() => void handleAdoptProposal(proposal)}
                          >
                            {alreadyExists
                              ? t("agentsWorkspace.proposalAdopted")
                              : t("agentsWorkspace.adoptProposal")}
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
              {run.errorMessage && (
                <p className="code-agents-run-error">{run.errorMessage}</p>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section className="code-agents-panel" data-layout={layout} aria-label={title}>
      {!isWorkspace && (
        <header className="code-review-header">
          <h2>{title}</h2>
          <div className="code-review-header-actions">
            {onOpenModelSettings && (
              <IconButton
                icon="settings"
                className="code-review-tool"
                label={t("codeReview.agents.manageConnections")}
                onClick={onOpenModelSettings}
              />
            )}
          </div>
        </header>
      )}

      {isWorkspace && panelTab === "chat" ? (
        <div className="code-agents-studio">
          <div className="code-agents-stream">
            <div className="code-agents-stream-inner">
              {statusNotice && (
                <div className="code-agents-notice" data-kind={statusNotice.kind} role="status">
                  {statusNotice.text}
                </div>
              )}

              {runs.length === 0 ? (
                <div className="code-agents-hero">
                  <div className="code-agents-hero-avatar" aria-hidden="true">
                    {currentRole.isLead ? "★" : currentRole.label.slice(0, 1)}
                  </div>
                  <h3>{currentRole.label}</h3>
                  {currentRole.mandate && (
                    <p className="code-agents-hero-mandate">{currentRole.mandate}</p>
                  )}
                  <div className="code-agents-starters">
                    {starterPrompts.map((starter) => (
                      <button
                        key={starter}
                        type="button"
                        className="code-agents-starter-chip"
                        onClick={() => setPrompt(starter)}
                      >
                        {starter}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="code-agents-history">
                  <h3>{t("codeReview.agents.recentRuns")}</h3>
                  {renderRunList()}
                </div>
              )}
            </div>
          </div>

          <div className="code-agents-docked-footer">
            <div className="code-agents-docked-inner">
              {connections.length === 0 ? (
                <div className="code-agents-empty-card">
                  <div>
                    <p className="code-agents-empty-title">{t("codeReview.agents.noConnections")}</p>
                    <p className="code-agents-empty-help">{t("codeReview.agents.noConnectionsHelp")}</p>
                  </div>
                  {onOpenModelSettings && (
                    <Button type="button" variant="primary" size="small" onClick={onOpenModelSettings}>
                      {t("codeReview.agents.manageConnections")}
                    </Button>
                  )}
                </div>
              ) : (
                <div className="code-agents-composer-card">
                  {(Boolean(databaseContext?.markdown.trim()) || (selectedConnection && !selectedConnectionHasKey)) && (
                    <div className="code-agents-composer-pills">
                      {databaseContext?.markdown.trim() && (
                        <span className="code-agents-override-pill">
                          {t("agentsWorkspace.dbContextMounted", { chars: databaseContext.charCount })}
                        </span>
                      )}
                      {selectedConnection && !selectedConnectionHasKey && (
                        <span className="code-agents-warning-pill" role="status">
                          {t("codeReview.agents.missingKeyWarning")}
                        </span>
                      )}
                    </div>
                  )}

                  <textarea
                    className="code-agents-docked-input"
                    rows={3}
                    value={prompt}
                    placeholder={t("codeReview.agents.promptPlaceholder", { role: currentRole.label })}
                    onChange={(e) => setPrompt(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && prompt.trim() && selectedConnection && !activeRequestId) {
                        e.preventDefault();
                        void handlePrepareSend();
                      }
                    }}
                  />

                  <div className="code-agents-composer-bar">
                    <div className="code-agents-engine-pills">
                      <select
                        id="agent-panel-connection"
                        aria-label={t("codeReview.agents.connection")}
                        className="code-agents-pill-select"
                        value={selectedConnectionId}
                        onChange={(e) => {
                          const nextId = e.currentTarget.value;
                          userPickedInRoleRef.current = `${repoKey}:${selectedRoleKey}`;
                          setSelectedConnectionId(nextId);
                          const conn = connections.find((c) => c.id === nextId);
                          if (conn) setSelectedModel(conn.defaultModel || conn.availableModels[0] || "");
                        }}
                      >
                        {connections.map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                      </select>

                      <input
                        id="agent-panel-model"
                        aria-label={t("codeReview.agents.model")}
                        className="code-agents-pill-input"
                        type="text"
                        list="agent-panel-model-options"
                        value={selectedModel}
                        placeholder="gpt-5.4 / claude-sonnet-4-6"
                        onChange={(e) => {
                          userPickedInRoleRef.current = `${repoKey}:${selectedRoleKey}`;
                          setSelectedModel(e.currentTarget.value);
                        }}
                      />
                      <datalist id="agent-panel-model-options">
                        {(selectedConnection?.availableModels ?? []).map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>

                      {hasSavedDefault && isOverride && (
                        <span className="code-agents-override-pill">{t("codeReview.agents.oneTimeOverride")}</span>
                      )}
                      {(!hasSavedDefault || isOverride) && (
                        <button
                          type="button"
                          className="code-agents-pill-action"
                          disabled={!selectedConnectionId || !selectedModel.trim()}
                          onClick={() => void handleSaveRoleDefault()}
                        >
                          {t("codeReview.agents.saveAsDefault")}
                        </button>
                      )}
                    </div>

                    <div className="code-agents-send-group">
                      <span className="code-agents-shortcut-hint">{t("agentsWorkspace.composerShortcut")}</span>
                      {activeRequestId ? (
                        <Button type="button" variant="danger" size="small" onClick={() => void handleCancelActive()}>
                          {t("codeReview.agents.cancelRun")}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="primary"
                          size="small"
                          disabled={!prompt.trim() || !selectedConnection}
                          onClick={() => void handlePrepareSend()}
                        >
                          {t("codeReview.agents.previewAndSend")}
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="code-agents-body">
          {!hideModeTabs && (
            <div className="code-agents-mode-tabs" role="tablist" aria-label={title}>
              <button
                type="button"
                role="tab"
                aria-selected={panelTab === "chat"}
                className="code-agents-role-chip"
                onClick={() => setPanelTab("chat")}
              >
                {t("codeReview.agents.tabModelChat")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={panelTab === "handoff"}
                className="code-agents-role-chip"
                onClick={() => setPanelTab("handoff")}
              >
                {t("codeReview.agents.tabHandoff")}
              </button>
            </div>
          )}

          {!hideRoleTabs && (
            <div className="code-agents-roles" role="tablist" aria-label={t("agentsWorkspace.rolePipeline")}>
              {effectiveRoles.map((role) => (
                <button
                  key={role.id}
                  type="button"
                  role="tab"
                  aria-selected={selectedRoleKey === role.id}
                  className="code-agents-role-chip"
                  onClick={() => {
                    setSelectedRoleKey(role.id);
                    setStatusNotice(null);
                  }}
                >
                  {role.isLead ? `★ ${role.label}` : role.label}
                </button>
              ))}
            </div>
          )}

          {panelTab === "handoff" ? (
            <AgentHandoffSection
              projectName={projectName || repoKey}
              repoKey={repoKey}
              worktreePath={worktreePath}
              roleKey={selectedRoleKey}
              roleLabel={currentRole.label}
              activePath={activePath}
              changedPaths={changedPaths}
              baseCommit={baseCommit}
              targetCommit={targetCommit}
              runs={runs}
              controlledTaskId={controlledTaskId}
              onSelectTaskId={onSelectTaskId}
              preferredTool={currentRole.nativeTool}
              databaseContextMarkdown={databaseContext?.markdown}
              hideTaskSelector={isWorkspace}
              onCopy={onCopy}
            />
          ) : <>
          {connections.length === 0 ? (
            <div className="code-agents-empty">
              <p className="code-agents-empty-title">{t("codeReview.agents.noConnections")}</p>
              <p className="code-agents-empty-help">{t("codeReview.agents.noConnectionsHelp")}</p>
              {onOpenModelSettings && (
                <Button type="button" variant="primary" size="small" onClick={onOpenModelSettings}>
                  {t("codeReview.agents.manageConnections")}
                </Button>
              )}
            </div>
          ) : (
            <div className="code-agents-composer">
              <div className="code-agents-field">
                <label htmlFor="agent-panel-connection">{t("codeReview.agents.connection")}</label>
                <select
                  id="agent-panel-connection"
                  value={selectedConnectionId}
                  onChange={(e) => {
                    const nextId = e.currentTarget.value;
                    userPickedInRoleRef.current = `${repoKey}:${selectedRoleKey}`;
                    setSelectedConnectionId(nextId);
                    const conn = connections.find((c) => c.id === nextId);
                    if (conn) setSelectedModel(conn.defaultModel || conn.availableModels[0] || "");
                  }}
                >
                  {connections.map((c) => (
                    <option key={c.id} value={c.id}>{`${c.name} (${c.provider})`}</option>
                  ))}
                </select>
              </div>

              <div className="code-agents-field">
                <label htmlFor="agent-panel-model">{t("codeReview.agents.model")}</label>
                <input
                  id="agent-panel-model"
                  type="text"
                  list="agent-panel-model-options"
                  value={selectedModel}
                  placeholder="gpt-5.4 / claude-sonnet-4-6 / gemini-3.1-pro"
                  onChange={(e) => {
                    userPickedInRoleRef.current = `${repoKey}:${selectedRoleKey}`;
                    setSelectedModel(e.currentTarget.value);
                  }}
                />
                <datalist id="agent-panel-model-options">
                  {(selectedConnection?.availableModels ?? []).map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </div>

              <div className="code-agents-default-row">
                {hasSavedDefault && isOverride && (
                  <span className="code-agents-override-pill">{t("codeReview.agents.oneTimeOverride")}</span>
                )}
                {(!hasSavedDefault || isOverride) && (
                  <Button
                    type="button"
                    size="small"
                    disabled={!selectedConnectionId || !selectedModel.trim()}
                    onClick={() => void handleSaveRoleDefault()}
                  >
                    {t("codeReview.agents.saveAsDefault")}
                  </Button>
                )}
              </div>

              {selectedConnection && !selectedConnectionHasKey && (
                <p className="code-agents-warning" role="status">
                  {t("codeReview.agents.missingKeyWarning")}
                </p>
              )}

              {(activePath || (changedPaths.length > 0 && controlledIncludeChangedSummary === undefined) || Boolean(databaseContext?.markdown.trim())) && (
                <div className="code-agents-context-checks">
                  {databaseContext?.markdown.trim() && (
                    <span className="code-agents-override-pill">
                      {t("agentsWorkspace.dbContextMounted", { chars: databaseContext.charCount })}
                    </span>
                  )}
                  {activePath && (
                    <label className="code-agents-check">
                      <input
                        type="checkbox"
                        checked={includeActiveFile}
                        onChange={(e) => setIncludeActiveFile(e.currentTarget.checked)}
                      />
                      <span>{t("codeReview.agents.includeActiveFile", { path: activePath.split("/").at(-1) ?? activePath })}</span>
                    </label>
                  )}
                  {changedPaths.length > 0 && controlledIncludeChangedSummary === undefined && (
                    <label className="code-agents-check">
                      <input
                        type="checkbox"
                        checked={includeChangedSummary}
                        onChange={(e) => setIncludeChangedSummary(e.currentTarget.checked)}
                      />
                      <span>{t("codeReview.agents.includeChangedFiles", { count: changedPaths.length })}</span>
                    </label>
                  )}
                </div>
              )}

              <textarea
                className="code-agents-prompt"
                rows={3}
                value={prompt}
                placeholder={t("codeReview.agents.promptPlaceholder", { role: currentRole.label })}
                onChange={(e) => setPrompt(e.currentTarget.value)}
              />

              <div className="code-agents-actions">
                {activeRequestId ? (
                  <Button type="button" variant="danger" size="small" onClick={() => void handleCancelActive()}>
                    {t("codeReview.agents.cancelRun")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="primary"
                    size="small"
                    disabled={!prompt.trim() || !selectedConnection}
                    onClick={() => void handlePrepareSend()}
                  >
                    {t("codeReview.agents.previewAndSend")}
                  </Button>
                )}
              </div>
            </div>
          )}

          {statusNotice && (
            <div className="code-agents-notice" data-kind={statusNotice.kind} role="status">
              {statusNotice.text}
            </div>
          )}

          <div className="code-agents-history">
            <h3>{t("codeReview.agents.recentRuns")}</h3>
            {runs.length === 0 ? (
              <p className="code-agents-empty-help">{t("codeReview.agents.noRunsYet")}</p>
            ) : (
              renderRunList()
            )}
          </div>
          </>}
        </div>
      )}

      {prepared && (
        <AgentContextPreviewDialog
          prepared={prepared}
          sending={activeRequestId !== null}
          onConfirm={() => void handleConfirmSend()}
          onCancel={() => setPrepared(null)}
        />
      )}
    </section>
  );
}
