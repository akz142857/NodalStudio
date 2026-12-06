import { createStore, useStore, type StoreApi } from "zustand";
import type {
  AgentAvatarPortraitId,
  AgentNativeTool,
} from "../code-view/agents/agent-types";

export type AgentPresenceStatus =
  | "needs_attention"
  | "running"
  | "error"
  | "unread"
  | "idle";

export interface AgentPresenceMember {
  id: string;
  repoKey: string;
  label: string;
  portraitId: AgentAvatarPortraitId;
  isLead: boolean;
  pinned: boolean;
  tool: AgentNativeTool;
  toolLabel: string;
  modelLabel: string | null;
  effortLabel: string | null;
  fastMode: boolean;
  status: AgentPresenceStatus;
  statusSnippet: string | null;
  activeRequestId: string | null;
}

export interface AgentPresencePendingDecision {
  decisionId: string;
  repoKey: string;
  kind: "plan_approval" | "human_question";
  roleId: string;
  roleLabel: string;
  portraitId: AgentAvatarPortraitId;
  question: string;
  options: string[];
}

export interface AgentPresenceActions {
  focusAgent?: (roleId: string) => void;
  cancelTurn?: (requestId: string) => void;
  resolveDecision?: (decisionId: string, approved: boolean, answer?: string) => void;
  dispatchQuickPrompt?: (input: {
    roleId: string;
    prompt: string;
    switchToAgents: boolean;
  }) => void;
  createNewAgent?: () => void;
}

export interface AgentPresenceSnapshot {
  members: AgentPresenceMember[];
  pendingDecisions: AgentPresencePendingDecision[];
  activeRoleId: string | null;
  runningCount: number;
  pendingDecisionCount: number;
  unreadCount: number;
  errorCount: number;
  interruptedPlanCount?: number;
  hygieneWarningCount?: number;
}

export interface AgentPresenceState extends AgentPresenceSnapshot {
  actions: AgentPresenceActions;
  setSnapshot: (snapshot: AgentPresenceSnapshot) => void;
  setActions: (actions: AgentPresenceActions) => void;
}

export type AgentPresenceStore = StoreApi<AgentPresenceState>;

const STATUS_PRIORITY: Record<AgentPresenceStatus, number> = {
  needs_attention: 0,
  running: 1,
  error: 2,
  unread: 3,
  idle: 4,
};

export function sortPresenceMembers(
  members: readonly AgentPresenceMember[],
): AgentPresenceMember[] {
  return [...members].sort((a, b) => {
    const statusDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    if (statusDiff !== 0) return statusDiff;
    if (a.isLead !== b.isLead) return a.isLead ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return 0;
  });
}

const INITIAL_SNAPSHOT: AgentPresenceSnapshot = {
  members: [],
  pendingDecisions: [],
  activeRoleId: null,
  runningCount: 0,
  pendingDecisionCount: 0,
  unreadCount: 0,
  errorCount: 0,
  interruptedPlanCount: 0,
  hygieneWarningCount: 0,
};

export function createAgentPresenceStore(): AgentPresenceStore {
  return createStore<AgentPresenceState>()((set) => ({
    ...INITIAL_SNAPSHOT,
    actions: {},
    setSnapshot: (snapshot) => set(snapshot),
    setActions: (actions) => set({ actions }),
  }));
}

export function useAgentPresence<T>(
  store: AgentPresenceStore,
  selector: (state: AgentPresenceState) => T,
): T {
  return useStore(store, selector);
}
