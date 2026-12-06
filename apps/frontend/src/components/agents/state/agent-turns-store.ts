import { createStore, useStore, type StoreApi } from "zustand";
import type { AgentCliTurnEvent } from "../../../platform/agent-cli-driver";
import type { AgentNativeTool } from "../../code-view/agents/agent-types";

export const MAX_LIVE_THINKING_CHARS = 24_000;
export const MAX_LIVE_TOOLS = 20;

export interface LiveTurnStream {
  requestId: string;
  runId: string;
  repoKey: string;
  workspaceScopeKey: string;
  sessionId: string;
  sessionToolKey: string;
  tool: AgentNativeTool;
  prompt: string;
  text: string;
  thinkingText: string;
  toolsUsed: string[];
  startedAtMs: number;
}

export interface AgentTurnsState {
  byRequestId: Record<string, LiveTurnStream>;
  startTurn: (initial: LiveTurnStream) => void;
  applyCliEvent: (ev: AgentCliTurnEvent) => boolean;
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
    startTurn: (initial) => {
      set((state) => ({
        byRequestId: {
          ...state.byRequestId,
          [initial.requestId]: initial,
        },
      }));
    },
    applyCliEvent: (ev) => {
      const current = get().byRequestId[ev.requestId];
      if (!current) return false;

      if (ev.kind === "delta" && ev.text) {
        const nextText = current.text + ev.text;
        set((state) => {
          const latest = state.byRequestId[ev.requestId];
          if (!latest) return state;
          return {
            byRequestId: {
              ...state.byRequestId,
              [ev.requestId]: { ...latest, text: nextText },
            },
          };
        });
        return true;
      }

      if (ev.kind === "thinking" && ev.text) {
        const nextThinking = appendBoundedThinking(current.thinkingText, ev.text);
        if (nextThinking === current.thinkingText) return true;
        set((state) => {
          const latest = state.byRequestId[ev.requestId];
          if (!latest) return state;
          return {
            byRequestId: {
              ...state.byRequestId,
              [ev.requestId]: { ...latest, thinkingText: nextThinking },
            },
          };
        });
        return true;
      }

      if (ev.kind === "done" && ev.text) {
        const finalText = ev.text;
        set((state) => {
          const latest = state.byRequestId[ev.requestId];
          if (!latest) return state;
          return {
            byRequestId: {
              ...state.byRequestId,
              [ev.requestId]: { ...latest, text: finalText },
            },
          };
        });
        return true;
      }

      if (ev.kind === "tool" && ev.toolName) {
        if (current.toolsUsed.includes(ev.toolName)) return true;
        const nextTools = [...current.toolsUsed.slice(-(MAX_LIVE_TOOLS - 1)), ev.toolName];
        set((state) => {
          const latest = state.byRequestId[ev.requestId];
          if (!latest) return state;
          return {
            byRequestId: {
              ...state.byRequestId,
              [ev.requestId]: { ...latest, toolsUsed: nextTools },
            },
          };
        });
        return true;
      }

      return true;
    },
    finishTurn: (requestId) => {
      const current = get().byRequestId[requestId] ?? null;
      if (!current) return null;
      set((state) => {
        if (!(requestId in state.byRequestId)) return state;
        const next = { ...state.byRequestId };
        delete next[requestId];
        return { byRequestId: next };
      });
      return current;
    },
    clearAll: () => {
      set({ byRequestId: {} });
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
): LiveTurnStream | null {
  return useStore(store, (state) => {
    for (const turn of Object.values(state.byRequestId)) {
      if (turn.repoKey === repoKey && turn.sessionId === sessionId) {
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
