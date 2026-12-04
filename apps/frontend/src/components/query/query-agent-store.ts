import type {
  DatabaseSnapshot,
  DiscoveryInput,
  DiscoveryPreview,
  DiscoveryResult,
  EffectiveSettings,
  KnownRelationship,
  NodalStudioPlatform,
  ObjectKey,
  SemanticBundle,
  SqlDraft,
} from "../../platform";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { ColumnNameClue, DiscoveryCandidate, LocalPath } from "../../graph/business-discovery";
import { objectId } from "../../graph/business-discovery";
import type { PersonalAlias } from "../../platform/search-aliases";
import type { DraftContext } from "./query-context";
import type { AgentTaskKind } from "./query-agent-router";
import type { ExecutionResultRef } from "./query-result-store";
import type { CanvasSpecV1 } from "./query-answer-spec";

export type TurnStatus =
  | "retrieving"
  | "answered"
  | "needs_clarification"
  | "awaiting_action"
  | "cancelled"
  | "failed";

export type RemotePhase =
  | "idle"
  | "preparing"
  | "preview_ready"
  | "sending"
  | "done"
  | "cancelled"
  | "expired"
  | "failed";

export interface TurnDiagnosticStep {
  stage: "route" | "find_tables" | "inspect_schema" | "find_relationships" | "ontology" | "prepare_remote" | "send_remote" | "cancel_remote";
  count: number;
  durationMs: number;
  reasonCode: string;
}

export interface RelationshipTurnPayload {
  sourceTable?: ObjectKey;
  targetTable?: ObjectKey;
  paths: LocalPath[];
  truncated: boolean;
  maxDepth: number;
  selfRelationships: KnownRelationship[];
  clues: ColumnNameClue[];
  hasParallelEdges: boolean;
  gapsCount: number;
}

export interface AgentTurn {
  turnId: string;
  attemptId: string;
  generation: number;
  sourceId: string;
  snapshotId: string;
  snapshotFingerprint: string;
  snapshotCapturedAt: string;
  isHistoricalSnapshot: boolean;
  taskKind: AgentTaskKind;
  userText: string;
  inheritedTopic?: string;
  boundTables: ObjectKey[];
  status: TurnStatus;
  ambiguousFallback?: boolean;
  /** Local structured evidence payloads (all references re-verified against bound snapshot). */
  tableCandidates?: DiscoveryCandidate[];
  inspectedTable?: ObjectKey;
  relationshipPayload?: RelationshipTurnPayload;
  ontologyMatches?: ConfirmedDefinition[];
  /** SQL drafting context & preview/send state (managed in store so unmount does not lose preview). */
  draftContext?: DraftContext;
  draftGoalBrief?: string;
  privateAliases?: readonly PersonalAlias[];
  personalAliasUsed?: boolean;
  localContextUsed?: boolean;
  localContextTables?: string[];
  clarificationMessage?: string;
  clarificationChoices?: { key: ObjectKey; reason: string }[];
  blockedReason?: string;
  blockedCode?: "outOfScope" | "domainRequired" | "parallelRelationships" | "noKnownPath" | "invalidTables" | "sqliteUnsupported" | "historicalSnapshot" | "aiNotConfigured";
  sqlDraft?: SqlDraft;
  remote: {
    phase: RemotePhase;
    requestId?: string;
    preview?: DiscoveryPreview;
    requestText?: string;
    errorMessage?: string;
    errorCode?: string;
    metrics?: DiscoveryResult["metrics"];
  };
  semanticBinding: string;
  canvasSpec?: CanvasSpecV1;
  resultRefs: ExecutionResultRef[];
  runError?: string;
  trace: TurnDiagnosticStep[];
}

export interface AgentSession {
  sessionId: string;
  sourceId: string;
  generation: number;
  bindingKey: string;
  activeTopic?: string;
  pinnedContext?: DraftContext;
  pinnedPrivateAliases?: readonly PersonalAlias[];
  domainId: string;
  autoSendApproved?: boolean;
  useLocalContext?: boolean;
  activeTurnId?: string;
  turns: AgentTurn[];
}

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function computeSessionBindingKey(
  snapshot: DatabaseSnapshot,
  settings: EffectiveSettings,
  semantics: SemanticBundle,
  personalAliases?: readonly PersonalAlias[],
): string {
  const aliasFingerprint = personalAliases?.length
    ? personalAliases
      .map((alias) => `${alias.recordKey}:${alias.normalizedAlias}:${alias.tableKey}:${alias.enabled ? 1 : 0}`)
      .sort()
    : [];
  return JSON.stringify([
    snapshot.id,
    snapshot.sourceId,
    snapshot.fingerprint,
    settings.source?.ai,
    settings.app.privacy,
    semantics.logicalRelationships,
    semantics.domainGroups,
    semantics.knowledge,
    aliasFingerprint,
  ]);
}

