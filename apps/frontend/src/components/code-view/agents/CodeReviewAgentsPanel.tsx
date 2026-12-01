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
import {
  AGENT_RECORDS_CHANGED_EVENT,
  createDefaultRole,
  generateAgentRecordId,
  listAgentConnections,
  listAgentRoles,
  listAgentRuns,
  saveAgentRole,
  saveAgentRun,
} from "./agent-storage";
import {
  DEFAULT_AGENT_ROLE_KEYS,
  type AgentConnectionRecord,
  type AgentContextItemSummary,
  type AgentRoleKey,
  type AgentRoleRecord,
  type AgentRunRecord,
} from "./agent-types";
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
  databaseContext,
  controlledIncludeChangedSummary,
  hideRoleTabs = false,
  onCopy,
  onOpenModelSettings,
  onOpenInTerminal,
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
  databaseContext?: CompiledAgentDbContext;
  controlledIncludeChangedSummary?: boolean;
  hideRoleTabs?: boolean;
  onCopy: (text: string, notice?: string) => void;
  onOpenModelSettings?: () => void;
  onOpenInTerminal?: (target: { cwd?: string; relativePath?: string }) => void;
}) {
  const { t } = useI18n();
  const [panelTab, setPanelTab] = useState<"chat" | "handoff">("chat");
  const [connections, setConnections] = useState<AgentConnectionRecord[]>([]);
  const [secretStatuses, setSecretStatuses] = useState<Record<string, boolean>>({});
  const [savedRoles, setSavedRoles] = useState<AgentRoleRecord[]>([]);
  const [runs, setRuns] = useState<AgentRunRecord[]>([]);
  const [internalRoleKey, setInternalRoleKey] = useState<AgentRoleKey>("plan");
  const selectedRoleKey = controlledRoleKey ?? internalRoleKey;
  const setSelectedRoleKey = (key: AgentRoleKey) => {
    setInternalRoleKey(key);
    onSelectRoleKey?.(key);
  };

  // Per-run selection (starts from role default; editing creates a one-time override).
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

  const roleLabels = useMemo<Record<AgentRoleKey, string>>(() => ({
    plan: t("codeReview.agents.role.plan"),
    develop: t("codeReview.agents.role.develop"),
    review: t("codeReview.agents.role.review"),
    test: t("codeReview.agents.role.test"),
  }), [t]);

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

  const currentRole = useMemo<AgentRoleRecord>(() => {
    const found = savedRoles.find((r) => r.roleKey === selectedRoleKey);
    return found ?? createDefaultRole(repoKey, selectedRoleKey, roleLabels[selectedRoleKey]);
  }, [repoKey, roleLabels, savedRoles, selectedRoleKey]);

  // Sync per-run dropdowns when switching role or loading defaults for the first time.
  useEffect(() => {
    const syncKey = `${repoKey}:${selectedRoleKey}:${currentRole.connectionId ?? ""}:${currentRole.model ?? ""}:${connections.length}`;
    if (initializedRoleRef.current === syncKey) return;
    initializedRoleRef.current = syncKey;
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
    await saveAgentRole({
      ...currentRole,
      label: roleLabels[selectedRoleKey],
      connectionId: selectedConnectionId,
      model: selectedModel.trim(),
    });
    setStatusNotice({
      kind: "ok",
      text: t("codeReview.agents.roleDefaultSaved", { role: roleLabels[selectedRoleKey] }),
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
      roleLabel: roleLabels[selectedRoleKey],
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
        content: `You are assisting in Nodal Studio as the "${roleLabels[selectedRoleKey]}" role for a software project. Be concise, accurate, and grounded in the provided project context.`,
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

  return (
    <section className="code-agents-panel" data-layout={layout} aria-label={title}>
      {layout !== "workspace" && (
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

      <div className="code-agents-body">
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

        {!hideRoleTabs && (
          <div className="code-agents-roles" role="tablist" aria-label={t("codeReview.agents.rolesLabel")}>
            {DEFAULT_AGENT_ROLE_KEYS.map((roleKey) => (
              <button
                key={roleKey}
                type="button"
                role="tab"
                aria-selected={selectedRoleKey === roleKey}
                className="code-agents-role-chip"
                onClick={() => {
                  setSelectedRoleKey(roleKey);
                  setStatusNotice(null);
                }}
              >
                {roleLabels[roleKey]}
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
            roleLabel={roleLabels[selectedRoleKey]}
            activePath={activePath}
            changedPaths={changedPaths}
            baseCommit={baseCommit}
            targetCommit={targetCommit}
            runs={runs}
            controlledTaskId={controlledTaskId}
            onSelectTaskId={onSelectTaskId}
            databaseContextMarkdown={databaseContext?.markdown}
            hideTaskSelector={layout === "workspace"}
            onCopy={onCopy}
            onOpenInTerminal={onOpenInTerminal}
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
                onChange={(e) => setSelectedModel(e.currentTarget.value)}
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
              placeholder={t("codeReview.agents.promptPlaceholder", { role: roleLabels[selectedRoleKey] })}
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
            <ul className="code-agents-run-list">
              {runs.slice(0, 20).map((run) => (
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
                  {run.errorMessage && (
                    <p className="code-agents-run-error">{run.errorMessage}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        </>}
      </div>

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
