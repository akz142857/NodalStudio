import type { WorktreeBootstrapSummary } from "../../../platform/agent-cli-driver";
import type { NativeAgentToolStatus } from "../../../platform/agent-tools";
import {
  deleteWorkspaceRecord,
  isDesktopRecordStoreAvailable,
  listWorkspaceRecords,
  upsertWorkspaceRecord,
} from "../../../platform/workspace-records";
import { generateAgentRecordId } from "../../code-view/agents/agent-storage";
import type { AgentNativeTool } from "../../code-view/agents/agent-types";

export const COMPARE_RUN_MIN_CANDIDATES = 2;
export const COMPARE_RUN_MAX_CANDIDATES = 3;

export const STREAMABLE_COMPARE_TOOLS: readonly AgentNativeTool[] = [
  "claude_code",
  "codex",
  "opencode",
];

export interface CompareDraftCandidate {
  id: string;
  label: string;
  tool: AgentNativeTool;
  model: string | null;
}

export interface CompareCandidateSlot {
  id: string;
  label: string;
  tool: AgentNativeTool;
  model: string | null;
  sessionId: string;
  worktreePath: string;
  worktreeName: string;
  branch: string | null;
  bootstrap?: WorktreeBootstrapSummary | null;
  cleaned?: boolean;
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

export function isStreamableCompareTool(tool: AgentNativeTool): boolean {
  return STREAMABLE_COMPARE_TOOLS.includes(tool);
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
  candidate: Pick<CompareDraftCandidate, "label" | "tool">,
  index: number,
): string {
  const base = sanitizeCompareSlugSegment(candidate.label || candidate.tool, `opt-${index + 1}`);
  return `${index + 1}-${base}`.slice(0, 28);
}

export function buildDefaultCompareCandidates(
  nativeTools: readonly NativeAgentToolStatus[],
  defaultTool: AgentNativeTool,
  toolLabels: Record<AgentNativeTool, string>,
): CompareDraftCandidate[] {
  const installedStreamable = nativeTools
    .filter((entry) => entry.available && isStreamableCompareTool(entry.id))
    .map((entry) => entry.id);

  const uniqueTools: AgentNativeTool[] = [];
  if (isStreamableCompareTool(defaultTool) && installedStreamable.includes(defaultTool)) {
    uniqueTools.push(defaultTool);
  }
  for (const tool of installedStreamable) {
    if (!uniqueTools.includes(tool)) {
      uniqueTools.push(tool);
    }
  }

  if (uniqueTools.length >= 2) {
    return uniqueTools.slice(0, 2).map((tool, idx) => ({
      id: `cand-${idx + 1}`,
      label: toolLabels[tool] ?? tool,
      tool,
      model: null,
    }));
  }

  const fallbackTool: AgentNativeTool = uniqueTools[0]
    ?? (isStreamableCompareTool(defaultTool) ? defaultTool : "claude_code");
  const baseLabel = toolLabels[fallbackTool] ?? fallbackTool;
  return [
    {
      id: "cand-1",
      label: `${baseLabel} A`,
      tool: fallbackTool,
      model: null,
    },
    {
      id: "cand-2",
      label: `${baseLabel} B`,
      tool: fallbackTool,
      model: null,
    },
  ];
}

export function buildCompareCandidateSessionId(runId: string, candidateId: string): string {
  return `cmp-${sanitizeCompareSlugSegment(runId, "run")}-${sanitizeCompareSlugSegment(candidateId, "cand")}`;
}

export function createCompareRunId(): string {
  return generateAgentRecordId("cmp");
}

export async function listCompareRuns(repoKey: string): Promise<CompareRunRecord[]> {
  if (!repoKey) return [];
  if (!isDesktopRecordStoreAvailable()) {
    const map = memoryCompareRuns.get(repoKey);
    if (!map) return [];
    return [...map.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  const records = await listWorkspaceRecords("agent_compare_run", repoKey);
  const parsed: CompareRunRecord[] = [];
  for (const record of records) {
    try {
      const item = JSON.parse(record.payloadJson) as CompareRunRecord;
      if (item && typeof item.id === "string" && Array.isArray(item.candidates)) {
        parsed.push(item);
      }
    } catch {
      // Ignore malformed rows.
    }
  }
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
