import { DialogGrip } from "../../design-system/DialogGrip";
import { databaseAdaptation, LocalAdaptationEnabled, useAdaptation } from "../../platform/local-adaptation";
import { useLocalContextSummary } from "../../platform/local-context-summary";
import { matchingPersonalAliases, redactPersonalAliasText, useAliasesStateFor, type PersonalAlias } from "../../platform/search-aliases";
import { localDiscoveryOrder } from "../../graph/personalized-discovery";
import { translateUiLabel } from "../../i18n/business-labels";
import { useI18n, useEventTranslator } from "../../i18n";
import { useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
  DatabaseSnapshot,
  DiscoveryInput,
  EffectiveSettings,
  NodalStudioPlatform,
  ObjectKey,
  QueryExecutionResult,
  SemanticBundle,
  TableDefinition,
} from "../../platform";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import {
  discoverTables,
  findColumnNameClues,
  findKnownPaths,
  findSelfRelationships,
  hasParallelEdgesBetween,
  knownRelationships,
  objectId,
  objectLabel,
} from "../../graph/business-discovery";
import { ActionIcon } from "../ActionIcon";
import { resolveDraftContext, validateDraftContext, type DraftContext } from "./query-context";
import { buildDraftGoalBrief, isSqlDraftRefinement, routeAgentQuestion, type AgentTaskKind } from "./query-agent-router";
import {
  computeSemanticBinding,
  computeSessionBindingKey,
  queryAgentStore,
  watchPreviewExpiry,
  type AgentTurn,
  type RelationshipTurnPayload,
  type TurnDiagnosticStep,
} from "./query-agent-store";
import { queryResultStore } from "./query-result-store";
import { validateCanvasSpec, type CanvasBlock } from "./query-answer-spec";
import { QueryCanvasPane } from "./QueryCanvasPane";
import "./query-draft.css";

export interface QueryDraftSeed {
  id: number;
  sourceId: string;
  snapshotId: string;
  question: string;
  root: ObjectKey | null;
  tables: ObjectKey[];
  domainId: string | null;
  privateAliases?: readonly PersonalAlias[];
}

interface Props {
  platform: NodalStudioPlatform;
  snapshot: DatabaseSnapshot;
  settings: EffectiveSettings;
  semantics: SemanticBundle;
  seed?: QueryDraftSeed;
  initialTable?: TableDefinition;
  canDraftSql?: boolean;
  onUseSql: (sql: string, turnId?: string) => void;
  onRunSql?: (sql: string, turnId: string) => void;
  runningTurnId?: string;
  onStopRun?: () => void;
  onOpenSettings: () => void;
  onLocateTable?: (table: TableDefinition) => void;
  onLocateColumn?: (table: TableDefinition, columnName: string) => void;
  onCreateRelationship?: (source: TableDefinition, target?: TableDefinition) => void;
  ontologyEntries?: readonly ConfirmedDefinition[];
  onOpenOntology?: (definitionId: string) => void;
  onReviewOntology?: (definitionId: string) => void;
  onResolveOntology?: (question: string) => boolean;
  ontologyLoading?: boolean;
  execution?: { sql: string; result: QueryExecutionResult };
}

const taskLabelKey = (kind: AgentTaskKind) => {
  switch (kind) {
    case "find_tables": return "agent.taskFindTables" as const;
    case "inspect_schema": return "agent.taskInspectSchema" as const;
    case "find_relationships": return "agent.taskFindRelationships" as const;
    case "find_tables_and_relationships": return "agent.taskFindAndRelate" as const;
    case "ontology_recipe": return "agent.taskOntologyRecipe" as const;
    case "draft_sql": return "agent.taskDraftSql" as const;
  }
};

function mergePersonalAliases(...groups: (readonly PersonalAlias[] | undefined)[]): PersonalAlias[] {
  const merged: PersonalAlias[] = [];
  for (const group of groups) {
    for (const item of group ?? []) {
      if (!merged.some((existing) => existing.recordKey === item.recordKey && existing.normalizedAlias === item.normalizedAlias)) {
        merged.push(item);
      }
    }
  }
  return merged;
}

