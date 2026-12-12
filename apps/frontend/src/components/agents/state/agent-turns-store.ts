import type { AgentToolActivity } from "@nodalstudio/agent-renderer";
import { createStore, useStore, type StoreApi } from "zustand";
import type { AgentCliTurnEvent, CodexAppServerTurnEvent } from "../../../platform/agent-cli-driver";
import type { AgentNativeTool, CodexNativeApproval, CodexNativeMessage } from "../../code-view/agents/agent-types";
import { codexAnswerItems } from "../conversation-timeline";

export const MAX_LIVE_THINKING_CHARS = 24_000;
export const MAX_LIVE_TOOLS = 20;

export interface LiveTurnStream {
  requestId: string;
  runId: string;
  repoKey: string;
  workspaceScopeKey: string;
  sessionId: string;
  queueKey?: string;
  composerDraftKey?: string;
  roleId?: string;
  pipelineTaskId?: string;
  pipelinePlanningTaskId?: string;
  pipelineSnapshotSeed?: boolean;
  sessionToolKey: string;
  tool: AgentNativeTool;
  prompt: string;
  text: string;
  thinkingText: string;
  toolsUsed: string[];
  startedAtMs: number;
  lastEventAtMs?: number;
  lastSignal?: AgentCliTurnEvent["kind"];
  activities?: AgentToolActivity[];
  lastActivityId?: string;
  nativeTurnId?: string;
  outputImages?: string[];
  nativeMessages?: CodexNativeMessage[];
  nativeApprovals?: CodexNativeApproval[];
}

export function finishToolActivities(activities: AgentToolActivity[] | undefined): AgentToolActivity[] | undefined {
  return activities?.map((activity) => activity.phase === "running" ? { ...activity, phase: "unknown" } : activity);
}

export interface AgentTurnsState {
  byRequestId: Record<string, LiveTurnStream>;
  recentTaskTurns: Record<string, LiveTurnStream>;
  startTurn: (initial: LiveTurnStream) => void;
  applyCliEvent: (ev: AgentCliTurnEvent) => boolean;
  applyCodexEvent: (ev: CodexAppServerTurnEvent) => void;
  finishTurn: (requestId: string) => LiveTurnStream | null;
  clearAll: () => void;
}

export type AgentTurnsStore = StoreApi<AgentTurnsState>;

function appendBoundedThinking(prevText: string, chunk: string): string {
  if (!chunk) return prevText;
  const trimmedPrev = prevText.trim();
  const trimmedChunk = chunk.trim();
  if (trimmedPrev && trimmedChunk && trimmedChunk === trimmedPrev) {
    return prevText;
  }
  if (prevText.length >= MAX_LIVE_THINKING_CHARS) return prevText;
  const combined = prevText + chunk;
  return combined.length > MAX_LIVE_THINKING_CHARS
    ? `${combined.slice(0, MAX_LIVE_THINKING_CHARS)}…`
    : combined;
}