export function computeSemanticBinding(semantics: SemanticBundle): string {
  return JSON.stringify([
    semantics.logicalRelationships,
    semantics.domainGroups,
    semantics.knowledge,
  ]);
}

export class QueryAgentStore {
  private sessions = new Map<string, AgentSession>();
  private listeners = new Set<() => void>();
  private version = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getVersion = (): number => this.version;

  private notify() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  getOrCreateSession(sourceId: string): AgentSession {
    let session = this.sessions.get(sourceId);
    if (!session) {
      session = {
        sessionId: makeId("session"),
        sourceId,
        generation: 1,
        bindingKey: "",
        domainId: "",
        turns: [],
      };
      this.sessions.set(sourceId, session);
    }
    return session;
  }

  getSession(sourceId: string): AgentSession | undefined {
    return this.sessions.get(sourceId);
  }

  /**
   * Synchronizes environment binding (snapshot/settings/semantics). When the binding changes,
   * increments generation and cancels pending/running remote requests while keeping all old turns readable.
   */
  syncBinding(
    sourceId: string,
    bindingKey: string,
    platform?: Pick<NodalStudioPlatform, "cancelDiscovery">,
  ): AgentSession {
    const session = this.getOrCreateSession(sourceId);
    if (!session.bindingKey) {
      session.bindingKey = bindingKey;
      return session;
    }
    if (session.bindingKey === bindingKey) return session;

    const nextGeneration = session.generation + 1;
    const updatedTurns = session.turns.map((turn) => {
      if (["preparing", "preview_ready", "sending"].includes(turn.remote.phase)) {
        if (turn.remote.requestId && platform) {
          void platform.cancelDiscovery(turn.remote.requestId).catch(() => undefined);
        }
        return {
          ...turn,
          status: turn.remote.phase === "sending" ? "cancelled" as const : turn.status,
          remote: {
            phase: "expired" as const,
            errorCode: "binding_changed",
          },
        };
      }
      return turn;
    });
    const next: AgentSession = {
      ...session,
      generation: nextGeneration,
      bindingKey,
      autoSendApproved: false,
      turns: updatedTurns,
    };
    this.sessions.set(sourceId, next);
    this.notify();
    return next;
  }

  /** Cancels any active remote request in the session (single-flight rule) before starting a new turn. */
  cancelActiveRemote(sourceId: string, platform?: Pick<NodalStudioPlatform, "cancelDiscovery">, reasonCode = "superseded") {
    const session = this.sessions.get(sourceId);
    if (!session) return;
    let changed = false;
    const turns = session.turns.map((turn) => {
      if (["preparing", "preview_ready", "sending"].includes(turn.remote.phase)) {
        changed = true;
        if (turn.remote.requestId && platform) {
          void platform.cancelDiscovery(turn.remote.requestId).catch(() => undefined);
        }
        return {
          ...turn,
          status: turn.sqlDraft ? turn.status : "cancelled" as const,
          remote: {
            ...turn.remote,
            phase: "cancelled" as const,
            requestId: undefined,
            preview: undefined,
            errorCode: reasonCode,
          },
          trace: [...turn.trace, { stage: "cancel_remote" as const, count: 1, durationMs: 0, reasonCode }],
        };
      }
      return turn;
    });
    if (changed) {
      this.sessions.set(sourceId, { ...session, turns });
      this.notify();
    }
  }

  appendTurn(
    sourceId: string,
    turn: Omit<AgentTurn, "turnId" | "attemptId" | "generation">,
    options?: { nextTopic?: string; platform?: Pick<NodalStudioPlatform, "cancelDiscovery"> },
  ): AgentTurn {
    this.cancelActiveRemote(sourceId, options?.platform, "superseded_by_new_turn");
    const session = this.getOrCreateSession(sourceId);
    const created: AgentTurn = {
      ...turn,
      turnId: makeId("turn"),
      attemptId: makeId("attempt"),
      generation: session.generation,
    };
    this.sessions.set(sourceId, {
      ...session,
      activeTopic: options && "nextTopic" in options ? options.nextTopic : session.activeTopic,
      activeTurnId: created.turnId,
      turns: [...session.turns, created],
    });
    this.notify();
    return created;
  }

