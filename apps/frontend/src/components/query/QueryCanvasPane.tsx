import { useEffect, useState, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import type { DatabaseSnapshot, EffectiveSettings, NodalStudioPlatform, ObjectKey, SemanticBundle, TableDefinition } from "../../platform";
import { ontologyRequiresReview } from "../../platform/ontology-types";
import { formatDiscoveryEvidence, objectId, objectLabel } from "../../graph/business-discovery";
import { ActionIcon } from "../ActionIcon";
import { QueryDraftAnswer } from "./QueryDraftAnswer";
import { QueryResultArtifact } from "./QueryResultArtifact";
import { QueryResultGrid } from "./QueryResultGrid";
import { presentResult } from "./result-presentation";
import { resultCellText } from "./result-profile";
import { queryResultStore } from "./query-result-store";
import type { AgentTurn } from "./query-agent-store";
import { validateDraftContext } from "./query-context";

interface QueryCanvasPaneProps {
  platform: NodalStudioPlatform;
  snapshot: DatabaseSnapshot;
  settings: EffectiveSettings;
  semantics: SemanticBundle;
  domainId: string;
  latest: boolean;
  configured: boolean;
  canDraftSql: boolean;
  semanticBinding: string;
  turn?: AgentTurn;
  onLocateTable?: (table: TableDefinition) => void;
  onLocateColumn?: (table: TableDefinition, columnName: string) => void;
  onCreateRelationship?: (source: TableDefinition, target?: TableDefinition) => void;
  onInspectTable: (key: ObjectKey) => void;
  onCheckRelationships: (tables: ObjectKey[]) => void;
  onDraftWithTables: (tables: ObjectKey[], question?: string) => void;
  onChooseClarificationTable: (turnId: string, key: ObjectKey) => void;
  onUpdateGoalBrief: (turnId: string, nextBrief: string) => void;
  onConfirmSend: (turnId: string, rememberSession?: boolean) => void;
  aliasesReady?: boolean;
  aliasesFailed?: boolean;
  onRetryAliases?: () => void;
  onCancelRemote: (turnId: string) => void;
  onRetryPrepare: (turnId: string) => void;
  onUseSql: (sql: string, turnId: string) => void;
  onRunSql?: (sql: string, turnId: string) => void;
  runningTurnId?: string;
  onStopRun?: () => void;
  onAdjustContext?: () => void;
  onOpenSettings: () => void;
  onOpenOntology?: (definitionId: string) => void;
  onReviewOntology?: (definitionId: string) => void;
}

const taskLabelKey = (kind: AgentTurn["taskKind"]) => {
  switch (kind) {
    case "find_tables": return "agent.taskFindTables" as const;
    case "inspect_schema": return "agent.taskInspectSchema" as const;
    case "find_relationships": return "agent.taskFindRelationships" as const;
    case "find_tables_and_relationships": return "agent.taskFindAndRelate" as const;
    case "ontology_recipe": return "agent.taskOntologyRecipe" as const;
    case "draft_sql": return "agent.taskDraftSql" as const;
  }
};

export function QueryCanvasPane(props: QueryCanvasPaneProps) {
  return <CanvasBody key={props.turn?.turnId ?? "empty"} {...props} />;
}

function CanvasBody({
  platform, snapshot, settings, semantics, domainId, latest, configured, canDraftSql, semanticBinding, turn,
  onLocateTable, onLocateColumn, onCreateRelationship, onInspectTable, onCheckRelationships,
  onDraftWithTables, onChooseClarificationTable, onUpdateGoalBrief, onConfirmSend, onCancelRemote,
  aliasesReady = true, aliasesFailed, onRetryAliases,
  onRetryPrepare, onUseSql, onRunSql, runningTurnId, onStopRun, onAdjustContext, onOpenSettings, onOpenOntology, onReviewOntology,
}: QueryCanvasPaneProps) {
  const { t: bt, formatDate } = useI18n();
  useSyncExternalStore(queryResultStore.subscribe, queryResultStore.getVersion);

  const [visibleLimit, setVisibleLimit] = useState(5);
  const [selectedTableIds, setSelectedTableIds] = useState<string[]>([]);
  const [briefEdit, setBriefEdit] = useState<{ requestId?: string; text: string }>();
  const [rememberSession, setRememberSession] = useState(true);
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const [fullTable, setFullTable] = useState<{ resultId: string; focusRowIndex?: number }>();

  // Pin currently viewed canvas result(s) so LRU/FIFO eviction never drops the active artifact.
  useEffect(() => {
    const owner = `ai-canvas-active:${snapshot.sourceId}`;
    const ids = turn?.resultRefs.filter((ref) => ref.sourceId === snapshot.sourceId).map((ref) => ref.resultId) ?? [];
    queryResultStore.pinResults(owner, ids, snapshot.sourceId);
    return () => { queryResultStore.unpinOwner(owner); };
  }, [snapshot.sourceId, turn?.resultRefs]);

  if (!turn) {
    return (
      <section className="query-canvas-pane" aria-label={bt("agent.canvasRegion")}>
        <div className="query-canvas-empty">
          <ActionIcon name="ai" />
          <p>{bt("agent.canvasEmpty")}</p>
        </div>
      </section>
    );
  }

  const allTables = snapshot.schemas.flatMap((s) => s.tables);
  const resolveTable = (key?: ObjectKey) => key ? allTables.find((t) => objectId(t.key) === objectId(key)) : undefined;
  const isStaleSnapshot = turn.snapshotId !== snapshot.id || turn.snapshotFingerprint !== snapshot.fingerprint;
  const selectedTables = selectedTableIds
    .map((id) => allTables.find((t) => objectId(t.key) === id))
    .filter((t): t is TableDefinition => Boolean(t));

  const toggleTable = (key: ObjectKey) => {
    const id = objectId(key);
    setSelectedTableIds((current) => {
      if (current.includes(id)) return current.filter((item) => item !== id);
      if (current.length >= 3) return current;
      return [...current, id];
    });
  };

  const inspectedTable = resolveTable(turn.inspectedTable);
  const relPayload = turn.relationshipPayload;
  const relSource = resolveTable(relPayload?.sourceTable);
  const relTarget = resolveTable(relPayload?.targetTable);

  const safeResultIndex = turn.resultRefs.length ? Math.min(activeResultIndex, turn.resultRefs.length - 1) : 0;
  const activeResultRef = turn.resultRefs[safeResultIndex];
  const activeStoredResult = activeResultRef ? queryResultStore.get(snapshot.sourceId, activeResultRef) : undefined;
  const draftDisabled = !canDraftSql || !configured || !latest || isStaleSnapshot || turn.semanticBinding !== semanticBinding
    || !turn.draftContext || Boolean(validateDraftContext(snapshot, semantics, settings, turn.draftContext, domainId, bt));

  const requestText = turn.remote.requestText ?? turn.draftGoalBrief ?? turn.userText;
  const editableBrief = briefEdit && briefEdit.requestId === turn.remote.requestId ? briefEdit.text : requestText;
  const briefDirty = editableBrief.trim() !== requestText.trim();

  return (
    <section className="query-canvas-pane" aria-label={bt("agent.canvasRegion")}>
      <header className="query-canvas-header">
        <span className="query-canvas-badge">{bt(taskLabelKey(turn.taskKind))}</span>
        <span className="query-canvas-question">{turn.userText}</span>
      </header>

      {isStaleSnapshot ? (
        <p className="query-canvas-notice" role="status">{bt("agent.staleTurnNotice")}</p>
      ) : null}

      {turn.tableCandidates ? (
        <section className="query-canvas-card" aria-label={bt("agent.taskFindTables")}>
          <header className="query-canvas-card-header">
            <h3>{turn.tableCandidates.length ? bt("agent.foundTablesSummary", { count: turn.tableCandidates.length }) : bt("agent.noMatchingTables")}</h3>
            {selectedTables.length > 0 ? (
              <div className="query-canvas-selection-bar">
                {selectedTables.length === 2 ? (
                  <button type="button" onClick={() => onCheckRelationships(selectedTables.map((t) => t.key))}>
                    {bt("agent.checkRelationships")}
                  </button>
                ) : null}
                {canDraftSql ? (
                  <button type="button" className="query-canvas-primary" onClick={() => onDraftWithTables(selectedTables.map((t) => t.key), turn.ambiguousFallback ? turn.userText : undefined)}>
                    {bt("agent.draftSqlWithSelected", { count: selectedTables.length })}
                  </button>
                ) : null}
              </div>
            ) : null}
          </header>
          {turn.ambiguousFallback && turn.tableCandidates.length > 0 ? (
            <p className="query-canvas-hint">{bt("agent.ambiguousIntentHint")}</p>
          ) : null}
          <div className="query-canvas-table-list">
            {turn.tableCandidates.slice(0, visibleLimit).map((candidate) => {
              const liveTable = resolveTable(candidate.table.key);
              const id = objectId(candidate.table.key);
              const checked = selectedTableIds.includes(id);
              return (
                <article className="query-canvas-table-card" key={id}>
                  <div className="query-canvas-table-head">
                    <label className="query-canvas-table-select">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!liveTable || (!checked && selectedTableIds.length >= 3)}
                        aria-label={bt("agent.selectTableForDraft", { table: objectLabel(candidate.table.key) })}
                        onChange={() => toggleTable(candidate.table.key)}
                      />
                      <strong>{objectLabel(candidate.table.key)}</strong>
                    </label>
                    <span className="query-canvas-meta">{bt("agent.columnsCount", { count: candidate.table.columns.length })}</span>
                  </div>
                  {candidate.table.comment ? <p className="query-canvas-comment">{candidate.table.comment}</p> : null}
                  <ul className="query-canvas-evidences">
                    {candidate.evidences.slice(0, 3).map((ev, idx) => (
                      <li key={idx}>{formatDiscoveryEvidence(ev, bt)}</li>
                    ))}
                  </ul>
                  <div className="query-canvas-actions">
                    {onLocateTable && liveTable ? (
                      <button type="button" onClick={() => onLocateTable(liveTable)}>{bt("business.locateTable")}</button>
                    ) : null}
                    {liveTable ? (
                      <button type="button" onClick={() => onInspectTable(liveTable.key)}>{bt("agent.inspectColumns")}</button>
                    ) : null}
                    {canDraftSql && liveTable ? (
                      <button type="button" onClick={() => onDraftWithTables([liveTable.key], turn.ambiguousFallback ? turn.userText : undefined)}>{bt("agent.draftSqlForTable")}</button>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
          {turn.tableCandidates.length > visibleLimit ? (
            <button type="button" className="query-canvas-more" onClick={() => setVisibleLimit((n) => n + 10)}>
              {bt("agent.showMoreTables", { remaining: turn.tableCandidates.length - visibleLimit })}
            </button>
          ) : null}
        </section>
      ) : null}

      {inspectedTable ? (
        <section className="query-canvas-card" aria-label={bt("agent.taskInspectSchema")}>
          <header className="query-canvas-card-header">
            <div>
              <h3>{objectLabel(inspectedTable.key)}</h3>
              <span className="query-canvas-meta">{bt("agent.columnsCount", { count: inspectedTable.columns.length })}</span>
            </div>
            <div className="query-canvas-actions">
              {onLocateTable ? <button type="button" onClick={() => onLocateTable(inspectedTable)}>{bt("business.locateTable")}</button> : null}
              {canDraftSql ? <button type="button" onClick={() => onDraftWithTables([inspectedTable.key])}>{bt("agent.draftSqlForTable")}</button> : null}
            </div>
          </header>
          {inspectedTable.comment ? <p className="query-canvas-comment">{inspectedTable.comment}</p> : null}
          <div className="query-schema-scroll">
            <table className="query-schema-table">
              <thead>
                <tr>
                  <th className="query-schema-col-name">{bt("agent.columnName")}</th>
                  <th className="query-schema-col-type">{bt("agent.columnType")}</th>
                  <th className="query-schema-col-null">{bt("agent.nullable")}</th>
                  <th className="query-schema-col-comment">{bt("agent.columnComment")}</th>
                  {onLocateColumn ? <th className="query-schema-col-action" /> : null}
                </tr>
              </thead>
              <tbody>
                {inspectedTable.columns.map((column) => {
                  const isPk = inspectedTable.primaryKey?.columns.includes(column.name) ?? false;
                  const isFk = inspectedTable.foreignKeys.some((fk) => fk.columns.includes(column.name));
                  return (
                    <tr key={column.name}>
                      <td className="query-schema-col-name">
                        <span className="query-schema-col-name-wrap">
                          <code>{column.name}</code>
                          {isPk ? <span className="query-schema-badge" data-kind="pk">{bt("agent.primaryKey")}</span> : null}
                          {isFk ? <span className="query-schema-badge" data-kind="fk">{bt("agent.foreignKey")}</span> : null}
                        </span>
                      </td>
                      <td className="query-schema-col-type"><code>{column.formattedType}</code></td>
                      <td className="query-schema-col-null">{column.nullable ? bt("agent.nullable") : bt("agent.notNull")}</td>
                      <td className="query-schema-col-comment">
                        {column.comment ? column.comment : <span className="query-schema-comment-empty">—</span>}
                      </td>
                      {onLocateColumn ? (
                        <td className="query-schema-col-action">
                          <button type="button" onClick={() => onLocateColumn(inspectedTable, column.name)}>
                            {bt("agent.locateColumn")}
                          </button>
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : turn.taskKind === "inspect_schema" ? (
        <section className="query-canvas-card" aria-label={bt("agent.taskInspectSchema")}>
          <p className="query-canvas-notice">{bt("agent.noMatchingTables")}</p>
        </section>
      ) : null}

      {relPayload ? (
        <section className="query-canvas-card" aria-label={bt("agent.taskFindRelationships")}>
          {relPayload.paths.length > 0 ? (
            <>
              <h3>{bt("agent.confirmedPathsTitle", { hops: relPayload.maxDepth })}</h3>
              {relPayload.hasParallelEdges ? (
                <p className="query-canvas-notice" role="status">{bt("agent.parallelRelationshipsWarning")}</p>
              ) : null}
              <ol className="query-canvas-path-list">
                {relPayload.paths.map((path, index) => (
                  <li key={index} className="query-canvas-path-item">
                    <div className="query-canvas-path-route">{path.tables.map(objectLabel).join(" ↔ ")}</div>
                    <ul>
                      {path.relationships.map((edge) => (
                        <li key={edge.id}>
                          <strong>{edge.kind === "physical" ? bt("business.physicalFK") : bt("business.confirmedLogicalRelationshipModelOnly")}</strong>
                          <span>
                            {edge.sourceColumns.map((col, i) => `${objectLabel(edge.source)}.${col} → ${objectLabel(edge.target)}.${edge.targetColumns[i]}`).join(", ")}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ol>
              {relPayload.truncated ? (
                <p className="query-canvas-hint">{bt("agent.pathsTruncatedNote", { shown: relPayload.paths.length })}</p>
              ) : null}
            </>
          ) : relPayload.sourceTable && relPayload.targetTable ? (
            <>
              <p className="query-canvas-notice">
                {bt("agent.noConfirmedPath", {
                  source: objectLabel(relPayload.sourceTable),
                  target: objectLabel(relPayload.targetTable),
                  hops: relPayload.maxDepth,
                })}
              </p>
              {relPayload.clues.length > 0 ? (
                <div className="query-canvas-clues">
                  <h4>{bt("agent.unconfirmedCluesTitle")}</h4>
                  <ul>
                    {relPayload.clues.map((clue, idx) => (
                      <li key={idx}>
                        <code>{objectLabel(clue.sourceTable)}.{clue.sourceColumn}</code> ↔ <code>{objectLabel(clue.targetTable)}.{clue.targetColumn}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {onCreateRelationship && relSource ? (
                <div className="query-canvas-actions">
                  <button type="button" className="query-canvas-primary" onClick={() => onCreateRelationship(relSource, relTarget)}>
                    {bt("agent.createLogicalRelationship")}
                  </button>
                </div>
              ) : null}
            </>
          ) : relPayload.selfRelationships.length === 0 ? (
            <p className="query-canvas-notice">{bt("agent.noMatchingTables")}</p>
          ) : null}
          {relPayload.selfRelationships.length > 0 ? (
            <div className="query-canvas-self-rel">
              <h4>{bt("agent.selfRelationshipsTitle")}</h4>
              <ul>
                {relPayload.selfRelationships.map((edge) => (
                  <li key={edge.id}>
                    {edge.sourceColumns.map((col, i) => `${objectLabel(edge.source)}.${col} → ${objectLabel(edge.target)}.${edge.targetColumns[i]}`).join(", ")}
                  </li>
                ))}
              </ul>
              <p className="query-canvas-hint">{bt("agent.selfJoinUnsupportedNote")}</p>
            </div>
          ) : null}
        </section>
      ) : null}

      {turn.ontologyMatches && turn.ontologyMatches.length > 0 ? (
        <section className="query-canvas-card" aria-label={bt("agent.taskOntologyRecipe")}>
          <p>{bt("agent.ontologyMatchedSummary")}</p>
          <ul className="query-canvas-ontology-list">
            {turn.ontologyMatches.map((entry) => {
              const needsReview = ontologyRequiresReview(entry);
              return (
                <li key={entry.id}>
                  <div>
                    <strong>{entry.definition.name}</strong>
                    <span className="query-canvas-meta">
                      {bt(needsReview ? "ontology.needsReview" : "ontology.confirmed")} · {bt("ontology.revision", { value0: entry.revision })} · {entry.definition.timeZone}
                    </span>
                  </div>
                  <div className="query-canvas-actions">
                    {needsReview && onReviewOntology ? (
                      <button type="button" onClick={() => onReviewOntology(entry.id)}>{bt("agent.reviewOntologyDefinition")}</button>
                    ) : onOpenOntology ? (
                      <button type="button" className="query-canvas-primary" onClick={() => onOpenOntology(entry.id)}>{bt("agent.openOntologyPreview")}</button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {turn.taskKind === "draft_sql" && (
        turn.boundTables.length > 0
        || Boolean(turn.blockedReason)
        || Boolean(turn.clarificationMessage)
        || Boolean(turn.clarificationChoices?.length)
        || turn.remote.phase !== "idle"
        || Boolean(turn.sqlDraft)
      ) ? (
        <section className="query-canvas-card" aria-label={bt("agent.taskDraftSql")}>
          {turn.boundTables.length > 0 ? (
            <div className="query-context-chips">
              {turn.boundTables.map((key) => (
                <span key={objectId(key)}><ActionIcon name="database" />{objectLabel(key)}</span>
              ))}
            </div>
          ) : null}

          {turn.localContextUsed && turn.localContextTables?.length ? (
            <details className="query-canvas-local-context">
              <summary>{bt("agent.localContextReferenced")}</summary>
              <ul>
                {turn.localContextTables.map((table) => (
                  <li key={table}><code>{table}</code></li>
                ))}
              </ul>
            </details>
          ) : null}

          {turn.blockedReason ? (
            <div className="query-canvas-blocked">
              <p role="alert">{turn.blockedReason}</p>
              {turn.blockedCode === "outOfScope" && turn.boundTables.length > 1 ? (
                <div className="query-canvas-escape">
                  <p className="query-canvas-hint">{bt("agent.scopeBlockedCurrentTable")}</p>
                  <div className="query-canvas-actions">
                    {turn.boundTables.map((key) => (
                      <button type="button" key={objectId(key)} onClick={() => onDraftWithTables([key], turn.userText)}>
                        {bt("agent.draftSingleTable", { table: objectLabel(key) })}
                      </button>
                    ))}
                    <button type="button" className="query-canvas-primary" onClick={onOpenSettings}>
                      {bt("agent.adjustAiScope")}
                    </button>
                  </div>
                </div>
              ) : null}
              {turn.blockedCode === "aiNotConfigured" || turn.blockedCode === "domainRequired" ? (
                <button type="button" onClick={onOpenSettings}>{bt("business.openAISettings")}</button>
              ) : null}
            </div>
          ) : null}

          {!turn.draftContext && (turn.clarificationMessage || (turn.clarificationChoices && turn.clarificationChoices.length > 0)) ? (
            <section className="query-context-response" aria-label={bt("business.clarifyQueryContext")}>
              <h3>{bt("business.aLittleMoreContext")}</h3>
              {turn.clarificationMessage ? <p className="query-canvas-hint">{turn.clarificationMessage}</p> : null}
              {turn.clarificationChoices && turn.clarificationChoices.length > 0 ? (
                <div className="query-context-choices">
                  {turn.clarificationChoices.map((choice) => (
                    <button type="button" key={objectId(choice.key)} onClick={() => onChooseClarificationTable(turn.turnId, choice.key)}>
                      <strong>{objectLabel(choice.key)}</strong>
                      <span>{choice.reason}</span>
                    </button>
                  ))}
                </div>
              ) : onAdjustContext ? (
                <div className="query-canvas-actions">
                  <button type="button" className="query-canvas-primary" onClick={onAdjustContext}>{bt("business.adjustContext")}</button>
                </div>
              ) : null}
            </section>
          ) : null}

          {turn.remote.phase === "preparing" ? (
            <div className="query-canvas-remote-status">
              <p role="status">{bt("businessSupport.preparingPermittedContext")}</p>
              <button type="button" onClick={() => onCancelRemote(turn.turnId)}>{bt("businessSupport.cancelAIStep")}</button>
            </div>
          ) : null}

          {turn.remote.phase === "sending" ? (
            <div className="query-canvas-remote-status">
              <p role="status">{bt("businessSupport.waitingForTheModel")}</p>
              <button type="button" onClick={() => onCancelRemote(turn.turnId)}>{bt("businessSupport.cancelAIStep")}</button>
            </div>
          ) : null}

          {turn.remote.phase === "preview_ready" && turn.remote.preview ? (
            <section className="ai-preview" aria-label={bt("businessSupport.discoveryRequestScope")}>
              <div className="query-send-summary">
                <div>
                  <strong>{bt("businessSupport.readyToGenerate")}</strong>
                  <p>{turn.remote.preview.model ?? turn.remote.preview.provider} · {turn.remote.preview.context.tables.length} {bt("business.tablesDetail")} {bt("businessSupport.schemaOnly")}</p>
                </div>
                <div className="query-canvas-actions">
                  <button type="button" onClick={() => onCancelRemote(turn.turnId)}>{bt("businessSupport.cancelAIStep")}</button>
                  <button type="button" className="query-canvas-primary" disabled={!configured || !latest || briefDirty || !aliasesReady} onClick={() => onConfirmSend(turn.turnId, rememberSession)}>
                    {bt("agent.confirmSendRequest")}
                  </button>
                </div>
              </div>
              {!aliasesReady && <p className="query-canvas-hint" role="status">
                {bt(aliasesFailed ? "searchAlias.unavailable" : "searchAlias.checking")}
                {aliasesFailed && onRetryAliases && <button type="button" onClick={onRetryAliases}>{bt("business.retry")}</button>}
              </p>}
              <label className="query-autosend-toggle">
                <input
                  type="checkbox"
                  checked={rememberSession}
                  onChange={(e) => setRememberSession(e.target.checked)}
                />
                <span>{bt("agent.autoSendSession")}</span>
              </label>
              <p className="query-canvas-hint" role="status">{bt(turn.personalAliasUsed ? "searchAlias.notSent" : "agent.previewPendingNotice")}</p>
              <label className="query-goal-brief-editor">
                <span>{bt("agent.goalBriefLabel")}</span>
                <textarea
                  rows={3}
                  maxLength={2000}
                  value={editableBrief}
                  onChange={(e) => setBriefEdit({ requestId: turn.remote.requestId, text: e.target.value })}
                />
              </label>
              {briefDirty ? (
                <button type="button" disabled={!editableBrief.trim()} onClick={() => onUpdateGoalBrief(turn.turnId, editableBrief.trim())}>
                  {bt("agent.repreparePreview")}
                </button>
              ) : null}
              <details>
                <summary>{bt("businessSupport.reviewWhatWillBeSent")}</summary>
                <p>{turn.remote.preview.endpoint ?? bt("businessSupport.noNetworkRequest")}</p>
                <p>{bt("businessSupport.expires")} {formatDate(turn.remote.preview.expiresAt, "local", { timeStyle: "medium" })}</p>
                <ul>{turn.remote.preview.context.coverage.map((text, i) => <li key={i}>{text}</li>)}</ul>
                <pre>{JSON.stringify(turn.remote.preview.requestBody, null, 2)}</pre>
              </details>
            </section>
          ) : null}

          {["expired", "cancelled", "failed"].includes(turn.remote.phase) && !turn.sqlDraft ? (
            <div className="query-canvas-remote-status">
              <p role={turn.remote.phase === "failed" ? "alert" : "status"}>
                {turn.remote.errorMessage ?? (turn.remote.phase === "expired"
                  ? bt("agent.previewExpiredReopen")
                  : bt("businessSupport.cancelledARequestAlreadySentCannotBeRecalled"))}
              </p>
              {turn.draftContext && configured && latest && canDraftSql ? (
                <button type="button" onClick={() => onRetryPrepare(turn.turnId)}>{bt("businessSupport.reviewAIRequest")}</button>
              ) : null}
            </div>
          ) : null}

          {turn.sqlDraft ? (
            <div className="query-canvas-draft-wrap">
              {turn.sqlDraft.sql && turn.resultRefs.length === 0 ? (
                <span className="query-canvas-pending-run">{bt("agent.draftPendingRun")}</span>
              ) : null}
              <QueryDraftAnswer
                draft={turn.sqlDraft}
                hasResult={turn.resultRefs.length > 0}
                disabled={draftDisabled}
                onUseSql={(sql) => onUseSql(sql, turn.turnId)}
                onRunSql={onRunSql ? (sql) => onRunSql(sql, turn.turnId) : undefined}
                running={runningTurnId === turn.turnId}
                onStopRun={onStopRun}
                runError={turn.runError}
              />
            </div>
          ) : null}
        </section>
      ) : null}

      {turn.resultRefs.length > 0 ? (
        <section className="query-canvas-card" aria-label={bt("business.executedQueryResult")}>
          {turn.resultRefs.length > 1 ? (
            <div className="query-canvas-result-tabs" role="tablist" aria-label={bt("business.queryOutput")}>
              {turn.resultRefs.map((ref, idx) => (
                <button
                  key={ref.resultId}
                  type="button"
                  role="tab"
                  aria-selected={safeResultIndex === idx}
                  onClick={() => { setActiveResultIndex(idx); setFullTable(undefined); }}
                >
                  {bt("agent.batchResultTab", { number: ref.statementIndex + 1 })}
                </button>
              ))}
            </div>
          ) : null}

          {activeResultRef && activeResultRef.sourceId !== snapshot.sourceId ? (
            <p className="query-canvas-notice">{bt("agent.resultUnavailableOtherSource")}</p>
          ) : activeStoredResult?.evicted ? (
            <p className="query-canvas-notice">
              {bt("agent.resultReleasedSummary", {
                rows: activeStoredResult.summary.rowCount,
                columns: activeStoredResult.summary.columnCount,
              })}
            </p>
          ) : activeStoredResult?.result && activeResultRef ? (
            <>
              {activeResultRef.origin === "agentDraftEdited" || activeResultRef.origin === "manual" ? (
                <div className="query-canvas-origin-bar">
                  <span className="query-canvas-badge">
                    {bt(activeResultRef.origin === "agentDraftEdited" ? "agent.editedSqlResultBadge" : "agent.manualSqlResultBadge")}
                  </span>
                  <details>
                    <summary>{bt("agent.viewExecutedSql")}</summary>
                    <pre>{activeResultRef.executedSql}</pre>
                  </details>
                </div>
              ) : null}
              <QueryResultArtifact
                queryId={activeStoredResult.result.queryId}
                columns={activeStoredResult.result.columns.slice(0, 8).map((c) => c.name)}
                rows={activeStoredResult.result.rows.slice(0, 12).map((row) => row.slice(0, 8).map(resultCellText))}
                total={activeStoredResult.result.rowCount}
                columnCount={activeStoredResult.result.columns.length}
                duration={activeStoredResult.result.durationMs}
                truncated={activeStoredResult.result.truncated}
                presentation={presentResult(activeStoredResult.result)}
                onLocateRow={(rowIndex) => setFullTable({ resultId: activeResultRef.resultId, focusRowIndex: rowIndex })}
                onOpenFullTable={(focusRowIndex) => setFullTable({ resultId: activeResultRef.resultId, focusRowIndex })}
              />
              {fullTable && fullTable.resultId === activeResultRef.resultId ? (
                <div className="query-canvas-full-table">
                  <div className="query-canvas-full-table-bar">
                    <strong>{bt("agent.openFullTable")}</strong>
                    <button type="button" onClick={() => setFullTable(undefined)}>{bt("agent.closeFullTable")}</button>
                  </div>
                  <QueryResultGrid
                    result={activeStoredResult.result}
                    platform={platform}
                    dialect={snapshot.database.databaseType}
                    focusRowIndex={fullTable.focusRowIndex}
                  />
                </div>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      {turn.trace.length > 0 ? (
        <details className="query-canvas-trace">
          <summary>{bt("agent.turnTraceTitle", { count: turn.trace.length })}</summary>
          <ul>
            {turn.trace.map((step, idx) => (
              <li key={idx}>
                <code>{step.stage}</code> · {step.reasonCode} ({step.count}, {step.durationMs}ms)
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
