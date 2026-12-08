import { invoke } from "../../../platform/desktop-invoke";
import type { CompareWorktreeDiffEntry, WorktreeBootstrapSummary } from "../../../platform/agent-cli-driver";
import {
  deleteWorkspaceRecord,
  isDesktopRecordStoreAvailable,
  listWorkspaceRecords,
  upsertWorkspaceRecord,
} from "../../../platform/workspace-records";
import { generateAgentRecordId } from "../../code-view/agents/agent-storage";
import type {
  AgentAvatarPortraitId,
  AgentNativeTool,
  AgentReasoningEffort,
} from "../../code-view/agents/agent-types";
import type { ResolvedAgentRuntime } from "../model-picker/engine-capabilities";

export const COMPARE_RUN_MIN_CANDIDATES = 2;
export const COMPARE_RUN_MAX_CANDIDATES = 3;

export interface CompareAgentOption {
  id: string;
  label: string;
  portraitId: AgentAvatarPortraitId;
  runtime: ResolvedAgentRuntime;
}

export interface CompareCandidateSlot {
  id: string;
  label: string;
  tool: AgentNativeTool;
  model: string | null;
  reasoningEffort?: AgentReasoningEffort;
  sessionId: string;
  agentId?: string;
  worktreePath: string;
  worktreeName: string;
  branch: string | null;
  bootstrap?: WorktreeBootstrapSummary | null;
  cleaned?: boolean;
  lastDiff?: Pick<CompareWorktreeDiffEntry, "changedFiles" | "additions" | "deletions" | "headCommit" | "commitsAhead">;
}

export interface CompareRunRecord {
  id: string;
  repoKey: string;
  prompt: string;
  baseCommitSha: string;
  baseBranch: string | null;
  candidates: CompareCandidateSlot[];
  selectedWinnerId: string | null;
  createdAt: string;
  updatedAt: string;
}

const memoryCompareRuns = new Map<string, Map<string, CompareRunRecord>>();

export function resetInMemoryCompareRunsForTests(): void {
  memoryCompareRuns.clear();
}

export function sanitizeCompareSlugSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return cleaned || fallback;
}

export function buildCompareRunSlug(nowMs = Date.now()): string {
  const ts = nowMs.toString(36).slice(-6);
  const rand = Math.random().toString(36).slice(2, 5);
  return sanitizeCompareSlugSegment(`${ts}-${rand}`, "run");
}

export function buildCompareBranchSuffix(
  candidate: Pick<CompareCandidateSlot, "label" | "tool">,
  index: number,
): string {
  const base = sanitizeCompareSlugSegment(candidate.label || candidate.tool, `opt-${index + 1}`);
  return `${index + 1}-${base}`.slice(0, 28);
}

export function buildCompareCandidateSessionId(runId: string, candidateId: string): string {
  return `cmp-${sanitizeCompareSlugSegment(runId, "run")}-${sanitizeCompareSlugSegment(candidateId, "cand")}`;
}

export function createCompareRunId(): string {
  return generateAgentRecordId("cmp");
}

function parseCompareRecord(payload: string): CompareRunRecord[] {
  try {
    const run = JSON.parse(payload) as CompareRunRecord;
    if (typeof run?.id === "string" && typeof run.repoKey === "string" && Array.isArray(run.candidates)) return [run];
  } catch { /* Ignore malformed historical records. */ }
  return [];
}

export async function listLinkedCompareRuns(projectRoot: string, repoKey: string): Promise<CompareRunRecord[]> {
  const payloads = await invoke<string[]>("list_linked_comparisons", { projectRoot, repoKey });
  return payloads.flatMap(parseCompareRecord);
}

export async function listCompareRuns(repoKey: string): Promise<CompareRunRecord[]> {
  if (!repoKey) return [];
  if (!isDesktopRecordStoreAvailable()) {
    const map = memoryCompareRuns.get(repoKey);
    if (!map) return [];
    return [...map.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  const records = await listWorkspaceRecords("agent_compare_run", repoKey);
  const parsed = records.flatMap(record => parseCompareRecord(record.payloadJson));
  return parsed.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function saveCompareRun(run: CompareRunRecord): Promise<CompareRunRecord> {
  const next: CompareRunRecord = {
    ...run,
    updatedAt: new Date().toISOString(),
  };
  if (!isDesktopRecordStoreAvailable()) {
    let map = memoryCompareRuns.get(next.repoKey);
    if (!map) {
      map = new Map();
      memoryCompareRuns.set(next.repoKey, map);
    }
    map.set(next.id, next);
    return next;
  }
  await upsertWorkspaceRecord({
    entityType: "agent_compare_run",
    scopeKey: next.repoKey,
    recordKey: next.id,
    payloadJson: JSON.stringify(next),
  });
  return next;
}

export async function deleteCompareRun(repoKey: string, runId: string): Promise<void> {
  if (!repoKey || !runId) return;
  if (!isDesktopRecordStoreAvailable()) {
    memoryCompareRuns.get(repoKey)?.delete(runId);
    return;
  }
  await deleteWorkspaceRecord("agent_compare_run", repoKey, runId);
}
