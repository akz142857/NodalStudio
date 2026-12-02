import { useId, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { CodeReviewChange } from "../../platform/code-review";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { DatabaseSnapshot, SavedView, TableDefinition } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import type { SessionArtifacts } from "./agent-artifacts";
import type { AgentTableRef } from "./renderer";
import {
  EMPTY_DB_CONTEXT_SELECTION,
  formatTableId,
  MAX_DB_CONTEXT_CHARS,
  type AgentDbContextSelection,
} from "./agent-db-context";

export type InspectorTab = "context" | "artifacts" | "changes";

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

function splitPathParts(fullPath: string): { name: string; dir: string } {
  const idx = Math.max(fullPath.lastIndexOf("/"), fullPath.lastIndexOf("\\"));
  if (idx === -1) return { name: fullPath, dir: "" };
  return { name: fullPath.slice(idx + 1), dir: fullPath.slice(0, idx) };
}

export interface AgentRightInspectorProps {
  id: string;
  width: number;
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
  compiledDbCharCount: number;
  compiledDbTruncated: boolean;
  projectName: string;
  branchName: string | null;
  targetCommit: string | null;
  changedFiles: readonly CodeReviewChange[];
  includeChangedSummary: boolean;
  onIncludeChangedSummaryChange: (value: boolean) => void;
  artifacts: SessionArtifacts;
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
  onReviewChangesWithAgent: () => void;
}

export function AgentRightInspector({
  id,
  width,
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
  compiledDbCharCount,
  compiledDbTruncated,
  projectName,
  branchName,
  targetCommit,
  changedFiles,
  includeChangedSummary,
  onIncludeChangedSummaryChange,
  artifacts,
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
  onReviewChangesWithAgent,
}: AgentRightInspectorProps) {
  const { t } = useI18n();
  const tabBaseId = useId();
  const [activeTab, setActiveTab] = useState<InspectorTab>("context");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const hasDbSelection = dbSelection.selectedViewIds.length > 0
    || dbSelection.selectedTableIds.length > 0
    || dbSelection.selectedOntologyIds.length > 0;
  const completedTasks = artifacts.tasks.filter((task) => task.checked).length;
  const tabs: ReadonlyArray<{ key: InspectorTab; label: string; count: number }> = [
    { key: "context", label: t("agentsWorkspace.inspectorTab.context"), count: 0 },
    { key: "artifacts", label: t("agentsWorkspace.inspectorTab.artifacts"), count: artifacts.totalCount },
    { key: "changes", label: t("agentsWorkspace.inspectorTab.changes"), count: changedFiles.length },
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
        {activeTab === "context" && (
          <>
            <section className="agents-workspace-dock-group">
              <header className="agents-workspace-dock-header">
                <h3>{t("agentsWorkspace.dbContextTitle")}</h3>
                <button
                  type="button"
                  className="agents-workspace-link-btn"
                  data-hidden={hasDbSelection ? "false" : "true"}
                  disabled={!hasDbSelection}
                  tabIndex={hasDbSelection ? 0 : -1}
                  onClick={() => onDbSelectionChange(EMPTY_DB_CONTEXT_SELECTION)}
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

                  {savedViews.length > 0 && (
                    <div className="agents-workspace-dock-sub">
                      <h4>{t("agentsWorkspace.dbContextViews")}</h4>
                      <div className="agents-workspace-check-list">
                        {savedViews.map((view) => (
                          <label key={view.id} className="agents-workspace-check-item">
                            <input
                              type="checkbox"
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

                  {ontologyDefinitions.length > 0 && (
                    <div className="agents-workspace-dock-sub">
                      <h4>{t("agentsWorkspace.dbContextOntology")}</h4>
                      <div className="agents-workspace-check-list">
                        {ontologyDefinitions.map((entry) => (
                          <label key={entry.id} className="agents-workspace-check-item">
                            <input
                              type="checkbox"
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
          </>
        )}

        {activeTab === "artifacts" && (
          artifacts.totalCount === 0 ? (
            <div className="agents-workspace-dock-card agents-inspector-empty-card">
              <p className="agents-workspace-hint">{t("agentsWorkspace.inspectorArtifactsEmpty")}</p>
            </div>
          ) : (
            <>
              {artifacts.tables.length > 0 && (
                <section className="agents-workspace-dock-group">
                  <header className="agents-workspace-dock-header">
                    <h3>{t("agentsWorkspace.inspectorTablesTitle")}</h3>
                    <span className="agents-workspace-count">{artifacts.tables.length}</span>
                  </header>
                  <div className="agents-workspace-dock-card agents-inspector-list-card">
                    {artifacts.tables.map((table) => (
                      <div key={table.key} className="agents-inspector-table-item">
                        <button
                          type="button"
                          className="agents-inspector-file-row"
                          disabled={!onLocateTable}
                          title={t("agentsWorkspace.inspectorLocateInModel", { table: table.key })}
                          onClick={() => onLocateTable?.({ schema: table.schema, name: table.name })}
                        >
                          <ActionIcon name="table" />
                          <span className="agents-inspector-file-meta">
                            <strong>{table.name}</strong>
                            <small>{table.schema}</small>
                          </span>
                        </button>
                        {onOpenTableInDatabase && (
                          <button
                            type="button"
                            className="agents-inspector-mini-btn"
                            title={t("agentsWorkspace.inspectorOpenInDatabase", { table: table.key })}
                            aria-label={t("agentsWorkspace.inspectorOpenInDatabase", { table: table.key })}
                            onClick={() => onOpenTableInDatabase({ schema: table.schema, name: table.name })}
                          >
                            <ActionIcon name="database" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {artifacts.files.length > 0 && (
                <section className="agents-workspace-dock-group">
                  <header className="agents-workspace-dock-header">
                    <h3>{t("agentsWorkspace.inspectorFilesTitle")}</h3>
                    <span className="agents-workspace-count">{artifacts.files.length}</span>
                  </header>
                  <div className="agents-workspace-dock-card agents-inspector-list-card">
                    {artifacts.files.map((file) => {
                      const parts = splitPathParts(file.relativePath);
                      return (
                        <button
                          key={file.key}
                          type="button"
                          className="agents-inspector-file-row"
                          disabled={!onOpenFilePath}
                          title={file.relativePath}
                          onClick={() => onOpenFilePath?.({
                            relativePath: file.relativePath,
                            line: file.line,
                            column: file.column,
                          })}
                        >
                          <ActionIcon name="codeDocument" />
                          <span className="agents-inspector-file-meta">
                            <strong>{file.basename}</strong>
                            {parts.dir && <small>{parts.dir}</small>}
                          </span>
                          {file.line !== undefined && (
                            <span className="agents-inspector-line-pill">:{file.line}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {artifacts.sqlBlocks.length > 0 && (
                <section className="agents-workspace-dock-group">
                  <header className="agents-workspace-dock-header">
                    <h3>{t("agentsWorkspace.inspectorSqlTitle")}</h3>
                    <span className="agents-workspace-count">{artifacts.sqlBlocks.length}</span>
                  </header>
                  <div className="agents-inspector-snippet-list">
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
                  </div>
                </section>
              )}

              {artifacts.commands.length > 0 && (
                <section className="agents-workspace-dock-group">
                  <header className="agents-workspace-dock-header">
                    <h3>{t("agentsWorkspace.inspectorCommandsTitle")}</h3>
                    <span className="agents-workspace-count">{artifacts.commands.length}</span>
                  </header>
                  <div className="agents-inspector-snippet-list">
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
                  </div>
                </section>
              )}

              {artifacts.tasks.length > 0 && (
                <section className="agents-workspace-dock-group">
                  <header className="agents-workspace-dock-header">
                    <h3>{t("agentsWorkspace.inspectorTasksTitle")}</h3>
                    <span className="agents-workspace-count">
                      {completedTasks}/{artifacts.tasks.length}
                    </span>
                  </header>
                  <div className="agents-workspace-dock-card agents-inspector-task-list">
                    {artifacts.tasks.map((task) => (
                      <div key={task.id} className="agents-inspector-task-row" data-checked={task.checked ? "true" : "false"}>
                        <span className="agents-inspector-task-box" aria-hidden="true">
                          {task.checked && <ActionIcon name="check" />}
                        </span>
                        <span>{task.text}</span>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )
        )}

        {activeTab === "changes" && (
          <section className="agents-workspace-dock-group">
            <header className="agents-workspace-dock-header">
              <h3>{t("agentsWorkspace.inspectorChangesTitle")}</h3>
              {onRefreshChanges && (
                <button
                  type="button"
                  className="agents-workspace-link-btn"
                  onClick={onRefreshChanges}
                >
                  {t("agentsWorkspace.inspectorRefreshChanges")}
                </button>
              )}
            </header>

            {changedFiles.length === 0 ? (
              <div className="agents-workspace-dock-card agents-inspector-empty-card">
                <p className="agents-workspace-hint">{t("agentsWorkspace.inspectorChangesEmpty")}</p>
                {onOpenCodeMode && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="small"
                    onClick={onOpenCodeMode}
                  >
                    <ActionIcon name="code" />
                    <span>{t("agentsWorkspace.inspectorOpenCode")}</span>
                  </Button>
                )}
              </div>
            ) : (
              <>
                <div className="agents-workspace-dock-card agents-inspector-list-card">
                  {changedFiles.map((file) => {
                    const parts = splitPathParts(file.path);
                    return (
                      <button
                        key={file.path}
                        type="button"
                        className="agents-inspector-file-row"
                        disabled={!onOpenFilePath}
                        title={file.path}
                        onClick={() => onOpenFilePath?.({ relativePath: file.path })}
                      >
                        <span className="agents-inspector-change-badge" data-kind={file.kind}>
                          {CHANGE_KIND_BADGE[file.kind]}
                        </span>
                        <span className="agents-inspector-file-meta">
                          <strong>{parts.name}</strong>
                          {parts.dir && <small>{parts.dir}</small>}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="agents-inspector-change-actions">
                  {onOpenCodeMode && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="small"
                      onClick={onOpenCodeMode}
                    >
                      <ActionIcon name="diff" />
                      <span>{t("agentsWorkspace.inspectorReviewInCode")}</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="primary"
                    size="small"
                    onClick={onReviewChangesWithAgent}
                  >
                    <ActionIcon name="ai" />
                    <span>{t("agentsWorkspace.inspectorReviewWithAgent")}</span>
                  </Button>
                </div>
              </>
            )}
          </section>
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