  updateTurn(sourceId: string, turnId: string, updater: (turn: AgentTurn) => AgentTurn) {
    const session = this.sessions.get(sourceId);
    if (!session) return;
    let found = false;
    const turns = session.turns.map((turn) => {
      if (turn.turnId !== turnId) return turn;
      found = true;
      return updater(turn);
    });
    if (!found) return;
    this.sessions.set(sourceId, { ...session, turns });
    this.notify();
  }

  selectTurn(sourceId: string, turnId: string) {
    const session = this.sessions.get(sourceId);
    if (!session || session.activeTurnId === turnId) return;
    if (!session.turns.some((t) => t.turnId === turnId)) return;
    this.sessions.set(sourceId, { ...session, activeTurnId: turnId });
    this.notify();
  }

  setActiveTopic(sourceId: string, activeTopic: string | undefined) {
    const session = this.getOrCreateSession(sourceId);
    this.sessions.set(sourceId, { ...session, activeTopic });
    this.notify();
  }

  setPinnedContext(sourceId: string, pinnedContext: DraftContext | undefined, aliases?: readonly PersonalAlias[]) {
    const session = this.getOrCreateSession(sourceId);
    const keys = new Set(pinnedContext?.tables.map(objectId));
    const pinnedPrivateAliases = (aliases ?? session.pinnedPrivateAliases)?.filter((alias) => keys.has(alias.tableKey));
    this.sessions.set(sourceId, { ...session, pinnedContext, pinnedPrivateAliases });
    this.notify();
  }

  setDomainId(sourceId: string, domainId: string, platform?: Pick<NodalStudioPlatform, "cancelDiscovery">) {
    this.cancelActiveRemote(sourceId, platform, "domain_changed");
    const session = this.getOrCreateSession(sourceId);
    this.sessions.set(sourceId, { ...session, domainId, autoSendApproved: false, generation: session.generation + 1 });
    this.notify();
  }

  setAutoSendApproved(sourceId: string, autoSendApproved: boolean) {
    const session = this.getOrCreateSession(sourceId);
    if (Boolean(session.autoSendApproved) === autoSendApproved) return;
    this.sessions.set(sourceId, { ...session, autoSendApproved });
    this.notify();
  }

  setUseLocalContext(sourceId: string, useLocalContext: boolean) {
    const session = this.getOrCreateSession(sourceId);
    if ((session.useLocalContext !== false) === useLocalContext) return;
    this.sessions.set(sourceId, { ...session, useLocalContext });
    this.notify();
  }

  resetSession(sourceId: string, platform?: Pick<NodalStudioPlatform, "cancelDiscovery">) {
    this.cancelActiveRemote(sourceId, platform, "session_reset");
    const existing = this.sessions.get(sourceId);
    this.sessions.set(sourceId, {
      sessionId: makeId("session"),
      sourceId,
      generation: (existing?.generation ?? 0) + 1,
      bindingKey: existing?.bindingKey ?? "",
      domainId: existing?.domainId ?? "",
      autoSendApproved: false,
      turns: [],
    });
    this.notify();
  }

  attachResultsToTurn(sourceId: string, turnId: string, refs: ExecutionResultRef[]) {
    const session = this.sessions.get(sourceId);
    if (!session || !refs.length) return;
    const turns = session.turns.map((turn) => {
      if (turn.turnId !== turnId) return turn;
      return {
        ...turn,
        resultRefs: [...refs],
      };
    });
    this.sessions.set(sourceId, { ...session, turns, activeTurnId: turnId });
    this.notify();
  }

