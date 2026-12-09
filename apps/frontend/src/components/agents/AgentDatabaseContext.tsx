import { useId, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { LocalContextSummary } from "../../platform/local-context-summary";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { DatabaseSnapshot, SavedView, TableDefinition } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import { SearchSelect, type SearchChoice } from "../SearchSelect";
import {
  EMPTY_DB_CONTEXT_SELECTION, formatTableId, MAX_DB_CONTEXT_CHARS, type AgentDbContextSelection,
} from "./agent-db-context";

const DB_ENGINE_LABELS: Record<DatabaseSnapshot["database"]["databaseType"], string> = {
  postgreSql: "PostgreSQL",
  mySql: "MySQL",
  sqlite: "SQLite",
};

export interface AgentDatabaseContextProps {
  snapshot?: DatabaseSnapshot;
  databaseChoices?: readonly SearchChoice[];
  selectedDatabaseId?: string;
  onSelectDatabase?: (sourceId: string) => void;
  databaseLoading?: boolean;
  databaseUnavailable?: boolean;
  onRetryDatabase?: () => void;
  onCreateDatabase?: () => void;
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
  compiledDbMarkdown?: string;
  resolvedDbTables?: readonly string[];
  compiledDbTruncated: boolean;
  canIncludeDatabaseContext: boolean;
  databaseContextIncluded: boolean;
  onIncludeDatabaseContextChange: (included: boolean) => void;
  dbContextAllowed?: boolean;
  dbContextBlockedReason?: string | null;
  attachDatabaseStructure: boolean;
  onAttachDatabaseStructureChange: (enabled: boolean) => void;
  allowDynamicDbTools?: boolean;
  allowFullSchemaDbMcp?: boolean;
  dbMcpAllowed?: boolean;
  dynamicBlockedReason?: string;
  onAllowDynamicDbToolsChange?: (enabled: boolean) => void;
  onAllowFullSchemaDbMcpChange?: (enabled: boolean) => void;
  onOpenDatabaseMode?: () => void;
  readOnly?: boolean;
  databaseUsageLabel: string;
}

export function AgentDatabaseContext({
  snapshot,
  databaseChoices,
  selectedDatabaseId,
  onSelectDatabase,
  databaseLoading,
  databaseUnavailable,
  onRetryDatabase,
  onCreateDatabase,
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
  compiledDbMarkdown,
  resolvedDbTables = [],
  compiledDbTruncated,
  canIncludeDatabaseContext,
  databaseContextIncluded,
  onIncludeDatabaseContextChange,
  dbContextAllowed = true,
  dbContextBlockedReason = null,
  attachDatabaseStructure,
  onAttachDatabaseStructureChange,
  allowDynamicDbTools = false,
  allowFullSchemaDbMcp = false,
  dbMcpAllowed = true,
  dynamicBlockedReason,
  onAllowDynamicDbToolsChange,
  onAllowFullSchemaDbMcpChange,
  onOpenDatabaseMode,
  readOnly = false,
  databaseUsageLabel,
}: AgentDatabaseContextProps) {
  const { t } = useI18n();
  const tabBaseId = useId();
  const [previewOpen, setPreviewOpen] = useState(false);
  const query = tableFilter.trim().toLowerCase();
  const visibleViews = savedViews.filter((view) => view.name.toLowerCase().includes(query));
  const visibleDefinitions = ontologyDefinitions.filter((entry) => entry.definition.name.toLowerCase().includes(query));
  const readingStructure = allowDynamicDbTools && dbMcpAllowed;
  const needsSelectedObjects = readingStructure && !allowFullSchemaDbMcp;
  const showObjects = !readOnly && (attachDatabaseStructure || needsSelectedObjects);
  const selectedViewIds = new Set(dbSelection.selectedViewIds);
  const selectedTableIds = new Set(dbSelection.selectedTableIds);
  const selectedOntologyIds = new Set(dbSelection.selectedOntologyIds);
  const objectCount = selectedViewIds.size + selectedTableIds.size + selectedOntologyIds.size;
  const hasDbSelection = objectCount > 0 || dbSelection.includeLocalContext === true;
  const hasSourcePicker = !readOnly && databaseChoices && onSelectDatabase;

  return (
    <section className="agents-workspace-dock-group agents-context-section" data-context-section="database" aria-labelledby={`${tabBaseId}-database-section`}>
      <header className="agents-workspace-dock-header">
        <h3 id={`${tabBaseId}-database-section`} tabIndex={-1}>{t("agentsWorkspace.dbContextTitle")}</h3>
      </header>

      {hasSourcePicker && (
        <div className="agents-context-source" data-context-primary>
          <SearchSelect label={t("agentsWorkspace.contextDatabaseSource")} hideLabel showSelectedDetail
            variant="database" value={selectedDatabaseId ?? ""} options={databaseChoices}
            missingLabel={t("agentsWorkspace.contextDatabaseUnavailable")}
            placeholder={t("agentsWorkspace.contextSelectDatabase")}
            onOpen={() => setPreviewOpen(false)}
            trailingAction={onCreateDatabase ? { label: t("agentsWorkspace.contextNewDatabase"), run: onCreateDatabase } : undefined}
            onChange={(sourceId) => { setPreviewOpen(false); onSelectDatabase(sourceId); }} />
        </div>
      )}
      {!snapshot ? (
        <div className="agents-context-state">
          <p role="status">
            {databaseLoading && <span className="search-select-progress" aria-hidden="true" />}
            {t(databaseLoading ? "agentsWorkspace.contextDatabaseLoading"
              : databaseUnavailable ? "agentsWorkspace.contextDatabaseUnavailable"
              : databaseChoices ? "agentsWorkspace.contextNoDatabase" : "agentsWorkspace.dbContextEmpty")}
          </p>
          {databaseUnavailable && onRetryDatabase && (
            <Button size="small" onClick={onRetryDatabase}>{t("agentsWorkspace.contextRetry")}</Button>
          )}
          {!readOnly && !databaseChoices && onOpenDatabaseMode && (
            <Button variant="secondary" size="small" onClick={onOpenDatabaseMode}>
              <ActionIcon name="database" />
              {t("agentsWorkspace.inspectorConnectDatabase")}
            </Button>
          )}
        </div>
      ) : (
        <div className="agents-context-form">
          {!hasSourcePicker && (
            <div className="agents-workspace-db-identity">
              <strong title={logicalDbName ?? undefined}>{logicalDbName}</strong>
              <span>{DB_ENGINE_LABELS[snapshot.database.databaseType]}</span>
            </div>
          )}
          {readOnly ? (
            <p className="agents-context-note">{databaseUsageLabel}</p>
          ) : (
            <div className="agents-database-modes" data-paused={!databaseContextIncluded && canIncludeDatabaseContext ? "true" : undefined}>
              <div className="agents-database-mode agents-database-use">
                <label className="agents-database-mode-row">
                  <span>{t("agentsWorkspace.contextIncludeDatabase")}</span>
                  <input className="ds-switch" type="checkbox" role="switch"
                    checked={databaseContextIncluded} disabled={!canIncludeDatabaseContext}
                    aria-describedby={!canIncludeDatabaseContext ? `${tabBaseId}-database-use-hint` : undefined}
                    onChange={(event) => onIncludeDatabaseContextChange(event.currentTarget.checked)} />
                </label>
                {!canIncludeDatabaseContext && (
                  <p id={`${tabBaseId}-database-use-hint`} className="agents-context-note">{t("agentsWorkspace.contextChooseDatabaseObjects")}</p>
                )}
              </div>
              <div className="agents-database-mode">
                <label className="agents-database-mode-row">
                  <span>{t("agentsWorkspace.contextDatabaseAttachStructure")}</span>
                  <input className="ds-switch" type="checkbox" role="switch"
                    checked={attachDatabaseStructure} disabled={!dbContextAllowed}
                    aria-describedby={!dbContextAllowed && dbContextBlockedReason ? `${tabBaseId}-static-policy` : undefined}
                    onChange={(event) => onAttachDatabaseStructureChange(event.currentTarget.checked)} />
                </label>
                {!dbContextAllowed && dbContextBlockedReason && (
                  <p id={`${tabBaseId}-static-policy`} className="agents-context-note">{dbContextBlockedReason}</p>
                )}
              </div>
              {onAllowDynamicDbToolsChange && (
                <div className="agents-database-mode">
                  <label className="agents-database-mode-row">
                    <span>{t("agentsWorkspace.contextDatabaseReadStructure")}</span>
                    <input className="ds-switch" type="checkbox" role="switch"
                      checked={readingStructure} disabled={!dbMcpAllowed}
                      aria-describedby={!dbMcpAllowed && dynamicBlockedReason ? `${tabBaseId}-dynamic-policy` : undefined}
                      onChange={(event) => onAllowDynamicDbToolsChange(event.currentTarget.checked)} />
                  </label>
                  {!dbMcpAllowed && dynamicBlockedReason && (
                    <p id={`${tabBaseId}-dynamic-policy`} className="agents-context-note">{dynamicBlockedReason}</p>
                  )}
                  {readingStructure && onAllowFullSchemaDbMcpChange && (
                    <fieldset className="agents-database-scope">
                      <legend>{t("agentsWorkspace.contextDatabaseReadScope")}</legend>
                      <div className="agents-database-scope-options">
                        <label>
                          <input type="radio" name={`${tabBaseId}-db-scope`} checked={!allowFullSchemaDbMcp}
                            onChange={() => onAllowFullSchemaDbMcpChange(false)} />
                          <span>{t("agentsWorkspace.contextDatabaseSelectedObjects")}</span>
                        </label>
                        <label>
                          <input type="radio" name={`${tabBaseId}-db-scope`} checked={allowFullSchemaDbMcp}
                            onChange={() => onAllowFullSchemaDbMcpChange(true)} />
                          <span>{t("agentsWorkspace.contextDatabaseCurrentDatabase")}</span>
                        </label>
                      </div>
                      {allowFullSchemaDbMcp && (
                        <p className="agents-context-note">{t("agentsWorkspace.contextDatabaseScopeLimit")}</p>
                      )}
                    </fieldset>
                  )}
                </div>
              )}
            </div>
          )}

          {showObjects && (
            <section className="agents-database-objects" aria-labelledby={`${tabBaseId}-pick-objects`}>
              <div className="agents-database-objects-heading">
                <h4 id={`${tabBaseId}-pick-objects`}>{t("agentsWorkspace.contextDatabaseChooseObjects")}</h4>
                {hasDbSelection && (
                  <button type="button" className="agents-workspace-link-btn"
                    onClick={() => onDbSelectionChange({ ...EMPTY_DB_CONTEXT_SELECTION })}>
                    {t("agentsWorkspace.dbContextClear")}
                  </button>
                )}
              </div>
              <p className="agents-context-note" role="status">{t(hasDbSelection ? "agentsWorkspace.contextObjectCount"
                : needsSelectedObjects ? "agentsWorkspace.contextDatabaseNeedScope" : "agentsWorkspace.contextNoObjects", {
                tables: dbSelection.selectedTableIds.length, views: dbSelection.selectedViewIds.length,
                definitions: dbSelection.selectedOntologyIds.length,
              })}</p>
              {(savedViews.length > 0 || allTables.length > 0 || ontologyDefinitions.length > 0) && (
                <input type="search" className="agents-workspace-table-search" value={tableFilter}
                  placeholder={t("agentsWorkspace.contextObjectSearch")} aria-label={t("agentsWorkspace.contextObjectSearch")}
                  onChange={(event) => onTableFilterChange(event.currentTarget.value)} />
              )}
              {query && !visibleViews.length && !filteredTables.length && !visibleDefinitions.length && (
                <p className="agents-context-note" role="status">{t("searchSelect.noMatches")}</p>
              )}
              {visibleViews.length > 0 && (
                <div className="agents-workspace-dock-sub">
                  <h4>{t("agentsWorkspace.dbContextViews")}</h4>
                  <div className="agents-workspace-check-list">
                    {visibleViews.map((view) => (
                      <label key={view.id} className="agents-workspace-check-item">
                        <input
                          type="checkbox"
                          checked={selectedViewIds.has(view.id)}
                          onChange={() => onToggleViewId(view.id)}
                        />
                        <span>{view.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {filteredTables.length > 0 && (
                <div className="agents-workspace-dock-sub">
                  <h4>{t("agentsWorkspace.dbContextTables")}</h4>
                  <div className="agents-workspace-check-list agents-workspace-check-scroll">
                    {filteredTables.map((table) => {
                      const tableId = formatTableId(table.key.schema, table.key.name);
                      return (
                        <label key={tableId} className="agents-workspace-check-item">
                          <input
                            type="checkbox"
                            checked={selectedTableIds.has(tableId)}
                            onChange={() => onToggleTableId(tableId)}
                          />
                          <span title={tableId}>{tableId}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
              {visibleDefinitions.length > 0 && (
                <div className="agents-workspace-dock-sub">
                  <h4>{t("agentsWorkspace.dbContextOntology")}</h4>
                  <div className="agents-workspace-check-list">
                    {visibleDefinitions.map((entry) => (
                      <label key={entry.id} className="agents-workspace-check-item">
                        <input
                          type="checkbox"
                          checked={selectedOntologyIds.has(entry.id)}
                          onChange={() => onToggleOntologyId(entry.id)}
                        />
                        <span>{entry.definition.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
              {attachDatabaseStructure && <>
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

                {localContext?.hasAny && (
                  <div className="agents-workspace-local-context">
                    <label className="agents-workspace-check-item">
                      <input
                        type="checkbox"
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
              </>}
            </section>
          )}

          {compiledDbMarkdown && (
            <div className="agents-context-preview">
              <Button size="small" variant="secondary" aria-expanded={previewOpen}
                aria-controls={`${tabBaseId}-database-preview`}
                onClick={() => setPreviewOpen(!previewOpen)}>
                {t("agentsWorkspace.contextPreview")}
              </Button>
              <div id={`${tabBaseId}-database-preview`} hidden={!previewOpen}>
                <p className="agents-context-note">{t("agentsWorkspace.dbContextBudget", {
                  used: compiledDbCharCount, max: MAX_DB_CONTEXT_CHARS,
                })}</p>
                {compiledDbTruncated && <p className="agents-context-note">{t("agentsWorkspace.dbContextTruncated")}</p>}
                {resolvedDbTables.length > 0 && (
                  <p className="agents-context-note">{t("agentsWorkspace.contextResolvedTables", { tables: resolvedDbTables.join(", ") })}</p>
                )}
                <pre>{compiledDbMarkdown}</pre>
              </div>
            </div>
          )}
          {!readOnly && (
            <details className="agents-context-advanced">
              <summary>{t("agentsWorkspace.contextDatabaseTechnical")}</summary>
              <p className="agents-context-note">{t("agentsWorkspace.contextDatabaseTool")}</p>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