export function QueryDraftPanel({
  platform,
  snapshot,
  settings,
  semantics,
  seed,
  initialTable,
  canDraftSql: canDraftSqlProp,
  onUseSql,
  onRunSql,
  runningTurnId,
  onStopRun,
  onOpenSettings,
  onLocateTable,
  onLocateColumn,
  onCreateRelationship,
  ontologyEntries = [],
  onOpenOntology,
  onReviewOntology,
  execution,
}: Props) {
  const { t: bt, locale, formatDate } = useI18n();
  const eventBt = useEventTranslator(bt);
  useSyncExternalStore(queryAgentStore.subscribe, queryAgentStore.getVersion);

  const sourceId = snapshot.sourceId;
  const session = queryAgentStore.getOrCreateSession(sourceId);
  const semanticBinding = computeSemanticBinding(semantics);

  const questionId = useId();
  const contextId = useId();
  const composer = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const appliedSeedRef = useRef<string | undefined>(undefined);
  const pendingVerificationRef = useRef<{ turnId: string; domainId: string } | undefined>(undefined);

  const [question, setQuestion] = useState("");
  const [contextOpen, setContextOpen] = useState(false);
  const [contextSearch, setContextSearch] = useState("");
  const [verified, setVerified] = useState<{ sourceId: string; snapshotId: string; latest: boolean; exact: boolean }>();
  const check = verified?.sourceId === sourceId && verified.snapshotId === snapshot.id ? verified : undefined;
  const latest = Boolean(check?.exact);
  const { records: aliases, ready: aliasesReady, failed: aliasesFailed, retry: retryAliases } = useAliasesStateFor(sourceId, latest);
  const bindingKey = computeSessionBindingKey(snapshot, settings, semantics, aliases);
  const localAdaptationEnabled = useContext(LocalAdaptationEnabled);
  const localContext = useLocalContextSummary(snapshot, Boolean(latest && localAdaptationEnabled));
  const useLocalContext = session.useLocalContext !== false;
  const activeLocalContext = useLocalContext && localContext.hasAny ? localContext : undefined;
  const { scores: discoveryScores } = useAdaptation(databaseAdaptation(sourceId), "table", undefined, latest && useLocalContext);
  const [snapshotError, setSnapshotError] = useState("");
  const [composerError, setComposerError] = useState("");
  const [narrowView, setNarrowView] = useState<"conversation" | "canvas">("conversation");

  const isSqlite = snapshot.database.databaseType === "sqlite";
  const canDraftSql = (canDraftSqlProp ?? !isSqlite) && !isSqlite;
  const scope = settings.source?.ai.contextScope ?? "currentTable";
  const configured = settings.source?.sourceId === sourceId
    && settings.source.ai.enabled
    && settings.source.ai.provider === "openAiCompatible"
    && !settings.app.privacy.offlineMode;
  const tables = snapshot.schemas.flatMap((schema) => schema.tables);
  const domains = semantics.domainGroups.filter((d) => d.sourceId === sourceId);

  // Sync environment binding changes (snapshot/settings/semantics/aliases) into the App-level store.
  useEffect(() => {
    if (!check && !session.bindingKey) return;
    queryAgentStore.syncBinding(sourceId, bindingKey, platform);
  }, [check, session.bindingKey, sourceId, bindingKey, platform]);

  // Verify whether this snapshot is the latest one for the source (fail-closed).
  useEffect(() => {
    let active = true;
    void platform.listRecentSnapshotIds(sourceId)
      .then(([latestId]) => {
        if (active) setVerified({ sourceId, snapshotId: snapshot.id, latest: latestId === snapshot.id, exact: latestId === snapshot.id });
      })
      .catch(() => {
        if (active) {
          setVerified({ sourceId, snapshotId: snapshot.id, latest: false, exact: false });
          setSnapshotError(eventBt("business.unableToVerifyTheLatestSnapshotReopenDraftingTo"));
        }
      });
    return () => { active = false; };
  }, [platform, sourceId, snapshot.id, eventBt]);

  // Proactively expire prepared previews when their lifetime elapses or the window regains focus.
  const activePreviewTurn = session.turns.find((t) => t.remote.phase === "preview_ready" && t.remote.preview);
  const activePreviewTurnId = activePreviewTurn?.turnId;
  const activePreviewExpiresAt = activePreviewTurn?.remote.preview?.expiresAt;
  useEffect(() => {
    if (!activePreviewTurnId || !activePreviewExpiresAt) return;
    return watchPreviewExpiry(activePreviewExpiresAt, () => {
      queryAgentStore.expireTurnPreview(sourceId, activePreviewTurnId, platform);
    });
  }, [activePreviewExpiresAt, activePreviewTurnId, platform, sourceId]);

  // Keep standalone `execution` prop synced into result store & matching turn for backward compatibility.
  useEffect(() => {
    if (!execution) return;
    const current = queryAgentStore.getSession(sourceId);
    const matching = current?.turns.slice().reverse().find((t) => t.sqlDraft?.sql?.trim() === execution.sql.trim());
    if (!matching) return;
    const resultId = `${execution.result.queryId}:0`;
    if (matching.resultRefs.some((r) => r.resultId === resultId)) return;
    const ref = {
      resultId,
      queryId: execution.result.queryId,
      statementIndex: 0,
      sourceId,
      snapshotId: snapshot.id,
      origin: "agentDraft" as const,
      turnId: matching.turnId,
      executedSql: execution.sql,
      executedAt: new Date().toISOString(),
    };
    queryResultStore.store(ref, execution.result);
    queryAgentStore.attachResultsToTurn(sourceId, matching.turnId, [ref]);
  }, [execution, sourceId, snapshot.id]);

  // Auto-grow composer height without losing content or scroll position.
  useLayoutEffect(() => {
    const input = composer.current;
    if (!input) return;
    const fitContent = () => {
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight}px`;
    };
    fitContent();
    let width = input.clientWidth;
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      if (input.clientWidth === width) return;
      width = input.clientWidth;
      fitContent();
    });
    observer?.observe(input);
    window.addEventListener("resize", fitContent);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", fitContent);
    };
  }, [question]);

  const followLatest = useRef(true);
  useLayoutEffect(() => {
    followLatest.current = true;
    const node = transcript.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [session.turns.length]);

  useEffect(() => {
    const node = transcript.current;
    const content = node?.firstElementChild;
    if (!node || !content) return;
    const follow = () => { if (followLatest.current) node.scrollTop = node.scrollHeight; };
    const onScroll = () => { followLatest.current = node.scrollHeight - node.clientHeight - node.scrollTop < 48; };
    const mutations = new MutationObserver(follow);
    mutations.observe(content, { childList: true, subtree: true, characterData: true });
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(follow);
    resize?.observe(content);
    resize?.observe(node);
    node.addEventListener("scroll", onScroll);
    return () => { mutations.disconnect(); resize?.disconnect(); node.removeEventListener("scroll", onScroll); };
  }, []);

  const buildDiscoveryInput = (
    currentQuestion: string,
    goalBrief: string,
    context: DraftContext,
    domainIdValue: string,
    privateAliases: readonly PersonalAlias[] = [],
  ): { input: DiscoveryInput; aliasRedacted: boolean } => {
    const terms = [...privateAliases, ...aliases];
    const replacement = bt("searchAlias.promptReference");
    const safeQuestion = redactPersonalAliasText(currentQuestion, terms, replacement);
    const safeBrief = redactPersonalAliasText(goalBrief, terms, replacement);
    return { aliasRedacted: safeQuestion !== currentQuestion || safeBrief !== goalBrief || privateAliases.length > 0, input: {
    replyLanguage: { currentQuestion: safeQuestion, uiLocale: locale },
    snapshotId: snapshot.id,
    domainId: domainIdValue || null,
    task: {
      operation: "draftSql",
      question: safeBrief,
      root: context.root,
      candidates: context.tables,
      pathTables: [],
      pathRelationships: [],
    },
    } };
  };

  const buildRelationshipPayload = (resolvedTables: TableDefinition[]): RelationshipTurnPayload => {
    const { relationships, gaps } = knownRelationships(snapshot, semantics.logicalRelationships);
    const sourceTable = resolvedTables[0];
    const targetTable = resolvedTables[1];
    if (sourceTable && targetTable) {
      const { paths, truncated, maxDepth } = findKnownPaths(sourceTable.key, targetTable.key, relationships, 2, 8);
      const hasParallel = hasParallelEdgesBetween([sourceTable.key, targetTable.key], relationships);
      const clues = paths.length === 0 ? findColumnNameClues(sourceTable, targetTable) : [];
      return {
        sourceTable: sourceTable.key,
        targetTable: targetTable.key,
        paths,
        truncated,
        maxDepth,
        selfRelationships: [],
        clues,
        hasParallelEdges: hasParallel,
        gapsCount: gaps.length,
      };
    }
    const selfRelationships = sourceTable ? findSelfRelationships(sourceTable.key, relationships) : [];
    return {
      sourceTable: sourceTable?.key,
      paths: [],
      truncated: false,
      maxDepth: 2,
      selfRelationships,
      clues: [],
      hasParallelEdges: false,
      gapsCount: gaps.length,
    };
  };

  function executeTurn(
    text: string,
    options?: {
      explicitAction?: AgentTaskKind;
      explicitTables?: ObjectKey[];
      domainOverride?: string;
      autoPrepare?: boolean;
      privateAliases?: readonly PersonalAlias[];
    },
  ): { error?: string } {
    const trimmed = text.trim();
    if (!trimmed) return {};
    const currentSession = queryAgentStore.getOrCreateSession(sourceId);
    const activeDomain = options?.domainOverride ?? currentSession.domainId;
    const lastTurn = currentSession.turns.at(-1);
    const answeringClarification = !options?.explicitAction
      && !options?.explicitTables?.length
      && lastTurn?.taskKind === "draft_sql"
      && lastTurn.status === "needs_clarification"
      && Boolean(lastTurn.draftContext && lastTurn.sqlDraft?.clarification.length);

    const t0 = performance.now();
    const pinnedTables = options?.explicitTables ?? currentSession.pinnedContext?.tables ?? [];
    const route = routeAgentQuestion({
      snapshot,
      semantics,
      includeComments: !!settings.source?.ai.includeComments,
      includeConfirmedSemantics: !!settings.source?.ai.includeConfirmedSemantics,
      domainId: scope === "domain" ? activeDomain : "",
      question: trimmed,
      activeTopic: currentSession.activeTopic,
      boundTables: lastTurn?.boundTables ?? [],
      pinnedTables,
      explicitAction: options?.explicitAction,
      ontologyEntries,
      personalAliases: aliases,
      tableScores: discoveryScores,
      answeringSqlClarification: answeringClarification,
    });
    const trace: TurnDiagnosticStep[] = [{
      stage: "route",
      count: route.resolvedTables.length,
      durationMs: Math.round(performance.now() - t0),
      reasonCode: route.taskKind,
    }];

    const domainFilter = scope === "domain" ? activeDomain : "";
    const runLocalSearch = (queryText: string) => {
      const s0 = performance.now();
      const found = discoverTables(
        snapshot,
        queryText,
        semantics.domainGroups,
        !!settings.source?.ai.includeComments,
        domainFilter,
        [],
        settings.source?.ai.includeConfirmedSemantics ? semantics.knowledge : [],
      );
      trace.push({
        stage: "find_tables",
        count: found.length,
        durationMs: Math.round(performance.now() - s0),
        reasonCode: route.inheritedTopic ? "inherited_topic" : "direct_search",
      });
      const domainKeys = domainFilter ? new Set(semantics.domainGroups.find((domain) => domain.sourceId === sourceId && domain.id === domainFilter)?.tableKeys.map(objectId)) : undefined;
      return localDiscoveryOrder(snapshot, queryText, found, aliases, discoveryScores, domainKeys);
    };

    const blocks: CanvasBlock[] = [];

    if (route.taskKind === "find_tables") {
      const candidates = runLocalSearch(route.searchQuery);
      blocks.push({ blockId: "tables", kind: "table_list" });
      const created = queryAgentStore.appendTurn(sourceId, {
        sourceId,
        snapshotId: snapshot.id,
        snapshotFingerprint: snapshot.fingerprint,
        snapshotCapturedAt: snapshot.capturedAt,
        isHistoricalSnapshot: !latest,
        taskKind: "find_tables",
        userText: trimmed,
        privateAliases: matchingPersonalAliases(route.searchQuery, aliases),
        inheritedTopic: route.inheritedTopic,
        boundTables: candidates.slice(0, 5).map((c) => c.table.key),
        status: "answered",
        ambiguousFallback: route.ambiguousFallback,
        tableCandidates: candidates,
        remote: { phase: "idle" },
        semanticBinding,
        resultRefs: [],
        trace,
      }, { nextTopic: route.nextTopic, platform });
      const spec = validateCanvasSpec({ version: 1, turnId: created.turnId, blocks });
      if (spec) queryAgentStore.updateTurn(sourceId, created.turnId, (t) => ({ ...t, canvasSpec: spec }));
      return {};
    }

    if (route.taskKind === "inspect_schema") {
      const target = route.resolvedTables[0];
      trace.push({ stage: "inspect_schema", count: target?.columns.length ?? 0, durationMs: 0, reasonCode: target ? "resolved" : "not_found" });
      const relPayload = target ? buildRelationshipPayload([target]) : undefined;
      blocks.push({ blockId: "schema", kind: "schema_detail" });
      if (relPayload?.selfRelationships.length) blocks.push({ blockId: "self-rel", kind: "relationship_paths" });
      const created = queryAgentStore.appendTurn(sourceId, {
        sourceId,
        snapshotId: snapshot.id,
        snapshotFingerprint: snapshot.fingerprint,
        snapshotCapturedAt: snapshot.capturedAt,
        isHistoricalSnapshot: !latest,
        taskKind: "inspect_schema",
        userText: trimmed,
        privateAliases: matchingPersonalAliases(route.searchQuery, aliases),
        inheritedTopic: route.inheritedTopic,
        boundTables: target ? [target.key] : [],
        status: "answered",
        inspectedTable: target?.key,
        relationshipPayload: relPayload?.selfRelationships.length ? relPayload : undefined,
        remote: { phase: "idle" },
        semanticBinding,
        resultRefs: [],
        trace,
      }, { nextTopic: route.nextTopic, platform });
      const spec = validateCanvasSpec({ version: 1, turnId: created.turnId, blocks });
      if (spec) queryAgentStore.updateTurn(sourceId, created.turnId, (t) => ({ ...t, canvasSpec: spec }));
      return {};
    }

    if (route.taskKind === "find_relationships" || route.taskKind === "find_tables_and_relationships") {
      const candidates = route.taskKind === "find_tables_and_relationships" ? runLocalSearch(route.searchQuery) : undefined;
      const pairTables = route.resolvedTables.length >= 2
        ? route.resolvedTables.slice(0, 2)
        : (candidates ?? runLocalSearch(route.searchQuery)).slice(0, 2).map((c) => c.table);
      const r0 = performance.now();
      const relPayload = buildRelationshipPayload(pairTables);
      trace.push({
        stage: "find_relationships",
        count: relPayload.paths.length,
        durationMs: Math.round(performance.now() - r0),
        reasonCode: relPayload.paths.length ? "paths_found" : "no_confirmed_path",
      });
      if (candidates) blocks.push({ blockId: "tables", kind: "table_list" });
      blocks.push({ blockId: "paths", kind: "relationship_paths" });
      const created = queryAgentStore.appendTurn(sourceId, {
        sourceId,
        snapshotId: snapshot.id,
        snapshotFingerprint: snapshot.fingerprint,
        snapshotCapturedAt: snapshot.capturedAt,
        isHistoricalSnapshot: !latest,
        taskKind: route.taskKind,
        userText: trimmed,
        privateAliases: matchingPersonalAliases(route.searchQuery, aliases),
        inheritedTopic: route.inheritedTopic,
        boundTables: pairTables.map((t) => t.key),
        status: "answered",
        tableCandidates: candidates,
        relationshipPayload: relPayload,
        remote: { phase: "idle" },
        semanticBinding,
        resultRefs: [],
        trace,
      }, { nextTopic: route.nextTopic, platform });
      const spec = validateCanvasSpec({ version: 1, turnId: created.turnId, blocks });
      if (spec) queryAgentStore.updateTurn(sourceId, created.turnId, (t) => ({ ...t, canvasSpec: spec }));
      return {};
    }

    if (route.taskKind === "ontology_recipe") {
      trace.push({ stage: "ontology", count: route.ontologyMatches.length, durationMs: 0, reasonCode: "matched_definition" });
      const created = queryAgentStore.appendTurn(sourceId, {
        sourceId,
        snapshotId: snapshot.id,
        snapshotFingerprint: snapshot.fingerprint,
        snapshotCapturedAt: snapshot.capturedAt,
        isHistoricalSnapshot: !latest,
        taskKind: "ontology_recipe",
        userText: trimmed,
        boundTables: [],
        status: "awaiting_action",
        ontologyMatches: route.ontologyMatches,
        remote: { phase: "idle" },
        semanticBinding,
        resultRefs: [],
        trace,
      }, { nextTopic: route.nextTopic, platform });
      const spec = validateCanvasSpec({ version: 1, turnId: created.turnId, blocks: [{ blockId: "ontology", kind: "summary" }] });
      if (spec) queryAgentStore.updateTurn(sourceId, created.turnId, (t) => ({ ...t, canvasSpec: spec }));
      return {};
    }

    // taskKind === "draft_sql"
    if (isSqlite || !canDraftSql) {
      queryAgentStore.appendTurn(sourceId, {
        sourceId,
        snapshotId: snapshot.id,
        snapshotFingerprint: snapshot.fingerprint,
        snapshotCapturedAt: snapshot.capturedAt,
        isHistoricalSnapshot: !latest,
        taskKind: "draft_sql",
        userText: trimmed,
        boundTables: route.resolvedTables.map((t) => t.key),
        status: "failed",
        blockedReason: bt("agent.sqliteLocalOnlyNotice"),
        blockedCode: "sqliteUnsupported",
        remote: { phase: "idle" },
        semanticBinding,
        resultRefs: [],
        trace,
      }, { platform });
      return {};
    }

    if (check && !latest) {
      queryAgentStore.appendTurn(sourceId, {
        sourceId,
        snapshotId: snapshot.id,
        snapshotFingerprint: snapshot.fingerprint,
        snapshotCapturedAt: snapshot.capturedAt,
        isHistoricalSnapshot: true,
        taskKind: "draft_sql",
        userText: trimmed,
        boundTables: route.resolvedTables.map((t) => t.key),
        status: "failed",
        blockedReason: bt("agent.historicalSnapshotNotice", { capturedAt: formatDate(snapshot.capturedAt, "local", { dateStyle: "medium", timeStyle: "short" }) }),
        blockedCode: "historicalSnapshot",
        remote: { phase: "idle" },
        semanticBinding,
        resultRefs: [],
        trace,
      }, { platform });
      return {};
    }

    // Compose clean goal brief (preserving SQL goal + user's clarification answers, zero internal labels/model prose).
    const hasDifferentTable = Boolean(
      route.resolvedTables.length > 0
      && lastTurn?.draftContext
      && !route.resolvedTables.some((t) => lastTurn.draftContext!.tables.some((prev) => objectId(prev) === objectId(t.key))),
    );
    const hasDifferentTopic = Boolean(
      route.nextTopic
      && currentSession.activeTopic
      && route.nextTopic !== currentSession.activeTopic,
    );
    const canContinueLastDraft = Boolean(
      lastTurn?.taskKind === "draft_sql"
      && !options?.explicitTables?.length
      && !options?.explicitAction
      && !hasDifferentTable
      && (
        answeringClarification
        || lastTurn.status === "awaiting_action"
        || (lastTurn.status === "answered" && !hasDifferentTopic && isSqlDraftRefinement(trimmed))
      ),
    );
    const privateAliases = mergePersonalAliases(
      options?.privateAliases,
      currentSession.pinnedPrivateAliases,
      canContinueLastDraft ? lastTurn?.privateAliases : undefined,
      matchingPersonalAliases(trimmed, aliases),
    );
    const inheritedPersonalAlias = Boolean(canContinueLastDraft && lastTurn?.personalAliasUsed);
    const previousGoal = lastTurn?.remote.requestText ?? lastTurn?.draftGoalBrief;
    const baseGoal = canContinueLastDraft && previousGoal
      ? buildDraftGoalBrief(previousGoal, [trimmed])
      : buildDraftGoalBrief(trimmed, []);
    if (baseGoal.overLimit) {
      return { error: bt("business.thisConversationHasReachedTheContextLimitStartA") };
    }

    // Resolve draft context (explicit/pinned tables, inherited draft context on follow-up, or local retrieval).
    let draftContext: DraftContext | undefined;
    let blockedReason: string | undefined;
    let blockedCode: AgentTurn["blockedCode"];
    let clarificationMessage: string | undefined;
    let clarificationChoices: { key: ObjectKey; reason: string }[] | undefined;
    let localContextUsed: boolean | undefined;
    let localContextTables: string[] | undefined;

    if (options?.explicitTables?.length) {
      const candidateContext: DraftContext = { root: options.explicitTables[0], tables: options.explicitTables };
      const problem = validateDraftContext(snapshot, semantics, settings, candidateContext, activeDomain, bt);
      if (problem) {
        blockedReason = problem;
        blockedCode = problem === bt("queryContext.outOfScope")
          ? "outOfScope"
          : problem === bt("agent.parallelRelationshipsBlocked")
            ? "parallelRelationships"
            : problem === bt("queryContext.noKnownPath")
              ? "noKnownPath"
              : "invalidTables";
      } else {
        draftContext = candidateContext;
      }
    } else if (currentSession.pinnedContext) {
      const problem = validateDraftContext(snapshot, semantics, settings, currentSession.pinnedContext, activeDomain, bt);
      if (problem) {
        blockedReason = problem;
        blockedCode = problem === bt("queryContext.outOfScope") ? "outOfScope" : "invalidTables";
      } else {
        draftContext = currentSession.pinnedContext;
      }
    } else if (canContinueLastDraft && lastTurn?.draftContext) {
      const problem = validateDraftContext(snapshot, semantics, settings, lastTurn.draftContext, activeDomain, bt);
      if (!problem) draftContext = lastTurn.draftContext;
      else {
        blockedReason = problem;
        blockedCode = problem === bt("queryContext.outOfScope") ? "outOfScope" : "invalidTables";
      }
    } else {
      const resolved = resolveDraftContext(
        snapshot,
        semantics,
        settings,
        trimmed,
        activeDomain,
        initialTable?.key,
        bt,
        aliases,
        activeLocalContext,
      );
      if (resolved.kind === "ready") {
        draftContext = resolved.context;
        localContextUsed = resolved.localContextUsed;
        localContextTables = resolved.localContextTables;
      } else if (resolved.kind === "clarify") {
        clarificationMessage = resolved.message;
        clarificationChoices = resolved.choices.map((c) => ({ key: c.key, reason: c.reason }));
      } else {
        blockedReason = resolved.message;
        blockedCode = resolved.reasonCode;
      }
    }

    if (!blockedReason && !clarificationMessage && !clarificationChoices && !configured) {
      blockedReason = bt("business.useTheModelConfiguredForThisDatabaseToTurn");
      blockedCode = "aiNotConfigured";
    }

    const prepared = draftContext ? buildDiscoveryInput(trimmed, baseGoal.brief, draftContext, activeDomain, privateAliases) : undefined;
    const personalAliasUsed = Boolean(inheritedPersonalAlias || privateAliases.length > 0 || prepared?.aliasRedacted);
    const boundTables = draftContext?.tables ?? options?.explicitTables ?? route.resolvedTables.map((t) => t.key);
    const created = queryAgentStore.appendTurn(sourceId, {
      sourceId,
      snapshotId: snapshot.id,
      snapshotFingerprint: snapshot.fingerprint,
      snapshotCapturedAt: snapshot.capturedAt,
      isHistoricalSnapshot: false,
      taskKind: "draft_sql",
      userText: trimmed,
      boundTables,
      status: blockedReason ? "failed" : (clarificationMessage || clarificationChoices) ? "needs_clarification" : "awaiting_action",
      draftContext,
      draftGoalBrief: prepared ? prepared.input.task.question : baseGoal.brief,
      privateAliases,
      personalAliasUsed,
      localContextUsed,
      localContextTables,
      clarificationMessage,
      clarificationChoices,
      blockedReason,
      blockedCode,
      remote: { phase: "idle" },
      semanticBinding,
      resultRefs: [],
      trace,
    }, { nextTopic: route.nextTopic, platform });

    const wantsPrepare = (options?.autoPrepare ?? true) && Boolean(draftContext && !blockedReason && configured);
    if (wantsPrepare && draftContext && prepared) {
      if (latest) {
        pendingVerificationRef.current = undefined;
        void queryAgentStore.prepareRemotePreview({
          platform,
          snapshot,
          settings,
          sourceId,
          turnId: created.turnId,
          ...prepared,
          aliasRedacted: personalAliasUsed,
          autoSend: Boolean(currentSession.autoSendApproved && aliasesReady && !personalAliasUsed),
        });
      } else if (!check) {
        pendingVerificationRef.current = { turnId: created.turnId, domainId: activeDomain };
      }
    }
    return {};
  }

  const settlePendingVerification = useEffectEvent(() => {
    const pending = pendingVerificationRef.current;
    if (!check || !pending) return;
    const currentSession = queryAgentStore.getSession(sourceId);
    const targetTurn = currentSession?.turns.find((t) => t.turnId === pending.turnId);
    pendingVerificationRef.current = undefined;
    if (!targetTurn || targetTurn.snapshotId !== snapshot.id || targetTurn.remote.phase !== "idle" || targetTurn.status !== "awaiting_action") {
      return;
    }
    if (!latest) {
      queryAgentStore.updateTurn(sourceId, targetTurn.turnId, (t) => ({
        ...t,
        isHistoricalSnapshot: true,
        status: "failed",
        blockedCode: "historicalSnapshot",
        blockedReason: bt("agent.historicalSnapshotNotice", { capturedAt: formatDate(snapshot.capturedAt, "local", { dateStyle: "medium", timeStyle: "short" }) }),
      }));
      return;
    }
    if (!targetTurn.draftContext || targetTurn.blockedReason || !configured) return;
    const mergedPrivateAliases = mergePersonalAliases(targetTurn.privateAliases, matchingPersonalAliases(targetTurn.userText, aliases));
    const prepared = buildDiscoveryInput(targetTurn.userText, targetTurn.draftGoalBrief ?? targetTurn.userText, targetTurn.draftContext, pending.domainId, mergedPrivateAliases);
    const aliasUsed = Boolean(targetTurn.personalAliasUsed || mergedPrivateAliases.length > 0 || prepared.aliasRedacted);
    queryAgentStore.updateTurn(sourceId, targetTurn.turnId, (t) => ({
      ...t,
      draftGoalBrief: prepared.input.task.question,
      privateAliases: mergedPrivateAliases,
      personalAliasUsed: aliasUsed,
    }));
    void queryAgentStore.prepareRemotePreview({
      platform,
      snapshot,
      settings,
      sourceId,
      turnId: targetTurn.turnId,
      ...prepared,
      aliasRedacted: aliasUsed,
      autoSend: Boolean(currentSession?.autoSendApproved && aliasesReady && !aliasUsed),
    });
  });

  useEffect(() => {
    if (!check) return;
    settlePendingVerification();
  }, [check, latest, aliases, aliasesReady]);

  const applySeedToStore = useEffectEvent((incoming: QueryDraftSeed) => {
    if (incoming.domainId) queryAgentStore.setDomainId(sourceId, incoming.domainId, platform);
    if (incoming.root && incoming.tables.length) {
      queryAgentStore.setPinnedContext(sourceId, { root: incoming.root, tables: incoming.tables }, incoming.privateAliases ?? []);
      if (incoming.question.trim()) {
        executeTurn(incoming.question, {
          explicitAction: "draft_sql",
          explicitTables: incoming.tables,
          domainOverride: incoming.domainId ?? undefined,
          autoPrepare: true,
          privateAliases: incoming.privateAliases,
        });
      }
    }
  });

  // Apply incoming seed from BusinessExplorer once per seed id.
  const seedKey = seed && seed.sourceId === sourceId && seed.snapshotId === snapshot.id
    ? `${seed.sourceId}:${seed.snapshotId}:${seed.id}` : undefined;
  const [questionSeedKey, setQuestionSeedKey] = useState<string | undefined>(undefined);
  if (seed && seedKey && questionSeedKey !== seedKey && !(seed.root && seed.tables.length) && seed.question.trim()) {
    setQuestionSeedKey(seedKey);
    setQuestion(seed.question);
  }
  useEffect(() => {
    if (!seed || !seedKey || appliedSeedRef.current === seedKey) return;
    appliedSeedRef.current = seedKey;
    applySeedToStore(seed);
  }, [seed, seedKey]);

  function submit() {
    const text = question.trim();
    if (!text) return;
    setComposerError("");
    const outcome = executeTurn(text);
    if (outcome.error) {
      setComposerError(outcome.error);
      return;
    }
    setQuestion("");
    setContextOpen(false);
    composer.current?.focus();
  }

  function startNew() {
    queryAgentStore.resetSession(sourceId, platform);
    setQuestion("");
    setContextOpen(false);
    setComposerError("");
    composer.current?.focus();
  }

  const activeTurn = session.turns.find((t) => t.turnId === session.activeTurnId) ?? session.turns.at(-1);
  const examples = [
    "Summarize monthly trends for the last six months",
    "Which customers have no recent orders?",
    "Count users by status",
  ].map((label) => translateUiLabel(label, bt));

  const manual = session.pinnedContext;
  const domainId = session.domainId;

  return (
    <section
      className="query-draft-panel"
      aria-label={bt("business.draftQueryWithAI")}
      data-start={!session.turns.length || undefined}
      data-has-canvas={session.turns.length > 0 || undefined}
      data-narrow-view={narrowView}
    >
      <header className="query-conversation-toolbar">
        <span><ActionIcon name="ai" />{bt("business.queryAssistant")}</span>
        <div className="query-toolbar-right">
          {session.turns.length > 0 ? (
            <div className="query-narrow-toggle" role="tablist" aria-label={bt("agent.aiCanvasTab")}>
              <button type="button" role="tab" aria-selected={narrowView === "conversation"} onClick={() => setNarrowView("conversation")}>
                {bt("agent.conversationView")}
              </button>
              <button type="button" role="tab" aria-selected={narrowView === "canvas"} onClick={() => setNarrowView("canvas")}>
                {bt("agent.canvasView")}
              </button>
            </div>
          ) : null}
          <button type="button" onClick={startNew} disabled={!session.turns.length && !question.trim()}>
            {bt("business.newConversation")}
          </button>
        </div>
      </header>

      {check && !latest ? (
        <div className="query-agent-banner" role="status">
          {bt("agent.historicalSnapshotNotice", { capturedAt: formatDate(snapshot.capturedAt, "local", { dateStyle: "medium", timeStyle: "short" }) })}
        </div>
      ) : null}
      {isSqlite ? (
        <div className="query-agent-banner" role="status">
          {bt("agent.sqliteLocalOnlyNotice")}
        </div>
      ) : null}

      <div className="query-agent-split">
        <div className="query-conversation-column">
          <div className="query-transcript" ref={transcript} aria-label={bt("business.queryConversation")} tabIndex={0}>
            <div className="query-draft-content">
              {!session.turns.length ? (
                <div className="query-conversation-welcome">
                  <header className="query-ask-heading">
                    <span className="query-ask-symbol"><ActionIcon name="ai" /></span>
                    <h2>{bt("business.whatWouldYouLikeToKnow")}</h2>
                    <p>{bt("business.exploreYourDataBuildAQueryThenRefineIt")}</p>
                  </header>
                  <div className="query-example-prompts" aria-label={bt("business.exampleQuestions")}>
                    {examples.map((example) => (
                      <button type="button" key={example} onClick={() => { setQuestion(example); setComposerError(""); composer.current?.focus(); }}>
                        {example}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {!configured && canDraftSql ? (
                <div className="query-model-setup">
                  <ActionIcon name="ai" />
                  <div>
                    <strong>{bt("business.connectYourAIModel")}</strong>
                    <p>{bt("business.useTheModelConfiguredForThisDatabaseToTurn")}</p>
                  </div>
                  <button type="button" onClick={onOpenSettings}>{bt("business.openAISettings")}</button>
                </div>
              ) : null}

              {session.turns.map((turn, index) => {
                const selected = activeTurn?.turnId === turn.turnId;
                return (
                  <article
                    className="query-conversation-turn"
                    key={turn.turnId}
                    data-active={selected || undefined}
                    aria-label={bt("business.question", { value0: index + 1 })}
                  >
                    <div className="query-user-message">
                      <span>{bt("business.you")}</span>
                      <p>{turn.userText}</p>
                    </div>
                    <div className="query-assistant-message" data-note-source>
                      <div className="query-assistant-label">
                        <ActionIcon name="ai" />
                        <span>Nodal Studio</span>
                        <span className="query-turn-kind-tag">{bt(taskLabelKey(turn.taskKind))}</span>
                        {turn.inheritedTopic ? (
                          <span className="query-topic-tag">{bt("agent.inheritedTopic", { topic: turn.inheritedTopic })}</span>
                        ) : null}
                      </div>
                      <div
                        className="query-turn-summary-card"
                        onClick={(event) => {
                          if (selected) return;
                          if ((event.target as HTMLElement).closest("button, a")) return;
                          queryAgentStore.selectTurn(sourceId, turn.turnId);
                          setNarrowView("canvas");
                        }}
                      >
                        {turn.tableCandidates ? (
                          <p>
                            {turn.tableCandidates.length
                              ? bt("agent.foundTablesSummary", { count: turn.tableCandidates.length })
                              : bt("agent.noMatchingTables")}
                          </p>
                        ) : null}
                        {turn.inspectedTable ? <p>{objectLabel(turn.inspectedTable)}</p> : turn.taskKind === "inspect_schema" ? <p>{bt("agent.noMatchingTables")}</p> : null}
                        {turn.relationshipPayload ? (
                          turn.relationshipPayload.sourceTable && turn.relationshipPayload.targetTable ? (
                            <p>
                              {turn.relationshipPayload.paths.length > 0
                                ? bt("agent.confirmedPathsTitle", { hops: turn.relationshipPayload.maxDepth })
                                : bt("agent.noConfirmedPath", {
                                  source: objectLabel(turn.relationshipPayload.sourceTable),
                                  target: objectLabel(turn.relationshipPayload.targetTable),
                                  hops: turn.relationshipPayload.maxDepth,
                                })}
                            </p>
                          ) : turn.relationshipPayload.selfRelationships.length > 0 ? (
                            <p>{bt("agent.selfRelationshipsTitle")}</p>
                          ) : turn.taskKind === "find_relationships" ? (
                            <p>{bt("agent.noMatchingTables")}</p>
                          ) : null
                        ) : null}
                        {turn.ontologyMatches?.length ? <p>{bt("agent.ontologyMatchedSummary")}</p> : null}
                        {turn.sqlDraft ? <p>{turn.sqlDraft.explanation}</p> : null}
                        {!turn.sqlDraft && turn.resultRefs.length > 0 ? <p>{bt("business.executedQueryResult")}</p> : null}
                        {turn.blockedReason ? <p role="alert">{turn.blockedReason}</p> : null}
                        {!turn.draftContext && turn.clarificationMessage ? <p>{turn.clarificationMessage}</p> : null}
                        {turn.remote.phase === "preparing" ? <p role="status">{bt("businessSupport.preparingPermittedContext")}</p> : null}
                        {turn.remote.phase === "sending" ? <p role="status">{bt("businessSupport.waitingForTheModel")}</p> : null}
                        {turn.remote.phase === "preview_ready" ? <p>{bt("agent.previewPendingNotice")}</p> : null}
                        {!turn.sqlDraft && turn.remote.phase === "expired" ? <p>{bt("agent.previewExpiredReopen")}</p> : null}
                        {!turn.sqlDraft && turn.remote.phase === "cancelled" ? <p>{bt("businessSupport.cancelledARequestAlreadySentCannotBeRecalled")}</p> : null}
                        {turn.remote.phase === "failed" && !turn.sqlDraft && turn.remote.errorMessage ? <p role="alert">{turn.remote.errorMessage}</p> : null}
                        <button
                          type="button"
                          className="query-turn-open-canvas"
                          aria-pressed={selected}
                          onClick={() => {
                            queryAgentStore.selectTurn(sourceId, turn.turnId);
                            setNarrowView("canvas");
                          }}
                        >
                          {bt("agent.viewInCanvas")}
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
              {snapshotError ? <p role="alert">{snapshotError}</p> : null}
            </div>
          </div>

          <div className="query-composer-dock">
            <div className="query-composer-width">
              {scope === "domain" ? (
                <div className="query-domain-choice">
                  <label>
                    {bt("business.businessDomainDetail")}
                    <select value={domainId} onChange={(e) => queryAgentStore.setDomainId(sourceId, e.target.value, platform)}>
                      <option value="">{bt("business.chooseADomain")}</option>
                      {domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </select>
                  </label>
                  {!domains.length ? <button type="button" onClick={onOpenSettings}>{bt("business.reviewAIScopeInSettings")}</button> : null}
                </div>
              ) : null}

              <div className="query-context-tools">
                <div className="query-context-pills">
                  {manual?.tables.length ? (
                    manual.tables.map((key) => (
                      <span className="query-pinned-pill" key={objectId(key)}>
                        {objectLabel(key)}
                        <button
                          type="button"
                          aria-label={bt("agent.clearPinnedTables")}
                          onClick={() => {
                            const next = manual.tables.filter((item) => objectId(item) !== objectId(key));
                            queryAgentStore.setPinnedContext(sourceId, next.length ? { root: next[0], tables: next } : undefined);
                          }}
                        >
                          ×
                        </button>
                      </span>
                    ))
                  ) : (
                    <span>{bt("business.automaticContext")}</span>
                  )}
                  {session.activeTopic ? (
                    <span className="query-topic-pill">
                      {bt("agent.inheritedTopic", { topic: session.activeTopic })}
                      <button
                        type="button"
                        aria-label={bt("agent.clearTopic")}
                        onClick={() => queryAgentStore.setActiveTopic(sourceId, undefined)}
                      >
                        ×
                      </button>
                    </span>
                  ) : null}
                </div>
                <div className="query-toolbar-right">
                  {configured && canDraftSql ? (
                    <label className="query-autosend-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(session.autoSendApproved)}
                        onChange={(e) => queryAgentStore.setAutoSendApproved(sourceId, e.target.checked)}
                      />
                      <span>{bt("agent.autoSendOn")}</span>
                    </label>
                  ) : null}
                  <button type="button" aria-expanded={contextOpen} aria-controls={contextId} onClick={() => setContextOpen(!contextOpen)}>
                    {bt("business.adjustContext")}
                  </button>
                </div>
                {contextOpen ? (
                  <section
                    id={contextId}
                    role="dialog"
                    aria-label={bt("business.adjustQueryContext")}
                    className="query-context-adjustment"
                    onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setContextOpen(false); composer.current?.focus(); } }}
                  >
                    <header>
                      <strong>{bt("business.dataForYourQuestion")}</strong>
                      <button type="button" onClick={() => setContextOpen(false)} aria-label={bt("business.closeContext")}>×</button>
                    </header>
                    <p>{bt("business.chooseUpToThreeRelatedTablesStartANew")}</p>
                    {manual ? (
                      <button type="button" onClick={() => queryAgentStore.setPinnedContext(sourceId, undefined)}>
                        {bt("business.findContextAutomatically")}
                      </button>
                    ) : null}
                    <label>
                      {bt("business.searchData")}
                      <input type="search" value={contextSearch} onChange={(e) => setContextSearch(e.target.value)} placeholder={bt("business.searchTables")} />
                    </label>
                    <div className="query-context-options">
                      {tables.filter((t) => objectLabel(t.key).toLowerCase().includes(contextSearch.toLowerCase())).map((table) => {
                        const checked = manual?.tables.some((key) => objectId(key) === objectId(table.key)) ?? false;
                        return (
                          <label key={objectId(table.key)}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!checked && (manual?.tables.length ?? 0) >= 3}
                              onChange={(e) => {
                                const next = e.target.checked
                                  ? [...(manual?.tables ?? []), table.key]
                                  : (manual?.tables.filter((key) => objectId(key) !== objectId(table.key)) ?? []);
                                queryAgentStore.setPinnedContext(sourceId, next.length ? { root: next[0], tables: next } : undefined);
                              }}
                            />
                            <span>{objectLabel(table.key)}</span>
                          </label>
                        );
                      })}
                    </div>
                    <DialogGrip windowKey="query-context" />
                  </section>
                ) : null}
              </div>

              {localContext.hasAny ? (
                <div className="query-local-context">
                  <label className="query-autosend-toggle">
                    <input
                      type="checkbox"
                      checked={useLocalContext}
                      onChange={(e) => queryAgentStore.setUseLocalContext(sourceId, e.target.checked)}
                    />
                    <span>{bt("agent.useLocalContext")}</span>
                  </label>
                  <details className="query-local-context-details">
                    <summary>
                      {bt("agent.localContextTablesSummary", {
                        count: new Set([
                          ...localContext.workingTables,
                          ...localContext.frequentTables,
                          ...localContext.savedQueryTables,
                        ]).size,
                      })}
                    </summary>
                    <div className="query-local-context-body">
                      {localContext.workingTables.length > 0 ? (
                        <div>
                          <strong>{bt("localContext.workingTables")}</strong>
                          <span>{localContext.workingTables.join(", ")}</span>
                        </div>
                      ) : null}
                      {localContext.frequentTables.length > 0 ? (
                        <div>
                          <strong>{bt("localContext.frequentTables")}</strong>
                          <span>{localContext.frequentTables.join(", ")}</span>
                        </div>
                      ) : null}
                      {localContext.frequentJoins.length > 0 ? (
                        <div>
                          <strong>{bt("localContext.frequentJoins")}</strong>
                          <span>{localContext.frequentJoins.map((j) => `${j.tableA} ↔ ${j.tableB}`).join(", ")}</span>
                        </div>
                      ) : null}
                      {localContext.savedQueryTables.length > 0 ? (
                        <div>
                          <strong>{bt("localContext.savedQueryTables")}</strong>
                          <span>{localContext.savedQueryTables.join(", ")}</span>
                        </div>
                      ) : null}
                    </div>
                  </details>
                </div>
              ) : null}

              {composerError ? <p role="alert">{composerError}</p> : null}
              <form className="query-composer" onSubmit={(event) => { event.preventDefault(); submit(); }}>
                <label className="visually-hidden" htmlFor={questionId}>{bt("business.questionDetail")}</label>
                <textarea
                  ref={composer}
                  id={questionId}
                  aria-label={bt("business.questionDetail")}
                  value={question}
                  wrap="soft"
                  rows={2}
                  maxLength={2000}
                  placeholder={manual?.tables.length
                    ? bt("agent.pinnedTablePromptHint", { tables: manual.tables.map(objectLabel).join(", ") })
                    : bt(session.turns.length ? "business.followUpQuestionPlaceholder" : "business.initialQuestionPlaceholder")}
                  onChange={(e) => { setQuestion(e.target.value); setComposerError(""); }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      submit();
                    }
                  }}
                />
                <div className="query-composer-footer">
                  <span>
                    <ActionIcon name="database" />
                    {snapshot.database.name}
                    <span className="query-model-name">
                      {configured && canDraftSql ? settings.source?.ai.model : bt("business.aINotConfigured")}
                    </span>
                  </span>
                  <button
                    className="query-compose-submit"
                    type="submit"
                    aria-label={session.turns.length ? bt("business.sendFollowUp") : bt("business.createSQLDraft")}
                    disabled={!question.trim()}
                  >
                    <ActionIcon name="chevronUp" />
                  </button>
                </div>
              </form>
              <p className="query-draft-footnote">{bt("business.enterToSendShiftEnterForANewLine")}</p>
            </div>
          </div>
        </div>

        {session.turns.length > 0 ? (
          <QueryCanvasPane
            platform={platform}
            snapshot={snapshot}
            settings={settings}
            semantics={semantics}
            domainId={domainId}
            latest={latest}
            configured={configured}
            canDraftSql={canDraftSql}
            aliasesReady={aliasesReady}
            aliasesFailed={aliasesFailed}
            onRetryAliases={retryAliases}
            semanticBinding={semanticBinding}
            turn={activeTurn}
            onLocateTable={onLocateTable}
            onLocateColumn={onLocateColumn}
            onCreateRelationship={onCreateRelationship}
            onInspectTable={(key) => executeTurn(objectLabel(key), { explicitAction: "inspect_schema", explicitTables: [key] })}
            onCheckRelationships={(keys) => executeTurn(keys.map(objectLabel).join(" ↔ "), { explicitAction: "find_relationships", explicitTables: keys })}
            onDraftWithTables={(keys, customQuestion) => {
              const prompt = customQuestion?.trim();
              if (prompt) {
                executeTurn(prompt, { explicitAction: "draft_sql", explicitTables: keys, autoPrepare: true, privateAliases: activeTurn?.privateAliases });
                return;
              }
              if (keys.length) {
                queryAgentStore.setPinnedContext(sourceId, { root: keys[0], tables: keys }, activeTurn?.privateAliases ?? []);
                setNarrowView("conversation");
                composer.current?.focus();
              }
            }}
            onChooseClarificationTable={(turnId, key) => {
              const targetTurn = session.turns.find((t) => t.turnId === turnId);
              if (!targetTurn) return;
              const nextContext: DraftContext = { root: key, tables: [key] };
              const problem = validateDraftContext(snapshot, semantics, settings, nextContext, domainId, bt);
              if (problem) {
                queryAgentStore.updateTurn(sourceId, turnId, (t) => ({ ...t, blockedReason: problem, clarificationChoices: undefined, status: "failed" }));
                return;
              }
              const prepared = buildDiscoveryInput(targetTurn.userText, targetTurn.draftGoalBrief ?? targetTurn.userText, nextContext, domainId, targetTurn.privateAliases);
              const aliasUsed = Boolean(targetTurn.personalAliasUsed || prepared.aliasRedacted);
              queryAgentStore.updateTurn(sourceId, turnId, (t) => ({
                ...t,
                draftContext: nextContext,
                draftGoalBrief: prepared.input.task.question,
                personalAliasUsed: aliasUsed,
                boundTables: [key],
                clarificationMessage: undefined,
                clarificationChoices: undefined,
                blockedReason: undefined,
                status: "awaiting_action",
              }));
              if (configured && latest) {
                void queryAgentStore.prepareRemotePreview({
                  platform,
                  snapshot,
                  settings,
                  sourceId,
                  turnId,
                  ...prepared,
                  aliasRedacted: aliasUsed,
                  autoSend: Boolean(session.autoSendApproved && aliasesReady && !aliasUsed),
                });
              } else if (configured && !check) {
                pendingVerificationRef.current = { turnId, domainId };
              }
            }}
            onUpdateGoalBrief={(turnId, nextBrief) => {
              const targetTurn = session.turns.find((t) => t.turnId === turnId);
              if (!targetTurn?.draftContext || !latest) return;
              const mergedPrivateAliases = mergePersonalAliases(targetTurn.privateAliases, matchingPersonalAliases(nextBrief, aliases));
              const prepared = buildDiscoveryInput(targetTurn.userText, nextBrief, targetTurn.draftContext, domainId, mergedPrivateAliases);
              const safeBrief = prepared.input.task.question;
              const aliasUsed = Boolean(targetTurn.personalAliasUsed || prepared.aliasRedacted || mergedPrivateAliases.length > 0);
              queryAgentStore.updateTurn(sourceId, turnId, (t) => ({
                ...t,
                draftGoalBrief: safeBrief,
                privateAliases: mergedPrivateAliases,
                personalAliasUsed: aliasUsed,
              }));
              void queryAgentStore.prepareRemotePreview({
                platform,
                snapshot,
                settings,
                sourceId,
                turnId,
                ...prepared,
                aliasRedacted: aliasUsed,
                autoSend: false,
              });
            }}
            onConfirmSend={(turnId, rememberSession) => {
              if (!aliasesReady) return;
              if (rememberSession) queryAgentStore.setAutoSendApproved(sourceId, true);
              void queryAgentStore.confirmAndSendPreview({ platform, snapshot, sourceId, turnId });
            }}
            onCancelRemote={(turnId) => queryAgentStore.cancelTurnRemote(sourceId, turnId, platform)}
            onRetryPrepare={(turnId) => {
              const targetTurn = session.turns.find((t) => t.turnId === turnId);
              if (!targetTurn?.draftContext || !latest) return;
              const prepared = buildDiscoveryInput(targetTurn.userText, targetTurn.draftGoalBrief ?? targetTurn.userText, targetTurn.draftContext, domainId, targetTurn.privateAliases);
              const aliasUsed = Boolean(targetTurn.personalAliasUsed || prepared.aliasRedacted);
              void queryAgentStore.prepareRemotePreview({
                platform,
                snapshot,
                settings,
                sourceId,
                turnId,
                ...prepared,
                aliasRedacted: aliasUsed,
                autoSend: false,
              });
            }}
            onUseSql={(sql, turnId) => onUseSql(sql, turnId)}
            onRunSql={onRunSql}
            runningTurnId={runningTurnId}
            onStopRun={onStopRun}
            onAdjustContext={() => { setNarrowView("conversation"); setContextOpen(true); }}
            onOpenSettings={onOpenSettings}
            onOpenOntology={onOpenOntology}
            onReviewOntology={onReviewOntology}
          />
        ) : null}
      </div>
    </section>
  );
}