  /** Prepares a remote discovery preview bound to the current turn, attemptId, and session generation. */
  async prepareRemotePreview(params: {
    platform: NodalStudioPlatform;
    snapshot: DatabaseSnapshot;
    settings: EffectiveSettings;
    sourceId: string;
    turnId: string;
    input: DiscoveryInput;
    autoSend?: boolean;
    aliasRedacted?: boolean;
  }): Promise<DiscoveryPreview | undefined> {
    const { platform, snapshot, settings, sourceId, turnId, input, autoSend = false, aliasRedacted } = params;
    const session = this.sessions.get(sourceId);
    const turn = session?.turns.find((t) => t.turnId === turnId);
    if (!session || !turn) return undefined;

    if (turn.remote.requestId) {
      void platform.cancelDiscovery(turn.remote.requestId).catch(() => undefined);
    }
    const attemptId = makeId("attempt");
    const generation = session.generation;
    const startedAt = performance.now();

    this.updateTurn(sourceId, turnId, (current) => ({
      ...current,
      attemptId,
      personalAliasUsed: current.personalAliasUsed || aliasRedacted,
      remote: { phase: "preparing" },
    }));

    const isStillCurrent = () => {
      const latest = this.sessions.get(sourceId);
      const latestTurn = latest?.turns.find((t) => t.turnId === turnId);
      return Boolean(latest && latest.generation === generation && latestTurn && latestTurn.attemptId === attemptId && latestTurn.remote.phase === "preparing");
    };

    try {
      const preview = await platform.prepareDiscovery(input);
      if (!isStillCurrent()) {
        void platform.cancelDiscovery(preview.requestId).catch(() => undefined);
        return undefined;
      }
      const ai = settings.source?.ai;
      const remote = ai?.provider === "openAiCompatible";
      const mismatch = preview.sourceId !== snapshot.sourceId
        || preview.snapshotId !== snapshot.id
        || preview.fingerprint !== snapshot.fingerprint
        || preview.context.operation !== input.task.operation
        || preview.context.scope !== ai?.contextScope
        || preview.provider !== (remote ? "openai-compatible" : "offline-schema")
        || (remote && preview.model !== ai?.model);
      const tableMismatch = input.task.operation === "draftSql"
        && (preview.context.tables.length !== input.task.candidates.length
          || preview.context.tables.some((table) => !input.task.candidates.some((c) => objectId(c) === objectId(table))));
      if (mismatch || tableMismatch) {
        void platform.cancelDiscovery(preview.requestId).catch(() => undefined);
        throw new Error(tableMismatch ? "SQL preview table mismatch" : "Preview does not match current task or snapshot");
      }
      if (!Number.isFinite(Date.parse(preview.expiresAt)) || Date.parse(preview.expiresAt) <= Date.now()) {
        void platform.cancelDiscovery(preview.requestId).catch(() => undefined);
        this.updateTurn(sourceId, turnId, (current) => ({
          ...current,
          remote: { phase: "expired", errorCode: "preview_expired" },
        }));
        return undefined;
      }
      const durationMs = Math.round(performance.now() - startedAt);
      this.updateTurn(sourceId, turnId, (current) => ({
        ...current,
        status: "awaiting_action",
        remote: { phase: "preview_ready", requestId: preview.requestId, preview, requestText: input.task.question },
        trace: [...current.trace, { stage: "prepare_remote", count: preview.context.tables.length, durationMs, reasonCode: "preview_ready" }],
      }));
      if (autoSend && !turn.personalAliasUsed && !aliasRedacted) {
        void this.confirmAndSendPreview({ platform, snapshot, sourceId, turnId });
      }
      return preview;
    } catch (reason) {
      if (!isStillCurrent()) return undefined;
      const durationMs = Math.round(performance.now() - startedAt);
      const errorMessage = reason instanceof Error ? reason.message : String(reason);
      this.updateTurn(sourceId, turnId, (current) => ({
        ...current,
        status: "failed",
        remote: { phase: "failed", errorMessage, errorCode: "prepare_failed" },
        trace: [...current.trace, { stage: "prepare_remote", count: 0, durationMs, reasonCode: "prepare_failed" }],
      }));
      return undefined;
    }
  }

