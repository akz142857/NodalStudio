import { useEffect, useMemo, useState } from "react";
import { Button } from "../../../design-system/Button";
import { useI18n } from "../../../i18n";
import { isInstalledAgentCli, launchNativeAgentTool } from "../../../platform/agent-tools";
import { useNativeAgentTools } from "../../agents/useNativeAgentTools";
import { computeWorkspaceDiffFingerprint } from "../../../platform/agent-cli-driver";
import { worktreePathKey } from "../../agents/managed-worktree-items";
import { parseAgentError } from "../../../platform/agent-models";
import { addLineComment } from "../code-review-line-comments";
import { saveReviewNote } from "../code-review-notes";
import { buildHandoffMarkdown, computeDiffFingerprint, isVersionOutdated } from "./agent-handoff";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  deleteAgentTask,
  generateAgentRecordId,
  listAgentTasks,
  saveAgentRun,
  saveAgentTask,
} from "./agent-storage";
import type {
  AgentNativeTool,
  AgentRoleKey,
  AgentRunRecord,
  AgentTaskRecord,
  AgentTaskStage,
} from "./agent-types";

const STAGES: readonly AgentTaskStage[] = ["plan", "develop", "review", "test", "done"];

export function AgentHandoffSection({
  projectName,
  repoKey,
  worktreePath,
  roleKey,
  roleLabel,
  activePath,
  changedPaths,
  baseCommit,
  targetCommit,
  runs,
  controlledTaskId,
  onSelectTaskId,
  preferredTool = null,
  databaseContextMarkdown,
  hideTaskSelector = false,
  onBindProject,
  onCopy,
}: {
  projectName: string;
  repoKey: string;
  worktreePath: string | null;
  roleKey: AgentRoleKey;
  roleLabel: string;
  activePath?: string;
  changedPaths: readonly string[];
  baseCommit: string | null;
  targetCommit: string | null;
  runs: readonly AgentRunRecord[];
  controlledTaskId?: string;
  onSelectTaskId?: (taskId: string) => void;
  preferredTool?: AgentNativeTool | null;
  databaseContextMarkdown?: string;
  hideTaskSelector?: boolean;
  onBindProject?: () => Promise<string | null>;
  onCopy: (text: string, notice?: string) => void;
}) {
  const { t } = useI18n();
  const [tasks, setTasks] = useState<AgentTaskRecord[]>([]);
  const [internalTaskId, setInternalTaskId] = useState<string>("");
  const selectedTaskId = controlledTaskId !== undefined ? controlledTaskId : internalTaskId;
  const setSelectedTaskId = (nextId: string) => {
    setInternalTaskId(nextId);
    onSelectTaskId?.(nextId);
  };
  const { nativeTools } = useNativeAgentTools();
  const tools = nativeTools.filter(isInstalledAgentCli);
  const [toolByRole, setToolByRole] = useState<Record<string, AgentNativeTool>>({});
  const preferred = toolByRole[roleKey] ?? preferredTool;
  const selectedToolStatus = tools.find((tool) => tool.id === preferred) ?? tools[0];
  const selectedTool = selectedToolStatus?.id ?? null;
  const setSelectedTool = (nextTool: AgentNativeTool) => {
    setToolByRole((prev) => ({ ...prev, [roleKey]: nextTool }));
  };
  const [editingTask, setEditingTask] = useState<AgentTaskRecord | null>(null);
  const [resultMode, setResultMode] = useState<"none" | "review" | "test">("none");

  // Review result form
  const [reviewPath, setReviewPath] = useState(activePath ?? "");
  const [reviewLine, setReviewLine] = useState("");
  const [reviewVerdict, setReviewVerdict] = useState<"needsChanges" | "reviewed">("needsChanges");
  const [reviewSummary, setReviewSummary] = useState("");

  // Test result form
  const [testCommand, setTestCommand] = useState("");
  const [testPassed, setTestPassed] = useState(true);
  const [testSummary, setTestSummary] = useState("");

  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const currentFingerprint = useMemo(
    () => computeDiffFingerprint(changedPaths, targetCommit),
    [changedPaths, targetCommit],
  );
  const isWorktreeDirty = changedPaths.length > 0;

  useEffect(() => {
    let active = true;
    const load = async () => {
      const taskList = await listAgentTasks(repoKey);
      if (!active) return;
      setTasks(taskList);
      setInternalTaskId((current) => (
        current && taskList.some((item) => item.id === current)
          ? current
          : (taskList[0]?.id ?? "")
      ));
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

  const activeTask = useMemo(
    () => tasks.find((item) => item.id === selectedTaskId) ?? null,
    [selectedTaskId, tasks],
  );

  const offTaskTree = Boolean(activeTask?.deviceWorktreePath
    && worktreePathKey(activeTask.deviceWorktreePath) !== worktreePathKey(worktreePath ?? ""));
  const taskOutdated = activeTask && !offTaskTree
    ? isVersionOutdated({
      recordedTargetCommit: activeTask.targetCommit,
      currentTargetCommit: targetCommit,
      isWorktreeSnapshot: activeTask.isWorktreeSnapshot,
      recordedDiffFingerprint: activeTask.diffFingerprint,
      currentDiffFingerprint: currentFingerprint,
    })
    : false;

  function startNewTask() {
    setNotice(null);
    const initialStage: AgentTaskStage = STAGES.includes(roleKey as AgentTaskStage)
      ? (roleKey as AgentTaskStage)
      : "plan";
    setEditingTask({
      id: generateAgentRecordId("task"),
      repoKey,
      title: "",
      goal: "",
      acceptanceCriteria: "",
      stage: initialStage,
      revision: 1,
      deviceWorktreePath: worktreePath,
      baseCommit,
      targetCommit,
      isWorktreeSnapshot: isWorktreeDirty,
      diffFingerprint: isWorktreeDirty ? currentFingerprint : null,
      contextPaths: activePath ? [activePath] : changedPaths.slice(0, 10),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  async function handleSaveTask() {
    if (!editingTask || !editingTask.title.trim()) {
      setNotice({ kind: "error", text: t("codeReview.agents.handoff.titleRequired") });
      return;
    }
    const isExisting = tasks.some((item) => item.id === editingTask.id);
    const next: AgentTaskRecord = {
      ...editingTask,
      revision: isExisting ? editingTask.revision + 1 : 1,
      deviceWorktreePath: editingTask.deviceWorktreePath,
      ...(editingTask.deviceWorktreePath === worktreePath && {
        baseCommit: baseCommit ?? editingTask.baseCommit,
        targetCommit: targetCommit ?? editingTask.targetCommit,
        isWorktreeSnapshot: isWorktreeDirty,
        diffFingerprint: isWorktreeDirty ? currentFingerprint : null,
      }),
    };
    await saveAgentTask(next);
    setSelectedTaskId(next.id);
    setEditingTask(null);
    setNotice({ kind: "ok", text: t("codeReview.agents.handoff.taskSaved", { title: next.title }) });
  }

  async function handleRefreshAnchor() {
    if (!activeTask || offTaskTree) return;
    await saveAgentTask({
      ...activeTask,
      revision: activeTask.revision + 1,
      deviceWorktreePath: activeTask.deviceWorktreePath ?? worktreePath,
      baseCommit,
      targetCommit,
      isWorktreeSnapshot: isWorktreeDirty,
      diffFingerprint: isWorktreeDirty ? currentFingerprint : null,
    });
    setNotice({ kind: "ok", text: t("codeReview.agents.handoff.anchorRefreshed") });
  }

  function handleCopyHandoff() {
    if (!activeTask) return;
    const md = buildHandoffMarkdown({
      projectName,
      task: activeTask,
      roleLabel,
      nextAction: t("codeReview.agents.handoff.nextActionHint", { role: roleLabel }),
      worktreePath: activeTask.deviceWorktreePath ?? worktreePath,
      contextPaths: offTaskTree ? activeTask.contextPaths : activePath ? [activePath, ...changedPaths.filter((p) => p !== activePath).slice(0, 10)] : changedPaths.slice(0, 10),
      databaseContextMarkdown,
    });
    onCopy(md, t("codeReview.agents.handoff.copiedMarkdown"));
  }

  async function handleLaunchTool() {
    if (!selectedTool || !selectedToolStatus?.launchSupported) return;
    let dir = activeTask?.deviceWorktreePath ?? worktreePath ?? "";
    setNotice(null);
    if (!dir && onBindProject) {
      dir = (await onBindProject()) ?? "";
    }
    if (!dir) {
      setNotice({ kind: "error", text: t("agentsWorkspace.selectProjectFirst") });
      return;
    }
    if (activeTask) {
      handleCopyHandoff();
    }
    try {
      const executionAnchor = await computeWorkspaceDiffFingerprint(dir).catch(() => null);
      const res = await launchNativeAgentTool(selectedTool, dir);
      setNotice({ kind: "ok", text: res.message });
      await saveAgentRun({
        id: generateAgentRecordId("run"),
        repoKey,
        taskId: activeTask?.id ?? null,
        taskRevision: activeTask?.revision ?? null,
        roleId: roleKey,
        roleLabel,
        mode: "native_agent",
        nativeTool: selectedTool,
        isOverride: false,
        connectionId: null,
        connectionName: selectedToolStatus?.displayName ?? selectedTool,
        provider: null,
        model: null,
        endpointHost: null,
        worktreePath: dir,
        baseCommit: activeTask?.baseCommit ?? baseCommit,
        targetCommit: executionAnchor?.headCommit ?? (offTaskTree ? null : targetCommit),
        isWorktreeSnapshot: executionAnchor ? executionAnchor.dirtyFiles.length > 0 : !offTaskTree && isWorktreeDirty,
        diffFingerprint: executionAnchor?.fingerprint ?? (!offTaskTree && isWorktreeDirty ? currentFingerprint : null),
        prompt: activeTask ? `${activeTask.title} (rev ${activeTask.revision})` : t("codeReview.agents.handoff.launchedTool", { tool: selectedToolStatus?.displayName ?? selectedTool }),
        contextSummary: [],
        responseText: null,
        status: "opened",
        errorCode: null,
        errorMessage: null,
        startedAt: new Date().toISOString(),
        completedAt: null,
      });
    } catch (error) {
      setNotice({ kind: "error", text: parseAgentError(error).message });
    }
  }

  async function handleRecordReview() {
    const cleanPath = reviewPath.trim();
    const cleanSummary = reviewSummary.trim();
    if (offTaskTree || !cleanPath || !cleanSummary) return;
    const parsedLine = reviewLine.trim() ? Number.parseInt(reviewLine.trim(), 10) : null;
    const validLine = parsedLine !== null && Number.isInteger(parsedLine) && parsedLine > 0 ? parsedLine : null;

    await saveAgentRun({
      id: generateAgentRecordId("run"),
      repoKey,
      taskId: activeTask?.id ?? null,
      taskRevision: activeTask?.revision ?? null,
      worktreePath,
      roleId: "review",
      roleLabel: t("codeReview.agents.role.review"),
      mode: "native_agent",
      nativeTool: selectedTool,
      isOverride: false,
      connectionId: null,
      connectionName: selectedToolStatus?.displayName ?? selectedTool,
      provider: null,
      model: null,
      endpointHost: null,
      baseCommit,
      targetCommit,
      isWorktreeSnapshot: isWorktreeDirty,
      diffFingerprint: isWorktreeDirty ? currentFingerprint : null,
      prompt: `${cleanPath}${validLine ? `:${validLine}` : ""}`,
      contextSummary: [],
      responseText: cleanSummary,
      reviewFinding: {
        path: cleanPath,
        line: validLine,
        verdict: reviewVerdict,
        summary: cleanSummary,
        importedToComments: false,
      },
      status: "completed",
      errorCode: null,
      errorMessage: null,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });
    setReviewSummary("");
    setReviewLine("");
    setResultMode("none");
    setNotice({ kind: "ok", text: t("codeReview.agents.handoff.reviewRecorded") });
  }

  async function handleRecordTest() {
    const cmd = testCommand.trim();
    const summary = testSummary.trim();
    if (offTaskTree || !cmd) return;
    await saveAgentRun({
      id: generateAgentRecordId("run"),
      repoKey,
      taskId: activeTask?.id ?? null,
      taskRevision: activeTask?.revision ?? null,
      worktreePath,
      roleId: "test",
      roleLabel: t("codeReview.agents.role.test"),
      mode: "native_agent",
      nativeTool: selectedTool,
      isOverride: false,
      connectionId: null,
      connectionName: selectedToolStatus?.displayName ?? selectedTool,
      provider: null,
      model: null,
      endpointHost: null,
      baseCommit,
      targetCommit,
      isWorktreeSnapshot: isWorktreeDirty,
      diffFingerprint: isWorktreeDirty ? currentFingerprint : null,
      prompt: cmd,
      contextSummary: [],
      responseText: summary || (testPassed ? "PASS" : "FAIL"),
      testEvidence: {
        command: cmd,
        passed: testPassed,
        summary,
      },
      status: testPassed ? "completed" : "failed",
      errorCode: null,
      errorMessage: testPassed ? null : (summary || "Test failed"),
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });
    setTestCommand("");
    setTestSummary("");
    setResultMode("none");
    setNotice({ kind: "ok", text: t("codeReview.agents.handoff.testRecorded") });
  }

  async function handleImportToCodeComments(run: AgentRunRecord) {
    const finding = run.reviewFinding;
    if (!finding) return;
    const isChanged = changedPaths.includes(finding.path);
    const taggedText = `[Agent · ${run.connectionName ?? run.roleLabel}] ${finding.summary}`;
    if (finding.line && finding.line > 0) {
      addLineComment(repoKey, finding.path, finding.line, taggedText, isChanged ? "worktree" : "file_bookmark");
    } else {
      saveReviewNote(repoKey, finding.path, {
        evidence: run.targetCommit ?? `agent-run:${run.id}`,
        status: finding.verdict,
        note: taggedText,
        at: new Date().toISOString(),
        lifecycle: "open",
      });
    }
    await saveAgentRun({
      ...run,
      reviewFinding: { ...finding, importedToComments: true },
    });
    setNotice({ kind: "ok", text: t("codeReview.agents.handoff.importedToComments", { path: finding.path }) });
  }

  const evidenceRuns = useMemo(
    () => runs.filter((r) => Boolean(r.reviewFinding || r.testEvidence || r.mode === "native_agent")).slice(0, 15),
    [runs],
  );

  return (
    <div className="code-agents-handoff">
      {!hideTaskSelector && (
        <div className="code-agents-handoff-header">
          <select
            aria-label={t("codeReview.agents.handoff.selectTask")}
            value={selectedTaskId}
            onChange={(e) => setSelectedTaskId(e.currentTarget.value)}
          >
            {tasks.length === 0 ? (
              <option value="">{t("codeReview.agents.handoff.noTasks")}</option>
            ) : (
              tasks.map((item) => (
                <option key={item.id} value={item.id}>
                  {`${item.title} (rev ${item.revision})`}
                </option>
              ))
            )}
          </select>
          <Button type="button" size="small" onClick={startNewTask}>
            {t("codeReview.agents.handoff.newTask")}
          </Button>
        </div>
      )}
      {databaseContextMarkdown?.trim() && (
        <div className="code-agents-notice" data-kind="ok" role="status">
          {t("agentsWorkspace.dbContextMounted", { chars: databaseContextMarkdown.length })}
        </div>
      )}

      {editingTask && (
        <div className="code-agents-task-editor">
          <input
            type="text"
            value={editingTask.title}
            placeholder={t("codeReview.agents.handoff.titlePlaceholder")}
            onChange={(e) => setEditingTask({ ...editingTask, title: e.currentTarget.value })}
          />
          <textarea
            rows={2}
            value={editingTask.goal}
            placeholder={t("codeReview.agents.handoff.goalPlaceholder")}
            onChange={(e) => setEditingTask({ ...editingTask, goal: e.currentTarget.value })}
          />
          <textarea
            rows={2}
            value={editingTask.acceptanceCriteria}
            placeholder={t("codeReview.agents.handoff.acceptancePlaceholder")}
            onChange={(e) => setEditingTask({ ...editingTask, acceptanceCriteria: e.currentTarget.value })}
          />
          <select
            aria-label={t("codeReview.agents.handoff.stage")}
            value={editingTask.stage}
            onChange={(e) => setEditingTask({ ...editingTask, stage: e.currentTarget.value as AgentTaskStage })}
          >
            {STAGES.map((stage) => (
              <option key={stage} value={stage}>{t(`codeReview.agents.handoff.stage.${stage}`)}</option>
            ))}
          </select>
          <div className="code-agents-actions">
            <Button type="button" size="small" onClick={() => setEditingTask(null)}>
              {t("codeReview.cancel")}
            </Button>
            <Button type="button" variant="primary" size="small" onClick={() => void handleSaveTask()}>
              {t("codeReview.agents.handoff.saveTask")}
            </Button>
          </div>
        </div>
      )}

      {activeTask && !editingTask && (
        <div className="code-agents-task-card">
          <div className="code-agents-run-header">
            <strong>{activeTask.title}</strong>
            <span className="code-agents-override-pill">{`rev ${activeTask.revision}`}</span>
            {activeTask.isWorktreeSnapshot && (
              <span className="code-agents-run-status">{t("codeReview.agents.handoff.worktreeSnapshot")}</span>
            )}
            {taskOutdated && (
              <span className="code-agents-outdated-pill">{t("codeReview.agents.handoff.outdatedVersion")}</span>
            )}
          </div>
          {activeTask.goal && <p className="code-agents-run-prompt">{activeTask.goal}</p>}
          <div className="code-agents-default-row">
            <Button type="button" size="small" variant="primary" onClick={handleCopyHandoff}>
              {t("codeReview.agents.handoff.copyMarkdown")}
            </Button>
            {(activeTask.deviceWorktreePath ?? worktreePath) && (
              <Button
                type="button"
                size="small"
                onClick={() => onCopy(activeTask.deviceWorktreePath ?? worktreePath ?? "", t("codeReview.agents.handoff.copiedPath"))}
              >
                {t("codeReview.agents.handoff.copyWorktreePath")}
              </Button>
            )}
            {taskOutdated && (
              <Button type="button" size="small" onClick={() => void handleRefreshAnchor()}>
                {t("codeReview.agents.handoff.refreshAnchor")}
              </Button>
            )}
            <Button type="button" size="small" onClick={() => setEditingTask(activeTask)}>
              {t("settings.modelConnections.edit")}
            </Button>
            <Button
              type="button"
              size="small"
              variant="danger"
              onClick={() => void deleteAgentTask(repoKey, activeTask.id)}
            >
              {t("settings.modelConnections.delete")}
            </Button>
          </div>
        </div>
      )}

      <div className="code-agents-tool-box">
        {selectedTool && <div className="code-agents-field">
          <label htmlFor="agent-native-tool-select">{t("codeReview.agents.handoff.nativeTool")}</label>
          <select
            id="agent-native-tool-select"
            value={selectedTool}
            onChange={(e) => setSelectedTool(e.currentTarget.value as AgentNativeTool)}
          >
            {tools.map((tool) => (
              <option key={tool.id} value={tool.id}>
                {tool.displayName}
              </option>
            ))}
          </select>
        </div>}
        <div className="code-agents-default-row">
          {!worktreePath && !activeTask?.deviceWorktreePath && onBindProject ? (
            <Button
              type="button"
              variant="primary"
              size="small"
              onClick={() => void onBindProject()}
            >
              {t("agentsWorkspace.chooseProjectFolder")}
            </Button>
          ) : selectedTool && (
            <Button
              type="button"
              variant="primary"
              size="small"
              disabled={!selectedToolStatus?.launchSupported}
              onClick={() => void handleLaunchTool()}
            >
              {t("agentsWorkspace.startSession")}
            </Button>
          )}
          <Button
            type="button"
            size="small" disabled={offTaskTree}
            onClick={() => {
              setReviewPath(activePath ?? changedPaths[0] ?? "");
              setResultMode((m) => (m === "review" ? "none" : "review"));
            }}
          >
            {t("codeReview.agents.handoff.addReviewResult")}
          </Button>
          <Button
            type="button"
            size="small" disabled={offTaskTree}
            onClick={() => setResultMode((m) => (m === "test" ? "none" : "test"))}
          >
            {t("codeReview.agents.handoff.addTestResult")}
          </Button>
        </div>
      </div>

      {resultMode === "review" && (
        <div className="code-agents-task-editor">
          <input
            type="text"
            value={reviewPath}
            placeholder={t("codeReview.agents.handoff.reviewPathPlaceholder")}
            onChange={(e) => setReviewPath(e.currentTarget.value)}
          />
          <input
            type="number"
            min={1}
            value={reviewLine}
            placeholder={t("codeReview.agents.handoff.reviewLinePlaceholder")}
            onChange={(e) => setReviewLine(e.currentTarget.value)}
          />
          <select
            aria-label={t("codeReview.agents.handoff.reviewVerdict")}
            value={reviewVerdict}
            onChange={(e) => setReviewVerdict(e.currentTarget.value as "needsChanges" | "reviewed")}
          >
            <option value="needsChanges">{t("codeReview.needsChanges")}</option>
            <option value="reviewed">{t("codeReview.reviewed")}</option>
          </select>
          <textarea
            rows={2}
            value={reviewSummary}
            placeholder={t("codeReview.agents.handoff.reviewSummaryPlaceholder")}
            onChange={(e) => setReviewSummary(e.currentTarget.value)}
          />
          <div className="code-agents-actions">
            <Button type="button" size="small" onClick={() => setResultMode("none")}>{t("codeReview.cancel")}</Button>
            <Button type="button" variant="primary" size="small" onClick={() => void handleRecordReview()}>
              {t("codeReview.agents.handoff.saveResult")}
            </Button>
          </div>
        </div>
      )}

      {resultMode === "test" && (
        <div className="code-agents-task-editor">
          <input
            type="text"
            value={testCommand}
            placeholder={t("codeReview.agents.handoff.testCommandPlaceholder")}
            onChange={(e) => setTestCommand(e.currentTarget.value)}
          />
          <label className="code-agents-check">
            <input type="checkbox" checked={testPassed} onChange={(e) => setTestPassed(e.currentTarget.checked)} />
            <span>{t("codeReview.agents.handoff.testPassed")}</span>
          </label>
          <textarea
            rows={2}
            value={testSummary}
            placeholder={t("codeReview.agents.handoff.testSummaryPlaceholder")}
            onChange={(e) => setTestSummary(e.currentTarget.value)}
          />
          <div className="code-agents-actions">
            <Button type="button" size="small" onClick={() => setResultMode("none")}>{t("codeReview.cancel")}</Button>
            <Button type="button" variant="primary" size="small" onClick={() => void handleRecordTest()}>
              {t("codeReview.agents.handoff.saveResult")}
            </Button>
          </div>
        </div>
      )}

      {notice && (
        <div className="code-agents-notice" data-kind={notice.kind} role="status">
          {notice.text}
        </div>
      )}

      {evidenceRuns.length > 0 && (
        <div className="code-agents-history">
          <h3>{t("codeReview.agents.handoff.evidenceTitle")}</h3>
          <ul className="code-agents-run-list">
            {evidenceRuns.map((run) => {
              const outdated = isVersionOutdated({
                recordedTargetCommit: run.targetCommit,
                currentTargetCommit: targetCommit,
                isWorktreeSnapshot: run.isWorktreeSnapshot,
                recordedDiffFingerprint: run.diffFingerprint,
                currentDiffFingerprint: currentFingerprint,
              });
              return (
                <li key={run.id} className="code-agents-run-card" data-status={run.status}>
                  <div className="code-agents-run-header">
                    <span className="code-agents-run-role">{run.connectionName ?? run.roleLabel}</span>
                    {run.targetCommit && <span className="code-agents-run-model">{run.targetCommit.slice(0, 8)}</span>}
                    {outdated && <span className="code-agents-outdated-pill">{t("codeReview.agents.handoff.outdatedVersion")}</span>}
                    <span className="code-agents-run-status" data-status={run.status}>
                      {t(`codeReview.agents.status.${run.status}`)}
                    </span>
                  </div>
                  <p className="code-agents-run-prompt">{run.prompt}</p>
                  {run.responseText && <p className="code-agents-empty-help">{run.responseText}</p>}
                  {run.reviewFinding && !run.reviewFinding.importedToComments && (
                    <div className="code-agents-actions">
                      <Button type="button" size="small" onClick={() => void handleImportToCodeComments(run)}>
                        {t("codeReview.agents.handoff.importToComments")}
                      </Button>
                    </div>
                  )}
                  {run.reviewFinding?.importedToComments && (
                    <span className="code-agents-empty-help">{t("codeReview.agents.handoff.importedBadge")}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
