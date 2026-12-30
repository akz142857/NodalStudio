import { createStore, useStore, type StoreApi } from "zustand";
import type { Receipt } from "./agent-handoff";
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
  worktreePath?: string | null;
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

export interface AgentPresenceReviewItem {
  runId: string;
  roleId: string;
  roleLabel: string;
  worktreePath: string;
  changedCount: number;
  summary: string;
}

export interface AgentPipelineAttention {
  taskId: string;
  title: string;
  reasons: { kind: "planApproval" | "stepApproval" | "question" | "interrupted" | "blocked" | "rework"; detail?: string }[];
}

export interface AgentPipelinePresence {
  repoKey: string;
  runningCount: number;
  attention: AgentPipelineAttention[];
  decisionIds: readonly string[];
  worktrees: ReadonlyMap<string, { taskId: string; title: string; expectedChanges: boolean }>;
}

export interface AgentPresenceActions {
  focusAgent?: (roleId: string) => void;
  cancelTurn?: (requestId: string) => void;
  resolveDecision?: (decisionId: string, approved: boolean, answer?: string) => void;
  dispatchQuickPrompt?: (input: {
    roleId: string;
    originRepoKey?: string;
    prompt: string;
    switchToAgents: boolean;
    onDispatchStatus: (state: Receipt["state"]) => void;
  }) => void;
  createNewAgent?: () => void;
  openRunDiff?: (item: AgentPresenceReviewItem) => void;
  openPipeline?: (taskId?: string) => void;
}

export interface AgentPresenceSnapshot {
  members: AgentPresenceMember[];
  pendingDecisions: AgentPresencePendingDecision[];
  reviewItems?: AgentPresenceReviewItem[];
  activeRoleId: string | null;
  runningCount: number;
  pendingDecisionCount: number;
  unreadCount: number;
  errorCount: number;
  interruptedPlanCount?: number;
  pipeline?: AgentPipelinePresence | null;
}

export interface AgentPresenceState extends AgentPresenceSnapshot {
  actions: AgentPresenceActions;
  setSnapshot: (snapshot: AgentPresenceSnapshot) => void;
  setActions: (actions: AgentPresenceActions) => void;
}

export type AgentPresenceStore = StoreApi<AgentPresenceState>;

const STATUS_PRIORITY: Record<AgentPresenceStatus, number> = {
  needs_attention: 0,
  error: 1,
  running: 2,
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
  reviewItems: [],
  activeRoleId: null,
  runningCount: 0,
  pendingDecisionCount: 0,
  unreadCount: 0,
  errorCount: 0,
  interruptedPlanCount: 0,
  pipeline: null,
};

export function createAgentPresenceStore(): AgentPresenceStore {
  return createStore<AgentPresenceState>()((set) => ({
    ...INITIAL_SNAPSHOT,
    actions: {},
    setSnapshot: (snapshot) => set({ ...INITIAL_SNAPSHOT, ...snapshot }),
    setActions: (actions) => set({ actions }),
  }));
}

export function useAgentPresence<T>(
  store: AgentPresenceStore,
  selector: (state: AgentPresenceState) => T,
): T {
  return useStore(store, selector);
}