  /** Dispatches an already-prepared preview ONLY after explicit user confirmation. */
  async confirmAndSendPreview(params: {
    platform: NodalStudioPlatform;
    snapshot: DatabaseSnapshot;
    sourceId: string;
    turnId: string;
  }): Promise<DiscoveryResult | undefined> {
    const { platform, snapshot, sourceId, turnId } = params;
    const session = this.sessions.get(sourceId);
    const turn = session?.turns.find((t) => t.turnId === turnId);
    const preview = turn?.remote.preview;
    if (!session || !turn || !preview || turn.remote.phase !== "preview_ready") return undefined;

    if (!Number.isFinite(Date.parse(preview.expiresAt)) || Date.parse(preview.expiresAt) <= Date.now()) {
      void platform.cancelDiscovery(preview.requestId).catch(() => undefined);
      this.updateTurn(sourceId, turnId, (current) => ({
        ...current,
        remote: { phase: "expired", errorCode: "preview_expired" },
      }));
      return undefined;
    }

    const generation = session.generation;
    const attemptId = turn.attemptId;
    const requestId = preview.requestId;
    const startedAt = performance.now();

    this.updateTurn(sourceId, turnId, (current) => ({
      ...current,
      remote: { ...current.remote, phase: "sending" },
    }));

    const isStillCurrent = () => {
      const latest = this.sessions.get(sourceId);
      const latestTurn = latest?.turns.find((t) => t.turnId === turnId);
      return Boolean(
        latest
        && latest.generation === generation
        && latestTurn
        && latestTurn.attemptId === attemptId
        && latestTurn.remote.phase === "sending"
        && latestTurn.remote.requestId === requestId,
      );
    };

    try {
      const result = await platform.runDiscovery(requestId);
      if (!isStillCurrent()) return undefined;
      if (Date.parse(preview.expiresAt) <= Date.now()) {
        this.updateTurn(sourceId, turnId, (current) => ({
          ...current,
          remote: { phase: "expired", errorCode: "preview_expired" },
        }));
        return undefined;
      }
      if (
        result.requestId !== requestId
        || result.sourceId !== snapshot.sourceId
        || result.snapshotId !== snapshot.id
        || result.operation !== preview.context.operation
        || result.provider !== preview.provider
        || result.model !== preview.model
      ) {
        throw new Error("Returned answer does not match prepared request");
      }
      const sqlDraft = result.answer.sqlDraft;
      const durationMs = Math.round(performance.now() - startedAt);
      this.updateTurn(sourceId, turnId, (current) => ({
        ...current,
        sqlDraft,
        status: sqlDraft?.clarification.length ? "needs_clarification" : "answered",
        remote: { phase: "done", requestId: undefined, preview, requestText: current.remote.requestText, metrics: result.metrics },
        trace: [...current.trace, { stage: "send_remote", count: result.metrics?.httpAttempts ?? 1, durationMs, reasonCode: sqlDraft?.sql ? "sql_draft_ready" : "clarification_needed" }],
      }));
      return result;
    } catch (reason) {
      if (!isStillCurrent()) return undefined;
      const durationMs = Math.round(performance.now() - startedAt);
      const errorMessage = reason instanceof Error ? reason.message : String(reason);
      this.updateTurn(sourceId, turnId, (current) => ({
        ...current,
        status: "failed",
        remote: { phase: "failed", preview, requestText: current.remote.requestText, errorMessage, errorCode: "send_failed" },
        trace: [...current.trace, { stage: "send_remote", count: 0, durationMs, reasonCode: "send_failed" }],
      }));
      return undefined;
    }
  }

  expireTurnPreview(sourceId: string, turnId: string, platform?: Pick<NodalStudioPlatform, "cancelDiscovery">) {
    const session = this.sessions.get(sourceId);
    const turn = session?.turns.find((t) => t.turnId === turnId);
    if (!turn || turn.remote.phase !== "preview_ready") return;
    if (turn.remote.requestId && platform) {
      void platform.cancelDiscovery(turn.remote.requestId).catch(() => undefined);
    }
    this.updateTurn(sourceId, turnId, (current) => ({
      ...current,
      remote: { phase: "expired", errorCode: "preview_expired" },
    }));
  }

  cancelTurnRemote(sourceId: string, turnId: string, platform?: Pick<NodalStudioPlatform, "cancelDiscovery">) {
    const session = this.sessions.get(sourceId);
    const turn = session?.turns.find((t) => t.turnId === turnId);
    if (!turn) return;
    if (turn.remote.requestId && platform) {
      void platform.cancelDiscovery(turn.remote.requestId).catch(() => undefined);
    }
    this.updateTurn(sourceId, turnId, (current) => ({
      ...current,
      attemptId: makeId("attempt"),
      status: current.sqlDraft ? current.status : "cancelled",
      remote: { phase: "cancelled", errorCode: "user_cancelled" },
      trace: [...current.trace, { stage: "cancel_remote", count: 1, durationMs: 0, reasonCode: "user_cancelled" }],
    }));
  }

  clearSource(sourceId: string) {
    if (!this.sessions.has(sourceId)) return;
    this.sessions.delete(sourceId);
    this.notify();
  }

  clearAll() {
    this.sessions.clear();
    this.notify();
  }
}

export function watchPreviewExpiry(expiresAt: string, onExpire: () => void): (() => void) | undefined {
  const expiry = Date.parse(expiresAt);
  if (!Number.isFinite(expiry)) return undefined;
  const check = () => {
    if (Date.now() >= expiry) onExpire();
  };
  const timer = window.setTimeout(check, Math.max(0, expiry - Date.now()));
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  return () => {
    window.clearTimeout(timer);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", check);
  };
}

export const queryAgentStore = new QueryAgentStore();
