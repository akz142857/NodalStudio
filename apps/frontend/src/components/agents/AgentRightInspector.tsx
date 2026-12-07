import { useId, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type {
  ManagedWorktreeHygieneSummary,
  OrchestratorPlan,
  WorktreeBootstrapConfigPreview,
} from "../../platform/agent-cli-driver";
import type { CodeReviewChange } from "../../platform/code-review";
import type { LocalContextSummary } from "../../platform/local-context-summary";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { DatabaseSnapshot, SavedView, TableDefinition } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import type { AgentNativeTool, AgentRoleRecord } from "../code-view/agents/agent-types";
import type { SessionArtifacts } from "./agent-artifacts";
import {
  planStatusLabel,
  stepModeLabel,
  stepStateLabel,
  type ActiveDelegationEntry,
  type MissionReaderTarget,
  type OrchestratorVerdictEntry,
  type PendingHumanDecision,
} from "./agent-orchestration";
import { AgentAvatar, resolveAgentIdentity } from "./avatar";
import type { AgentTableRef } from "./renderer";
import {
  EMPTY_DB_CONTEXT_SELECTION,
  formatTableId,
  MAX_DB_CONTEXT_CHARS,
  type AgentDbContextSelection,
} from "./agent-db-context";

export type InspectorTab = "mission" | "context";

const DB_ENGINE_LABELS: Record<DatabaseSnapshot["database"]["databaseType"], string> = {
  postgreSql: "PostgreSQL",
  mySql: "MySQL",
  sqlite: "SQLite",
};

const CHANGE_KIND_BADGE: Record<CodeReviewChange["kind"], string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  conflict: "!",
};

function normalizeSlashes(fullPath: string): string {
  return fullPath.replace(/\\/g, "/");
}