export function createAgentTurnsStore(): AgentTurnsStore {
  return createStore<AgentTurnsState>()((set, get) => ({
    byRequestId: {},
    recentTaskTurns: {},
    startTurn: (initial) => {
      set((state) => {
        const existing = state.byRequestId[initial.requestId];
        const turn = existing?.pipelineSnapshotSeed && existing.repoKey === initial.repoKey
          ? { ...initial, text: existing.text, thinkingText: existing.thinkingText, toolsUsed: existing.toolsUsed,
            activities: existing.activities, lastEventAtMs: existing.lastEventAtMs, lastSignal: existing.lastSignal }
          : initial;
        return { byRequestId: { ...state.byRequestId, [initial.requestId]: turn } };
      });
    },
    applyCliEvent: (ev) => {
      const current = get().byRequestId[ev.requestId];
      if (!current) return false;
      const next = { ...current, lastEventAtMs: Date.now(), lastSignal: ev.kind };
      if (ev.kind === "delta" && ev.text) next.text += ev.text;
      if (ev.kind === "thinking" && ev.text) next.thinkingText = appendBoundedThinking(current.thinkingText, ev.text);
      if (ev.kind === "done" && ev.text) next.text = ev.text;
      if (ev.kind === "image" && ev.text) {
        const images = current.outputImages ?? [];
        if (images.length < 4 && !images.includes(ev.text)
          && images.reduce((total, image) => total + image.length, ev.text.length) <= 16 * 1024 * 1024) {
          next.outputImages = [...images, ev.text];
        }
      }
      if (ev.kind === "tool" && ev.toolName) {
        const recentTools = current.toolsUsed.filter((name) => name !== ev.toolName);
        next.toolsUsed = [...recentTools.slice(-(MAX_LIVE_TOOLS - 1)), ev.toolName];
        if (ev.toolActivity) {
          const activity = ev.toolActivity;
          const calls = [...(current.activities ?? [])];
          const index = calls.findIndex((call) => call.id === activity.id);
          const previous = calls[index];
          if (!previous) {
            if (calls.length === MAX_LIVE_TOOLS) calls.shift();
            calls.push({ ...activity, label: ev.toolName });
          } else if (previous.phase === "running" || previous.phase === "unknown"
            || activity.phase === "completed" || activity.phase === "failed") {
            calls[index] = {
              ...activity,
              label: ev.toolName,
              detail: activity.detail ?? previous.detail,
              detailTruncated: activity.detail !== undefined ? activity.detailTruncated : previous.detailTruncated,
              exitCode: activity.exitCode ?? previous.exitCode,
              output: activity.output ?? previous.output,
              outputTruncated: activity.output !== undefined ? activity.outputTruncated : previous.outputTruncated,
            };
          }
          next.activities = calls;
          next.lastActivityId = activity.id;
        } else {
          next.lastActivityId = undefined;
        }
      }
      set((state) => ({ byRequestId: { ...state.byRequestId, [ev.requestId]: next } }));
      return true;
    },
    applyCodexEvent: (ev) => {
      const current = get().byRequestId[ev.requestId];
      if (!current || current.tool !== "codex") return;
      const next = { ...current, lastEventAtMs: Date.now() };
      if (ev.kind === "started") {
        next.nativeTurnId = ev.turnId;
      } else if (ev.kind === "message") {
        const messages = new Map((current.nativeMessages ?? []).map(item => [item.id, item]));
        messages.set(ev.item.id, ev.item);
        next.nativeMessages = [...messages.values()].slice(-32);
        next.text = codexAnswerItems(next.nativeMessages).map(item => item.text).join("\n\n");
      } else {
        const approvals = new Map((current.nativeApprovals ?? []).map(approval => [approval.id, approval]));
        approvals.set(ev.approval.id, ev.approval);
        next.nativeApprovals = [...approvals.values()];
      }
      set(state => ({ byRequestId: { ...state.byRequestId, [ev.requestId]: next } }));
    },
    finishTurn: (requestId) => {
      const current = get().byRequestId[requestId] ?? null;
      if (!current) return null;
      set((state) => {
        if (!(requestId in state.byRequestId)) return state;
        const next = { ...state.byRequestId };
        delete next[requestId];
        if (current.pipelineTaskId || current.pipelinePlanningTaskId) {
          const snapshot = { ...current, thinkingText: "", outputImages: undefined, text: current.text.slice(-48_000) };
          const entries: [string, LiveTurnStream][] = [...Object.entries(state.recentTaskTurns), [current.runId, snapshot]];
          const recentTaskTurns = Object.fromEntries(entries.slice(-16));
          return { byRequestId: next, recentTaskTurns };
        }
        return { byRequestId: next };
      });
      return current;
    },
    clearAll: () => {
      set({ byRequestId: {}, recentTaskTurns: {} });
    },
  }));
}

export function useAgentTurns<T>(
  store: AgentTurnsStore,
  selector: (state: AgentTurnsState) => T,
): T {
  return useStore(store, selector);
}

/**
 * Primitive running signature for a repository. Changes ONLY when a turn starts or finishes,
 * NEVER on streaming token deltas — preventing root workspace re-renders during streaming.
 */
export function selectRunningSignatureForRepo(repoKey: string) {
  return (state: AgentTurnsState): string => {
    const entries: string[] = [];
    for (const turn of Object.values(state.byRequestId)) {
      if (turn.repoKey === repoKey) {
        entries.push(`${turn.sessionId}:${turn.requestId}`);
      }
    }
    return entries.sort().join("|");
  };
}

export function selectQueueRunningSignature(state: AgentTurnsState) {
  return Object.values(state.byRequestId)
    .map((turn) => `${turn.repoKey}:${turn.sessionId}:${turn.queueKey ?? ""}:${turn.requestId}`)
    .sort()
    .join("|");
}

/**
 * Atomic per-run selector so streaming token deltas only re-render the single active bubble.
 */
export function useLiveTurnForRun(
  store: AgentTurnsStore,
  runId: string,
  repoKey: string,
  sessionId: string,
): LiveTurnStream | null {
  return useStore(store, (state) => {
    for (const turn of Object.values(state.byRequestId)) {
      if (turn.runId === runId && turn.repoKey === repoKey && turn.sessionId === sessionId) {
        return turn;
      }
    }
    return null;
  });
}

/**
 * Atomic per-session selector for a single roster row snippet.
 */
export function useLiveTurnForSession(
  store: AgentTurnsStore,
  repoKey: string,
  sessionId: string,
  matchCandidateRole = false,
): LiveTurnStream | null {
  return useStore(store, (state) => {
    for (const turn of Object.values(state.byRequestId)) {
      if (turn.repoKey === repoKey && (turn.sessionId === sessionId || (matchCandidateRole && turn.roleId === sessionId))) {
        return turn;
      }
    }
    return null;
  });
}

export function findLiveTurnInMap(
  byRequestId: Record<string, LiveTurnStream>,
  repoKey: string,
  sessionId: string,
): LiveTurnStream | null {
  for (const turn of Object.values(byRequestId)) {
    if (turn.repoKey === repoKey && turn.sessionId === sessionId) {
      return turn;
    }
  }
  return null;
}