function toCanonicalRepoPath(
  fullPath: string,
  worktreePath?: string | null,
): string {
  let display = normalizeSlashes(fullPath).trim().replace(/^file:\/\//i, "");
  if (worktreePath) {
    const base = normalizeSlashes(worktreePath).replace(/\/+$/, "");
    if (base) {
      const isWinDrive = /^[A-Za-z]:\//.test(base);
      if (isWinDrive) {
        if (display.toLowerCase().startsWith(`${base.toLowerCase()}/`)) {
          display = display.slice(base.length + 1);
        }
      } else if (display.startsWith(`${base}/`)) {
        display = display.slice(base.length + 1);
      }
    }
  }
  while (display.startsWith("./")) {
    display = display.slice(2);
  }
  return display;
}

function formatDisplayPath(
  fullPath: string,
  worktreePath?: string | null,
): { name: string; dir: string } {
  let display = toCanonicalRepoPath(fullPath, worktreePath);
  display = display
    .replace(/^\/Users\/[^/]+\//, "~/")
    .replace(/^\/home\/[^/]+\//, "~/");
  const idx = display.lastIndexOf("/");
  if (idx === -1) return { name: display, dir: "" };
  const name = display.slice(idx + 1);
  let dir = display.slice(0, idx);
  const leadingSlash = dir.startsWith("/");
  const segments = dir.split("/").filter(Boolean);
  if (dir.length > 34 && segments.length > 3) {
    dir = `${leadingSlash ? "/" : ""}${segments[0]}/…/${segments.slice(-2).join("/")}`;
  }
  return { name, dir };
}

interface GroupedArtifactFile {
  canonicalKey: string;
  relativePath: string;
  basename: string;
  displayDir: string;
  locations: Array<{ key: string; line?: number; column?: number }>;
}

function groupArtifactFiles(
  files: SessionArtifacts["files"],
  worktreePath?: string | null,
): GroupedArtifactFile[] {
  const byPath = new Map<string, GroupedArtifactFile>();
  for (const file of files) {
    const canonical = toCanonicalRepoPath(file.relativePath, worktreePath);
    const mapKey = /^[A-Za-z]:\//.test(canonical) ? canonical.toLowerCase() : canonical;
    const existing = byPath.get(mapKey);
    if (existing) {
      if (
        file.line !== undefined
        && !existing.locations.some((loc) => loc.line === file.line)
      ) {
        existing.locations.push({ key: file.key, line: file.line, column: file.column });
      }
    } else {
      const parts = formatDisplayPath(file.relativePath, worktreePath);
      byPath.set(mapKey, {
        canonicalKey: mapKey,
        relativePath: canonical || file.relativePath,
        basename: parts.name || file.basename,
        displayDir: parts.dir,
        locations: [{ key: file.key, line: file.line, column: file.column }],
      });
    }
  }
  for (const group of byPath.values()) {
    // Keep numbered line references ahead of bare file refs so `:line` badges and row click-to-line work reliably
    group.locations.sort(
      (a, b) => (a.line ?? Number.POSITIVE_INFINITY) - (b.line ?? Number.POSITIVE_INFINITY),
    );
  }
  return Array.from(byPath.values());
}

export interface AgentRightInspectorProps {
  id: string;
  width: number;
  activeTab?: InspectorTab;
  onActiveTabChange?: (tab: InspectorTab) => void;
  snapshot?: DatabaseSnapshot;
  logicalDbName: string | null;
  savedViews: readonly SavedView[];
  allTables: readonly TableDefinition[];
  filteredTables: readonly TableDefinition[];
  tableFilter: string;
  onTableFilterChange: (value: string) => void;
  dbSelection: AgentDbContextSelection;
  onDbSelectionChange: (
    updater: AgentDbContextSelection | ((prev: AgentDbContextSelection) => AgentDbContextSelection),
  ) => void;
  onToggleViewId: (id: string) => void;
  onToggleTableId: (id: string) => void;
  onToggleOntologyId: (id: string) => void;
  ontologyDefinitions: readonly ConfirmedDefinition[];
  localContext?: LocalContextSummary;
  compiledDbCharCount: number;
  compiledDbTruncated: boolean;
  dbContextAllowed?: boolean;
  dbContextBlockedReason?: string | null;
  allowDynamicDbTools?: boolean;
  allowFullSchemaDbMcp?: boolean;
  dbMcpAllowed?: boolean;
  onAllowDynamicDbToolsChange?: (enabled: boolean) => void;
  onAllowFullSchemaDbMcpChange?: (enabled: boolean) => void;
  projectName: string;
  worktreePath?: string | null;
  branchName: string | null;
  targetCommit: string | null;
  changedFiles: readonly CodeReviewChange[];
  includeChangedSummary: boolean;
  onIncludeChangedSummaryChange: (value: boolean) => void;
  artifacts: SessionArtifacts;
  // Orchestration Mission Control props
  sessions: readonly AgentRoleRecord[];
  toolLabels: Record<AgentNativeTool, string>;
  activePlan: OrchestratorPlan | null;
  delegations: readonly ActiveDelegationEntry[];
  pendingPlanApproval: PendingHumanDecision | null;
  humanQuestions: readonly PendingHumanDecision[];
  activeVerdict: OrchestratorVerdictEntry | null;
  onOpenMissionReader?: (target: MissionReaderTarget) => void;
  onJumpToSession?: (roleId: string) => void;
  viewMode?: "chat" | "terminal";
  hasMountedContext?: boolean;
  onInjectIntoTerminal?: () => void;
  onCopyContext?: () => void;
  onCopy: (text: string) => void;
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }) => void;
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenTableInDatabase?: (table: AgentTableRef) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
  onOpenDatabaseMode?: () => void;
  onOpenCodeMode?: () => void;
  onRefreshChanges?: () => void;
  worktreeHygiene?: ManagedWorktreeHygieneSummary | null;
  worktreeBootstrapConfig?: WorktreeBootstrapConfigPreview | null;
  activeCompareRunCount?: number;
  onOpenCompareBoard?: () => void;
  onRefreshWorktreeHygiene?: () => void;
  onCleanupManagedWorktree?: (worktreePath: string, force?: boolean) => void;
  onReviewChangesWithAgent: () => void;
}

export function AgentRightInspector({
  id,
  width,
  activeTab: controlledTab,
  onActiveTabChange,
  snapshot,
  logicalDbName,
  savedViews,
  allTables,
  filteredTables,
  tableFilter,
  onTableFilterChange,
  dbSelection,
  onDbSelectionChange,
  onToggleViewId,
  onToggleTableId,
  onToggleOntologyId,
  ontologyDefinitions,
  localContext,
  compiledDbCharCount,
  compiledDbTruncated,
  dbContextAllowed = true,
  dbContextBlockedReason = null,
  allowDynamicDbTools = false,
  allowFullSchemaDbMcp = false,
  dbMcpAllowed = true,
  onAllowDynamicDbToolsChange,
  onAllowFullSchemaDbMcpChange,
  projectName,
  worktreePath,
  branchName,
  targetCommit,
  changedFiles,
  includeChangedSummary,
  onIncludeChangedSummaryChange,
  artifacts,
  sessions,
  toolLabels,
  activePlan,
  delegations,
  pendingPlanApproval,
  humanQuestions,
  activeVerdict,
  onOpenMissionReader,
  onJumpToSession,
  viewMode = "chat",
  hasMountedContext = false,
  onInjectIntoTerminal,
  onCopyContext,
  onCopy,
  onOpenFilePath,
  onLocateTable,
  onOpenTableInDatabase,
  onOpenSqlInQuery,
  onRunInTerminal,
  onOpenDatabaseMode,
  onOpenCodeMode,
  onRefreshChanges,
  worktreeHygiene,
  worktreeBootstrapConfig = null,
  activeCompareRunCount = 0,
  onOpenCompareBoard,
  onRefreshWorktreeHygiene,
  onCleanupManagedWorktree,
  onReviewChangesWithAgent,
}: AgentRightInspectorProps) {
  const { t } = useI18n();
  const dbSelectionAllowed = dbContextAllowed || (allowDynamicDbTools && dbMcpAllowed);
  const tabBaseId = useId();
  const [internalTab, setInternalTab] = useState<InspectorTab>("mission");
  const [confirmForceCleanPath, setConfirmForceCleanPath] = useState<string | null>(null);
  const activeTab = controlledTab ?? internalTab;
  const setActiveTab = (next: InspectorTab) => {
    setInternalTab(next);
    onActiveTabChange?.(next);
  };
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Expandable drill-downs inside Mission Control
  const [changesExpanded, setChangesExpanded] = useState(true);
  const [stepsExpanded, setStepsExpanded] = useState(true);
  const [delegationsExpanded, setDelegationsExpanded] = useState(true);
  const [artifactsExpanded, setArtifactsExpanded] = useState(true);

  const hasDbSelection = dbSelection.selectedViewIds.length > 0
    || dbSelection.selectedTableIds.length > 0
    || dbSelection.selectedOntologyIds.length > 0
    || dbSelection.includeLocalContext === true;
  const completedChecklistTasks = artifacts.tasks.filter((task) => task.checked).length;

  const orchestratorArtifacts = delegations
    .filter((d) => d.artifact !== null)
    .map((d) => d.artifact!);
  const groupedArtifactFiles = groupArtifactFiles(artifacts.files, worktreePath);
  const totalArtifactsCount = orchestratorArtifacts.length
    + groupedArtifactFiles.length
    + artifacts.tables.length
    + artifacts.sqlBlocks.length
    + artifacts.commands.length
    + artifacts.tasks.length;
  const runningDelegationsCount = delegations.filter((d) => d.status === "running").length;
  const openQuestions = humanQuestions.filter((q) => !q.resolved);
  const completedPlanSteps = activePlan
    ? activePlan.steps.filter((s) => s.state === "completed").length
    : 0;
  const isCompletelyIdle = !activePlan
    && delegations.length === 0
    && changedFiles.length === 0
    && totalArtifactsCount === 0;
  const missionAttentionCount = (pendingPlanApproval && !pendingPlanApproval.resolved ? 1 : 0)
    + openQuestions.length
    + runningDelegationsCount;

  const workspaceChangesGroup = (
    <section className="agents-mission-group">
      {changedFiles.length > 0 ? (
        <>
          <header className="agents-mission-group-head">
            <button
              type="button"
              className="agents-mission-group-toggle agents-mission-group-toggle--inline"
              aria-expanded={changesExpanded}
              onClick={() => setChangesExpanded((prev) => !prev)}
            >
              <span className="agents-mission-group-title">
                {t("agentsWorkspace.inspectorChangesTitle")}
              </span>
              <span className="agents-mission-group-count" data-tone="accent">
                {changedFiles.length}
              </span>
              <span className="agents-mission-chevron" data-open={changesExpanded ? "true" : "false"} aria-hidden="true">
                <ActionIcon name="chevronDown" />
              </span>
            </button>
            {onRefreshChanges && (
              <button
                type="button"
                className="agents-mission-head-icon-btn"
                title={t("agentsWorkspace.inspectorRefreshChanges")}
                aria-label={t("agentsWorkspace.inspectorRefreshChanges")}
                onClick={onRefreshChanges}
              >
                <ActionIcon name="refresh" />
              </button>
            )}
          </header>

          {changesExpanded && (
            <div className="agents-mission-group-card">
              <div className="agents-mission-changes-scroll">
                {changedFiles.map((file) => {
                  const parts = formatDisplayPath(file.path, worktreePath);
                  return (
                    <div key={file.path} className="agents-mission-grouped-item">
                      <button
                        type="button"
                        className="agents-mission-list-row"
                        disabled={!onOpenFilePath}
                        title={file.path}
                        aria-label={`${file.kind}: ${file.path}`}
                        onClick={() => onOpenFilePath?.({ relativePath: file.path })}
                      >
                        <span className="agents-mission-change-tile" data-kind={file.kind} aria-hidden="true">
                          {CHANGE_KIND_BADGE[file.kind]}
                        </span>
                        <span className="agents-mission-row-copy">
                          <span className="agents-mission-row-title">{parts.name}</span>
                          {parts.dir && <span className="agents-mission-row-sub">{parts.dir}</span>}
                        </span>
                        {onOpenFilePath && (
                          <span className="agents-mission-row-chevron" aria-hidden="true">
                            <ActionIcon name="chevronRight" />
                          </span>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="agents-mission-card-footer">
                {onOpenCodeMode && (
                  <button
                    type="button"
                    className="agents-mission-footer-btn"
                    title={t("agentsWorkspace.inspectorReviewInCode")}
                    onClick={onOpenCodeMode}
                  >
                    <ActionIcon name="code" />
                    <span>{t("agentsWorkspace.inspectorReviewInCodeShort")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="agents-mission-footer-btn agents-mission-footer-btn--accent"
                  title={t("agentsWorkspace.inspectorReviewWithAgent")}
                  onClick={onReviewChangesWithAgent}
                >
                  <ActionIcon name="ai" />
                  <span>{t("agentsWorkspace.inspectorReviewWithAgentShort")}</span>
                </button>
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <header className="agents-mission-group-head">
            <span className="agents-mission-group-title">
              {t("agentsWorkspace.inspectorChangesTitle")}
            </span>
            {onRefreshChanges && (
              <button
                type="button"
                className="agents-mission-head-icon-btn"
                title={t("agentsWorkspace.inspectorRefreshChanges")}
                aria-label={t("agentsWorkspace.inspectorRefreshChanges")}
                onClick={onRefreshChanges}
              >
                <ActionIcon name="refresh" />
              </button>
            )}
          </header>
          <div className="agents-mission-group-card">
            <div className="agents-mission-empty-row">
              <span className="agents-mission-leading-tile" aria-hidden="true">
                <ActionIcon name="diff" />
              </span>
              <span className="agents-mission-empty-copy">
                {t("agentsWorkspace.inspectorChangesEmpty")}
              </span>
            </div>
            {onOpenCodeMode && (
              <div className="agents-mission-card-footer">
                <button
                  type="button"
                  className="agents-mission-footer-btn"
                  title={t("agentsWorkspace.inspectorReviewInCode")}
                  onClick={onOpenCodeMode}
                >
                  <ActionIcon name="code" />
                  <span>{t("agentsWorkspace.inspectorReviewInCodeShort")}</span>
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );

  const tabs: ReadonlyArray<{ key: InspectorTab; label: string; count: number }> = [
    { key: "mission", label: t("agentsWorkspace.inspectorTab.mission"), count: missionAttentionCount },
    { key: "context", label: t("agentsWorkspace.inspectorTab.context"), count: dbSelection.selectedTableIds.length },
  ];

  return (
    <aside
      id={id}
      className="agents-workspace-dock"
      style={{ width }}
      aria-label={t("agentsWorkspace.contextDockTitle")}
    >
      <div
        className="agents-inspector-tabs"
        role="tablist"
        aria-label={t("agentsWorkspace.inspectorTabsLabel")}
      >
        {tabs.map((tab, index) => (
          <button
            key={tab.key}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            id={`${tabBaseId}-tab-${tab.key}`}
            type="button"
            role="tab"
            className="agents-inspector-tab"
            aria-selected={activeTab === tab.key}
            aria-controls={`${tabBaseId}-panel-${tab.key}`}
            tabIndex={activeTab === tab.key ? 0 : -1}
            onClick={() => setActiveTab(tab.key)}
            onKeyDown={(event) => {
              let nextIndex: number;
              if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
              else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
              else if (event.key === "Home") nextIndex = 0;
              else if (event.key === "End") nextIndex = tabs.length - 1;
              else return;
              event.preventDefault();
              const nextTab = tabs[nextIndex];
              if (!nextTab) return;
              setActiveTab(nextTab.key);
              tabRefs.current[nextIndex]?.focus();
            }}
          >
            <span>{tab.label}</span>
            {tab.count > 0 && (
              <span className="agents-inspector-tab-badge">
                {tab.count > 99 ? "99+" : tab.count}
              </span>
            )}
          </button>
        ))}
      </div>

      <div
        className="agents-inspector-scroll"
        role="tabpanel"
        id={`${tabBaseId}-panel-${activeTab}`}
        aria-labelledby={`${tabBaseId}-tab-${activeTab}`}
      >
        {activeTab === "mission" && (
          <div className="agents-mission-stack">
            {/* Group 1: Overview (only shown when a Mission Plan exists or the inspector is completely idle) */}
            {(activePlan || isCompletelyIdle) && (
              <section className="agents-mission-group">
                <header className="agents-mission-group-head">
                  <span className="agents-mission-group-title">
                    {t("agentsWorkspace.mission.overviewTitle")}
                  </span>
                  {activePlan ? (
                    <span
                      className="agents-mission-status-label"
                      data-tone={
                        activePlan.status === "accepted"
                          ? "ok"
                          : activePlan.status === "awaiting_approval"
                            ? "warn"
                            : activePlan.status === "blocked" || activePlan.status === "needs_changes"
                              ? "danger"
                              : "accent"
                      }
                    >
                      <span className="agents-mission-status-dot" aria-hidden="true" />
                      <span>{planStatusLabel(activePlan.status, activePlan.approved, t)}</span>
                    </span>
                  ) : (
                    <span className="agents-mission-status-label" data-tone="neutral">
                      <span className="agents-mission-status-dot" aria-hidden="true" />
                      <span>{t("agentsWorkspace.mission.idleBadge")}</span>
                    </span>
                  )}
                </header>

                <div className="agents-mission-group-card">
                  {activePlan ? (
                    <>
                      <div className="agents-mission-card-slot">
                        <button
                          type="button"
                          className="agents-mission-plan-row"
                          onClick={() => onOpenMissionReader?.({ kind: "plan" })}
                        >
                          <span className="agents-mission-leading-tile agents-mission-leading-tile--accent" aria-hidden="true">
                            <ActionIcon name="ai" />
                          </span>
                          <span className="agents-mission-row-copy">
                            <strong className="agents-mission-plan-title">{activePlan.title}</strong>
                            <span className="agents-mission-row-sub">
                              {activePlan.autonomyLevel}
                              {activePlan.acceptanceCriteria.length > 0
                                ? ` · ${t("agentsWorkspace.orchestrator.criteriaCount", { count: activePlan.acceptanceCriteria.length })}`
                                : ""}
                              {activePlan.constraints.length > 0
                                ? ` · ${t("agentsWorkspace.orchestrator.constraintsCount", { count: activePlan.constraints.length })}`
                                : ""}
                            </span>
                          </span>
                          <span className="agents-mission-row-chevron" aria-hidden="true">
                            <ActionIcon name="chevronRight" />
                          </span>
                        </button>

                        {((pendingPlanApproval && !pendingPlanApproval.resolved) || openQuestions.length > 0) && (
                          <div className="agents-mission-card-inset">
                            <button
                              type="button"
                              className="agents-mission-attention-pill"
                              onClick={() => onOpenMissionReader?.({ kind: "plan" })}
                            >
                              <span className="agents-orch-inline-dot" data-tone="warn" />
                              <span>{t("agentsWorkspace.orchestrator.approveInChatHint")}</span>
                              <span className="agents-mission-row-chevron" aria-hidden="true">
                                <ActionIcon name="chevronRight" />
                              </span>
                            </button>
                          </div>
                        )}
                      </div>

                      {activeVerdict && (
                        <div className="agents-mission-card-inset agents-mission-card-inset--verdict">
                          <button
                            type="button"
                            className="agents-mission-verdict"
                            data-verdict={activeVerdict.verdict}
                            onClick={() => onOpenMissionReader?.({ kind: "plan" })}
                          >
                            <div className="agents-mission-verdict-head">
                              <span className="agents-mission-verdict-title">
                                <ActionIcon name={activeVerdict.verdict === "accepted" ? "check" : "info"} />
                                <strong>{t(`agentsWorkspace.orchestrator.verdict.${activeVerdict.verdict}`)}</strong>
                              </span>
                              {activeVerdict.diffFingerprint && (
                                <code className="agents-mission-fp">{activeVerdict.diffFingerprint.slice(0, 8)}</code>
                              )}
                            </div>
                            <p className="agents-mission-verdict-summary">
                              {activeVerdict.summary}
                            </p>
                          </button>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="agents-mission-idle-card">
                      <span className="agents-mission-leading-tile agents-mission-leading-tile--accent" aria-hidden="true">
                        <ActionIcon name="ai" />
                      </span>
                      <div className="agents-mission-idle-copy">
                        <strong>{t("agentsWorkspace.mission.idleTitle")}</strong>
                        <p>{t("agentsWorkspace.mission.idleHint")}</p>
                      </div>
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* When there's no active mission, promote Workspace Changes directly to top */}
            {!activePlan && workspaceChangesGroup}

            {/* Group 2: Plan Steps (only shown when plan has steps) */}
            {activePlan && activePlan.steps.length > 0 && (
              <section className="agents-mission-group">
                <button
                  type="button"
                  className="agents-mission-group-toggle"
                  aria-expanded={stepsExpanded}
                  onClick={() => setStepsExpanded((prev) => !prev)}
                >
                  <span className="agents-mission-group-title">
                    {t("agentsWorkspace.mission.stepsTitle")}
                  </span>
                  <span className="agents-mission-group-count">
                    {`${completedPlanSteps}/${activePlan.steps.length}`}
                  </span>
                  <span className="agents-mission-chevron" data-open={stepsExpanded ? "true" : "false"} aria-hidden="true">
                    <ActionIcon name="chevronDown" />
                  </span>
                </button>

                {stepsExpanded && (
                  <ul className="agents-mission-group-card agents-mission-grouped-list">
                    {activePlan.steps.map((step) => {
                      const role = sessions.find((s) => s.id === step.assigneeRoleId);
                      const identity = role ? resolveAgentIdentity(role) : null;
                      const tone = step.contractViolation || step.state === "failed"
                        ? "danger"
                        : step.stale
                          ? "warn"
                          : step.state === "completed"
                            ? "ok"
                            : step.state === "running"
                              ? "accent"
                              : "neutral";
                      const stateText = stepStateLabel(step.state, step.stale, t);
                      return (
                        <li key={step.id} className="agents-mission-grouped-item">
                          <button
                            type="button"
                            className="agents-mission-list-row"
                            title={t("agentsWorkspace.orchestrator.jumpToAgent")}
                            onClick={() => onJumpToSession?.(step.assigneeRoleId)}
                          >
                            {identity ? (
                              <AgentAvatar
                                portraitId={identity.portraitId}
                                size="xs"
                                badge={step.state === "running" ? "running" : null}
                              />
                            ) : (
                              <span className="agents-mission-leading-tile" aria-hidden="true">
                                <span className="agents-orch-inline-dot" data-tone={tone} />
                              </span>
                            )}
                            <span className="agents-mission-row-copy">
                              <span className="agents-mission-row-title">{step.title}</span>
                              <span className="agents-mission-row-sub">
                                {step.assigneeLabel}
                                {step.assigneeTool ? ` · ${toolLabels[step.assigneeTool]}` : ""}
                                {" · "}
                                {stepModeLabel(step.mode, t)}
                                {step.crossEngine ? ` · ${t("agentsWorkspace.orchestrator.crossEngineBadge")}` : ""}
                              </span>
                            </span>
                            {tone === "ok" ? (
                              <span className="agents-mission-state-check" title={stateText} aria-label={stateText}>
                                <ActionIcon name="check" />
                              </span>
                            ) : tone === "neutral" ? (
                              <span className="agents-mission-state-ring" title={stateText} aria-label={stateText} />
                            ) : (
                              <span className="agents-mission-state-text" data-tone={tone}>
                                <span className="agents-mission-status-dot" aria-hidden="true" />
                                <span>{stateText}</span>
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {/* Group 3: Delegations (only shown when delegations exist) */}
            {delegations.length > 0 && (
              <section className="agents-mission-group">
                <button
                  type="button"
                  className="agents-mission-group-toggle"
                  aria-expanded={delegationsExpanded}
                  onClick={() => setDelegationsExpanded((prev) => !prev)}
                >
                  <span className="agents-mission-group-title">
                    {t("agentsWorkspace.mission.delegationsTitle")}
                  </span>
                  <span
                    className="agents-mission-group-count"
                    data-tone={runningDelegationsCount > 0 ? "accent" : undefined}
                  >
                    {delegations.length}
                  </span>
                  <span className="agents-mission-chevron" data-open={delegationsExpanded ? "true" : "false"} aria-hidden="true">
                    <ActionIcon name="chevronDown" />
                  </span>
                </button>

                {delegationsExpanded && (
                  <ul className="agents-mission-group-card agents-mission-grouped-list">
                    {[...delegations].reverse().map((delegation) => {
                      const role = sessions.find((s) => s.id === delegation.targetRoleId);
                      const identity = role ? resolveAgentIdentity(role) : null;
                      const isReadOnlyCheck = delegation.mode === "read_only" || delegation.mode === "verify";
                      const unchangedVerified = isReadOnlyCheck
                        && delegation.status === "completed"
                        && !delegation.contractViolation
                        && delegation.beforeFingerprint
                        && delegation.afterFingerprint === delegation.beforeFingerprint;
                      const tone = delegation.contractViolation || delegation.status === "failed"
                        ? "danger"
                        : delegation.status === "completed"
                          ? "ok"
                          : "accent";
                      const stateText = stepStateLabel(delegation.status, false, t);
                      return (
                        <li key={delegation.delegationId} className="agents-mission-grouped-item">
                          <button
                            type="button"
                            className="agents-mission-list-row"
                            title={t("agentsWorkspace.orchestrator.jumpToAgent")}
                            onClick={() => onJumpToSession?.(delegation.targetRoleId)}
                          >
                            {identity ? (
                              <AgentAvatar
                                portraitId={identity.portraitId}
                                size="xs"
                                badge={delegation.status === "running" ? "running" : null}
                              />
                            ) : (
                              <span className="agents-mission-leading-tile" aria-hidden="true">
                                <ActionIcon name="agent" />
                              </span>
                            )}
                            <span className="agents-mission-row-copy">
                              <span className="agents-mission-row-title">
                                {delegation.title || delegation.targetRoleLabel}
                              </span>
                              <span className="agents-mission-row-sub">
                                {delegation.targetRoleLabel} · {toolLabels[delegation.targetTool]} · {stepModeLabel(delegation.mode, t)}
                                {unchangedVerified ? ` · ${t("agentsWorkspace.orchestrator.zeroMutationVerified")}` : ""}
                              </span>
                            </span>
                            {tone === "ok" ? (
                              <span className="agents-mission-state-check" title={stateText} aria-label={stateText}>
                                <ActionIcon name="check" />
                              </span>
                            ) : (
                              <span className="agents-mission-state-text" data-tone={tone}>
                                <span className="agents-mission-status-dot" aria-hidden="true" />
                                <span>{stateText}</span>
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {/* When an active mission exists, show Workspace Changes cleanly below execution groups */}
            {activePlan && workspaceChangesGroup}

            {/* Group 4: Artifacts (only shown when artifacts exist) */}
            {totalArtifactsCount > 0 && (
              <section className="agents-mission-group">
                <button
                  type="button"
                  className="agents-mission-group-toggle"
                  aria-expanded={artifactsExpanded}
                  onClick={() => setArtifactsExpanded((prev) => !prev)}
                >
                  <span className="agents-mission-group-title">
                    {t("agentsWorkspace.inspectorTab.artifacts")}
                  </span>
                  <span className="agents-mission-group-count">
                    {totalArtifactsCount}
                  </span>
                  <span className="agents-mission-chevron" data-open={artifactsExpanded ? "true" : "false"} aria-hidden="true">
                    <ActionIcon name="chevronDown" />
                  </span>
                </button>

                {artifactsExpanded && (
                  <div className="agents-mission-group-card agents-mission-grouped-list">
                    {orchestratorArtifacts.map((art) => (
                      <div key={art.id} className="agents-mission-grouped-item">
                        <button
                          type="button"
                          className="agents-mission-list-row"
                          onClick={() => onOpenMissionReader?.({ kind: "artifact", artifactId: art.id })}
                        >
                          <span className="agents-mission-leading-tile agents-mission-leading-tile--accent" aria-hidden="true">
                            <ActionIcon name="report" />
                          </span>
                          <span className="agents-mission-row-copy">
                            <span className="agents-mission-row-title">{art.title}</span>
                            <span className="agents-mission-row-sub">
                              {art.targetRoleLabel} · {toolLabels[art.targetTool]}
                            </span>
                          </span>
                          <span className="agents-mission-row-chevron" aria-hidden="true">
                            <ActionIcon name="chevronRight" />
                          </span>
                        </button>
                      </div>
                    ))}

                    {artifacts.tables.map((table) => (
                      <div key={table.key} className="agents-mission-grouped-item agents-mission-table-item">
                        <button
                          type="button"
                          className="agents-mission-list-row"
                          disabled={!onLocateTable}
                          title={t("agentsWorkspace.inspectorLocateInModel", { table: table.key })}
                          onClick={() => onLocateTable?.({ schema: table.schema, name: table.name })}
                        >
                          <span className="agents-mission-leading-tile" aria-hidden="true">
                            <ActionIcon name="table" />
                          </span>
                          <span className="agents-mission-row-copy">
                            <span className="agents-mission-row-title">{table.name}</span>
                            <span className="agents-mission-row-sub">{table.schema}</span>
                          </span>
                        </button>
                        {onOpenTableInDatabase && (
                          <button
                            type="button"
                            className="agents-inspector-mini-btn agents-mission-row-action"
                            title={t("agentsWorkspace.inspectorOpenInDatabase", { table: table.key })}
                            aria-label={t("agentsWorkspace.inspectorOpenInDatabase", { table: table.key })}
                            onClick={() => onOpenTableInDatabase({ schema: table.schema, name: table.name })}
                          >
                            <ActionIcon name="database" />
                          </button>
                        )}
                      </div>
                    ))}

                    {groupedArtifactFiles.map((fileGroup) => {
                      const numberedLocs = fileGroup.locations.filter((loc) => loc.line !== undefined);
                      const primaryLoc = numberedLocs[0] ?? fileGroup.locations[0];
                      const hasMultipleLines = numberedLocs.length > 1;
                      return (
                        <div key={fileGroup.canonicalKey} className="agents-mission-grouped-item agents-mission-file-item">
                          <button
                            type="button"
                            className="agents-mission-list-row"
                            disabled={!onOpenFilePath}
                            title={fileGroup.relativePath}
                            onClick={() => onOpenFilePath?.({
                              relativePath: fileGroup.relativePath,
                              line: primaryLoc?.line,
                              column: primaryLoc?.column,
                            })}
                          >
                            <span className="agents-mission-leading-tile" aria-hidden="true">
                              <ActionIcon name="codeDocument" />
                            </span>
                            <span className="agents-mission-row-copy">
                              <span className="agents-mission-row-title">{fileGroup.basename}</span>
                              {fileGroup.displayDir && (
                                <span className="agents-mission-row-sub">{fileGroup.displayDir}</span>
                              )}
                            </span>
                            {!hasMultipleLines && primaryLoc?.line !== undefined ? (
                              <span className="agents-mission-line-ref">:{primaryLoc.line}</span>
                            ) : !hasMultipleLines && onOpenFilePath ? (
                              <span className="agents-mission-row-chevron" aria-hidden="true">
                                <ActionIcon name="chevronRight" />
                              </span>
                            ) : null}
                          </button>
                          {hasMultipleLines && (
                            <div className="agents-mission-line-chips">
                              {numberedLocs.slice(0, 6).map((loc) => (
                                <button
                                  key={loc.key}
                                  type="button"
                                  className="agents-mission-line-chip"
                                  disabled={!onOpenFilePath}
                                  aria-label={`${fileGroup.basename}:${loc.line}`}
                                  onClick={() => onOpenFilePath?.({
                                    relativePath: fileGroup.relativePath,
                                    line: loc.line,
                                    column: loc.column,
                                  })}
                                >
                                  :{loc.line}
                                </button>
                              ))}
                              {numberedLocs.length > 6 && (
                                <span className="agents-mission-line-more">+{numberedLocs.length - 6}</span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}

                  {artifacts.sqlBlocks.map((item) => (
                    <div key={item.id} className="agents-workspace-dock-card agents-inspector-snippet-card">
                      <code className="agents-inspector-snippet-preview">{item.preview}</code>
                      <div className="agents-inspector-snippet-actions">
                        <span className="agents-inspector-snippet-lang">{item.language}</span>
                        <div className="agents-inspector-snippet-btns">
                          {onOpenSqlInQuery && (
                            <button
                              type="button"
                              className="agents-inspector-mini-btn agents-inspector-mini-btn--accent"
                              onClick={() => onOpenSqlInQuery(item.sql)}
                            >
                              <ActionIcon name="database" />
                              <span>{t("agentsWorkspace.renderer.openInQuery")}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="agents-inspector-mini-btn"
                            aria-label={t("codeReview.copy")}
                            title={t("codeReview.copy")}
                            onClick={() => onCopy(item.sql)}
                          >
                            <ActionIcon name="copy" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}

                  {artifacts.commands.map((item) => (
                    <div key={item.id} className="agents-workspace-dock-card agents-inspector-snippet-card">
                      <code className="agents-inspector-snippet-preview">{item.preview}</code>
                      <div className="agents-inspector-snippet-actions">
                        <span className="agents-inspector-snippet-lang">{item.language}</span>
                        <div className="agents-inspector-snippet-btns">
                          {onRunInTerminal && (
                            <button
                              type="button"
                              className="agents-inspector-mini-btn agents-inspector-mini-btn--accent"
                              onClick={() => onRunInTerminal(item.command)}
                            >
                              <ActionIcon name="terminal" />
                              <span>{t("agentsWorkspace.renderer.sendToTerminal")}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="agents-inspector-mini-btn"
                            aria-label={t("codeReview.copy")}
                            title={t("codeReview.copy")}
                            onClick={() => onCopy(item.command)}
                          >
                            <ActionIcon name="copy" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}

                  {artifacts.tasks.length > 0 && (
                    <div className="agents-inspector-task-list">
                      <span className="agents-mission-subcount">
                        {t("agentsWorkspace.inspectorTasksTitle")} ({completedChecklistTasks}/{artifacts.tasks.length})
                      </span>
                      {artifacts.tasks.map((task) => (
                        <div key={task.id} className="agents-inspector-task-row" data-checked={task.checked ? "true" : "false"}>
                          <span className="agents-inspector-task-box" aria-hidden="true">
                            {task.checked && <ActionIcon name="check" />}
                          </span>
                          <span>{task.text}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
            )}
          </div>
        )}

        {activeTab === "context" && (
          <>
            <section className="agents-workspace-dock-group">
              <header className="agents-workspace-dock-header">
                <h3>{t("agentsWorkspace.dbContextTitle")}</h3>
                <button
                  type="button"
                  className="agents-workspace-link-btn"
                  data-hidden={hasDbSelection ? "false" : "true"}
                  disabled={!hasDbSelection || !dbContextAllowed}
                  tabIndex={hasDbSelection && dbContextAllowed ? 0 : -1}
                  onClick={() => onDbSelectionChange({ ...EMPTY_DB_CONTEXT_SELECTION })}
                >
                  {t("agentsWorkspace.dbContextClear")}
                </button>
              </header>

              {!snapshot ? (
                <div className="agents-workspace-dock-card agents-inspector-empty-card">
                  <p className="agents-workspace-hint">{t("agentsWorkspace.dbContextEmpty")}</p>
                  {onOpenDatabaseMode && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="small"
                      onClick={onOpenDatabaseMode}
                    >
                      <ActionIcon name="database" />
                      <span>{t("agentsWorkspace.inspectorConnectDatabase")}</span>
                    </Button>
                  )}
                </div>
              ) : (
                <div className="agents-workspace-dock-card">
                  <div className="agents-workspace-db-identity">
                    <strong>{logicalDbName}</strong>
                    <span className="agents-workspace-engine-badge">
                      {DB_ENGINE_LABELS[snapshot.database.databaseType]}
                    </span>
                  </div>

                  {!dbContextAllowed && dbContextBlockedReason && (
                    <p className="agents-workspace-privacy-note" role="status">
                      {dbContextBlockedReason}
                    </p>
                  )}

                  <div className="agents-workspace-budget-block">
                    <div className="agents-workspace-budget-row">
                      <span>
                        {t("agentsWorkspace.dbContextBudget", {
                          used: compiledDbCharCount,
                          max: MAX_DB_CONTEXT_CHARS,
                        })}
                      </span>
                      {compiledDbTruncated && (
                        <span className="agents-workspace-outdated-pill">
                          {t("agentsWorkspace.dbContextTruncated")}
                        </span>
                      )}
                    </div>
                    <div className="agents-workspace-budget-track" aria-hidden="true">
                      <div
                        className="agents-workspace-budget-fill"
                        style={{
                          width: `${Math.min(100, Math.round((compiledDbCharCount / MAX_DB_CONTEXT_CHARS) * 100))}%`,
                        }}
                      />
                    </div>
                  </div>

                  {onAllowDynamicDbToolsChange && (
                    <div className="agents-workspace-dock-sub">
                      <label className="agents-workspace-check-item">
                        <input
                          type="checkbox"
                          disabled={!dbMcpAllowed}
                          checked={allowDynamicDbTools && dbMcpAllowed}
                          onChange={(e) => onAllowDynamicDbToolsChange(e.currentTarget.checked)}
                        />
                        <span>{t("agentsWorkspace.dbMcpToggleLabel")}</span>
                      </label>
                      <p className="agents-workspace-hint">
                        {t("agentsWorkspace.dbMcpToggleHint")}
                      </p>
                      {allowDynamicDbTools && dbMcpAllowed && onAllowFullSchemaDbMcpChange && (
                        <>
                          <label className="agents-workspace-check-item">
                            <input
                              type="checkbox"
                              checked={allowFullSchemaDbMcp}
                              onChange={(e) => onAllowFullSchemaDbMcpChange(e.currentTarget.checked)}
                            />
                            <span>{t("agentsWorkspace.dbMcpFullSchemaLabel")}</span>
                          </label>
                          <p className="agents-workspace-hint">
                            {t("agentsWorkspace.dbMcpFullSchemaHint")}
                          </p>
                        </>
                      )}
                    </div>
                  )}

                  {savedViews.length > 0 && (
                    <div className="agents-workspace-dock-sub">
                      <h4>{t("agentsWorkspace.dbContextViews")}</h4>
                      <div className="agents-workspace-check-list">
                        {savedViews.map((view) => (
                          <label key={view.id} className="agents-workspace-check-item">
                            <input
                              type="checkbox"
                              disabled={!dbSelectionAllowed}
                              checked={dbSelection.selectedViewIds.includes(view.id)}
                              onChange={() => onToggleViewId(view.id)}
                            />
                            <span>{view.name}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {allTables.length > 0 && (
                    <div className="agents-workspace-dock-sub">
                      <div className="agents-workspace-section-head">
                        <h4>{t("agentsWorkspace.dbContextTables")}</h4>
                        <span
                          className="agents-workspace-count"
                          data-hidden={dbSelection.selectedTableIds.length > 0 ? "false" : "true"}
                        >
                          {t("agentsWorkspace.selectedTablesCount", { count: dbSelection.selectedTableIds.length })}
                        </span>
                      </div>
                      <input
                        type="search"
                        className="agents-workspace-table-search"
                        value={tableFilter}
                        placeholder={t("agentsWorkspace.dbContextTableFilter")}
                        aria-label={t("agentsWorkspace.dbContextTableFilter")}
                        onChange={(e) => onTableFilterChange(e.currentTarget.value)}
                      />
                      <div className="agents-workspace-check-list agents-workspace-check-scroll">
                        {filteredTables.map((table) => {
                          const tableId = formatTableId(table.key.schema, table.key.name);
                          return (
                            <label key={tableId} className="agents-workspace-check-item">
                              <input
                                type="checkbox"
                                disabled={!dbSelectionAllowed}
                                checked={dbSelection.selectedTableIds.includes(tableId)}
                                onChange={() => onToggleTableId(tableId)}
                              />
                              <span title={tableId}>{tableId}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <label className="agents-workspace-check-item">
                    <input
                      type="checkbox"
                      disabled={!dbContextAllowed}
                      checked={dbSelection.includeVirtualRelationships}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked;
                        onDbSelectionChange((prev) => ({
                          ...prev,
                          includeVirtualRelationships: checked,
                        }));
                      }}
                    />
                    <span>{t("agentsWorkspace.dbContextVirtualRels")}</span>
                  </label>

                  {localContext?.hasAny && (
                    <div className="agents-workspace-local-context">
                      <label className="agents-workspace-check-item">
                        <input
                          type="checkbox"
                          disabled={!dbContextAllowed}
                          checked={dbSelection.includeLocalContext === true}
                          onChange={(e) => {
                            const checked = e.currentTarget.checked;
                            onDbSelectionChange((prev) => ({
                              ...prev,
                              includeLocalContext: checked,
                            }));
                          }}
                        />
                        <span>{t("agentsWorkspace.dbContextLocalHabits")}</span>
                      </label>
                      <details className="agents-workspace-local-context-details">
                        <summary>
                          {t("agentsWorkspace.dbContextLocalHabitsPreview", {
                            count: new Set([
                              ...localContext.workingTables,
                              ...localContext.frequentTables,
                              ...localContext.savedQueryTables,
                            ]).size + localContext.frequentJoins.length,
                          })}
                        </summary>
                        <div className="agents-workspace-local-context-body">
                          {localContext.workingTables.length > 0 && (
                            <div className="agents-workspace-local-context-group">
                              <strong>{t("localContext.workingTables")}</strong>
                              <ul>
                                {localContext.workingTables.map((table) => (
                                  <li key={table}><code>{table}</code></li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {localContext.frequentTables.length > 0 && (
                            <div className="agents-workspace-local-context-group">
                              <strong>{t("localContext.frequentTables")}</strong>
                              <ul>
                                {localContext.frequentTables.map((table) => (
                                  <li key={table}><code>{table}</code></li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {localContext.frequentJoins.length > 0 && (
                            <div className="agents-workspace-local-context-group">
                              <strong>{t("localContext.frequentJoins")}</strong>
                              <ul>
                                {localContext.frequentJoins.map((join) => (
                                  <li key={`${join.tableA}\0${join.tableB}`}>
                                    <code>{join.tableA}</code>
                                    {" ↔ "}
                                    <code>{join.tableB}</code>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {localContext.savedQueryTables.length > 0 && (
                            <div className="agents-workspace-local-context-group">
                              <strong>{t("localContext.savedQueryTables")}</strong>
                              <ul>
                                {localContext.savedQueryTables.map((table) => (
                                  <li key={table}><code>{table}</code></li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      </details>
                    </div>
                  )}

                  {ontologyDefinitions.length > 0 && (
                    <div className="agents-workspace-dock-sub">
                      <h4>{t("agentsWorkspace.dbContextOntology")}</h4>
                      <div className="agents-workspace-check-list">
                        {ontologyDefinitions.map((entry) => (
                          <label key={entry.id} className="agents-workspace-check-item">
                            <input
                              type="checkbox"
                              disabled={!dbSelectionAllowed}
                              checked={dbSelection.selectedOntologyIds.includes(entry.id)}
                              onChange={() => onToggleOntologyId(entry.id)}
                            />
                            <span>{entry.definition.name}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  <p className="agents-workspace-privacy-note">{t("agentsWorkspace.dbContextPrivacy")}</p>
                </div>
              )}
            </section>

            <section className="agents-workspace-dock-group">
              <header className="agents-workspace-dock-header">
                <h3>{t("agentsWorkspace.codeContextTitle")}</h3>
              </header>
              <div className="agents-workspace-dock-card">
                <dl className="agents-workspace-meta-flat">
                  <div>
                    <dt>{t("agentsWorkspace.projectLabel")}</dt>
                    <dd>{projectName}</dd>
                  </div>
                  {branchName && (
                    <div>
                      <dt>{t("agentsWorkspace.inspectorBranchLabel")}</dt>
                      <dd>{branchName}</dd>
                    </div>
                  )}
                  {targetCommit && (
                    <div>
                      <dt>{t("codeReview.agents.versionAnchor")}</dt>
                      <dd>{targetCommit.slice(0, 10)}</dd>
                    </div>
                  )}
                  <div>
                    <dt>{t("codeReview.changesLabel")}</dt>
                    <dd>{String(changedFiles.length)}</dd>
                  </div>
                </dl>
                {changedFiles.length > 0 && (
                  <label className="agents-workspace-check-item">
                    <input
                      type="checkbox"
                      checked={includeChangedSummary}
                      onChange={(e) => onIncludeChangedSummaryChange(e.currentTarget.checked)}
                    />
                    <span>{t("agentsWorkspace.codeContextIncludeChanged", { count: changedFiles.length })}</span>
                  </label>
                )}
              </div>
            </section>

            {((worktreeHygiene && worktreeHygiene.entries.length > 0)
              || (worktreeBootstrapConfig && worktreeBootstrapConfig.configSources.length > 0)
              || activeCompareRunCount > 0) && (
              <section className="agents-workspace-dock-group">
                <header className="agents-workspace-dock-header">
                  <h3>{t("agentsWorkspace.worktreeHygieneTitle")}</h3>
                  <div className="agents-orch-approval-actions">
                    {worktreeHygiene && worktreeHygiene.entries.length > 0 && (
                      <span className="agents-mission-count-pill">{worktreeHygiene.entries.length}</span>
                    )}
                    {activeCompareRunCount > 0 && onOpenCompareBoard && (
                      <button
                        type="button"
                        className="agents-workspace-link-btn"
                        onClick={onOpenCompareBoard}
                      >
                        {t("agentsWorkspace.compare.openBoard")}
                      </button>
                    )}
                    {onRefreshWorktreeHygiene && (
                      <button
                        type="button"
                        className="agents-workspace-link-btn"
                        onClick={onRefreshWorktreeHygiene}
                      >
                        {t("agentsWorkspace.worktreeHygieneRefresh")}
                      </button>
                    )}
                  </div>
                </header>
                <div className="agents-workspace-dock-card">
                  {worktreeBootstrapConfig && worktreeBootstrapConfig.configSources.length > 0 && (
                    <div
                      className="agents-bootstrap-status-row"
                      data-active="true"
                      title={t("agentsWorkspace.worktreeBootstrapSources", {
                        sources: worktreeBootstrapConfig.configSources.join(", "),
                      })}
                    >
                      <span>
                        {t("agentsWorkspace.worktreeBootstrapBadge", {
                          copy: worktreeBootstrapConfig.copyPatterns.length,
                          symlink: worktreeBootstrapConfig.symlinkPaths.length,
                        })}
                      </span>
                    </div>
                  )}
                  {worktreeHygiene && worktreeHygiene.entries.length > 0 && (
                  <div className="agents-workspace-check-list">
                    {worktreeHygiene.entries.map((entry) => {
                      const occupied = entry.activeCliSessions > 0 || entry.activeTerminalSessions > 0;
                      const isActiveWorkspace = entry.blockReasons.includes("active_workspace");
                      const hasGitWarning = entry.dirtyFiles > 0 || entry.untrackedFiles > 0 || entry.unpushedCommits > 0;
                      const canForceClean = !occupied && !isActiveWorkspace && !entry.safeToClean && hasGitWarning;
                      const confirmingForce = confirmForceCleanPath === entry.path;
                      return (
                        <div key={entry.path} className="agents-orch-inline-row">
                          <span className="agents-orch-inline-text">
                            <strong>{entry.name}</strong>
                            <span>
                              {entry.branch ?? t("agentsWorkspace.worktreeHygieneDetached")}
                              {isActiveWorkspace
                                ? ` · ${t("agentsWorkspace.worktreeHygieneActiveWorkspace")}`
                                : occupied
                                  ? ` · ${t("agentsWorkspace.worktreeHygieneInUse")}`
                                  : hasGitWarning
                                    ? ` · ${t("agentsWorkspace.worktreeHygieneDetails", {
                                        dirty: entry.dirtyFiles,
                                        untracked: entry.untrackedFiles,
                                        unpushed: entry.unpushedCommits,
                                      })}`
                                    : ""}
                            </span>
                          </span>
                          {onCleanupManagedWorktree && entry.safeToClean && (
                            <button
                              type="button"
                              className="agents-orch-inline-link"
                              onClick={() => onCleanupManagedWorktree(entry.path, false)}
                            >
                              {t("agentsWorkspace.worktreeHygieneClean")}
                            </button>
                          )}
                          {onCleanupManagedWorktree && canForceClean && (
                            confirmingForce ? (
                              <button
                                type="button"
                                className="agents-orch-inline-link"
                                onClick={() => {
                                  setConfirmForceCleanPath(null);
                                  onCleanupManagedWorktree(entry.path, true);
                                }}
                              >
                                {t("agentsWorkspace.worktreeHygieneForceConfirm")}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="agents-orch-inline-link"
                                onClick={() => setConfirmForceCleanPath(entry.path)}
                              >
                                {t("agentsWorkspace.worktreeHygieneForceClean")}
                              </button>
                            )
                          )}
                        </div>
                      );
                    })}
                  </div>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </div>

      {activeTab === "context" && (
        <footer className="agents-inspector-context-footer">
          {viewMode === "terminal" ? (
            <>
              <Button
                type="button"
                variant="primary"
                size="small"
                className="agents-inspector-context-inject-btn"
                disabled={!hasMountedContext || !onInjectIntoTerminal}
                onClick={() => onInjectIntoTerminal?.()}
              >
                <ActionIcon name="terminal" />
                <span>{t("agentsWorkspace.injectIntoTerminal")}</span>
              </Button>
              <span className="agents-inspector-context-hint">
                {hasMountedContext
                  ? t("agentsWorkspace.contextFooterTerminalReady")
                  : t("agentsWorkspace.contextFooterEmpty")}
              </span>
            </>
          ) : (
            <div className="agents-inspector-context-chat-row">
              <span className="agents-inspector-context-hint" data-active={hasMountedContext ? "true" : "false"}>
                {hasMountedContext
                  ? t("agentsWorkspace.contextFooterAutoAttached")
                  : t("agentsWorkspace.contextFooterEmpty")}
              </span>
              {hasMountedContext && onCopyContext && (
                <button
                  type="button"
                  className="agents-inspector-mini-btn"
                  aria-label={t("codeReview.copy")}
                  title={t("codeReview.copy")}
                  onClick={onCopyContext}
                >
                  <ActionIcon name="copy" />
                  <span>{t("agentsWorkspace.contextFooterCopy")}</span>
                </button>
              )}
            </div>
          )}
        </footer>
      )}
    </aside>
  );
}
