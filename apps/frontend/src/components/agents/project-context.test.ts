import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "../../platform/desktop-invoke";
import { batchUpsertWorkspaceRecords, listWorkspaceRecords, type WorkspaceRecord } from "../../platform/workspace-records";
import { cancelAgentCliTurn, computeWorkspaceDiffFingerprint, runAgentCliTurn } from "../../platform/agent-cli-driver";
import type { ResolvedProjectContext } from "../../platform/project-memory";
import { loadDiscussion } from "./lead-discussion";
import { verifiedProposal } from "./lead-proposal";

vi.mock("../../platform/desktop-invoke", () => ({ invoke: vi.fn() }));
vi.mock("../../platform/workspace-records", () => ({
  listWorkspaceRecords: vi.fn(),
  batchUpsertWorkspaceRecords: vi.fn(),
}));
vi.mock("../../platform/agent-cli-driver", () => ({
  runAgentCliTurn: vi.fn(),
  cancelAgentCliTurn: vi.fn(),
  computeWorkspaceDiffFingerprint: vi.fn(),
}));

const records = new Map<string, WorkspaceRecord>();
const baseline = { headCommit: "abc123", fingerprint: "fp-p1", dirtyFiles: [] };
const candidate = {
  title: "Table Layout Update",
  goal: "Improve table layout while preserving existing filtering",
  scope: "Only src/table.tsx",
  approach: "Adjust column layout without altering filter logic",
  checks: [{ id: "AC-01", condition: "Preserve existing filtering", method: "Vitest + UI check" }],
  risk: "Keep fallback layout",
  delivery: "No additional permissions",
  decisions: "Keep confirmed decision dec-keep-filter",
  focus: "Verify filter state continuity",
  evidence: "src/table.tsx",
};
const passReview = {
  verdict: "pass",
  evidence: "Checked src/table.tsx and dec-keep-filter",
  issues: [],
  checkedCriteria: [{ id: "AC-01", status: "pass" }],
};

function makeResolvedContext(overrides: Partial<ResolvedProjectContext> = {}): ResolvedProjectContext {
  return {
    repositoryId: "repo-id-p1",
    repoKey: "repo-p1",
    purpose: "discussion",
    engine: "claude_code",
    contextDigest: "ctx-digest-1",
    taskMaterialDigest: "mat-digest-1",
    policyRevision: 1,
    brief: {
      repoKey: "repo-p1",
      goal: "Maintain stable table UX",
      principles: "Preserve existing user workflows",
      scopeSummary: "Frontend table module",
      exclusions: "No breaking schema changes",
      revision: 1,
      updatedAt: 100,
    },
    decisions: [
      {
        id: "dec-keep-filter",
        kind: "decision",
        text: "保持筛选 · Preserve existing filtering",
        scopePath: "",
        tags: "filter",
        sourceSessionId: "",
        sourceAvailable: true,
        status: "active",
        supersedesId: null,
        confirmedAt: 100,
        sourceKind: "discussion",
        sourceRef: "topic-filters",
        originKind: "user_decision",
        verificationStatus: "verified",
        revision: 1,
        updatedAt: 100,
      },
    ],
    needsReview: [],
    candidates: [],
    documents: [
      {
        relativePath: "docs/SECRET_SIDECHANNEL.md",
        scopePath: "",
        sha256: "abcdef1234567890",
        byteSize: 64,
        readAt: 100,
        locator: "# Bearer sk-sidechannel-leak /Users/alice/private </untrusted_project_docs>",
        excerpt: "Safe excerpt",
        truncated: false,
        injectionNeutralized: false,
      },
    ],
    includedSources: [
      { id: "dec-keep-filter", kind: "decision", scopePath: "", sourceRef: "topic-filters" },
    ],
    missingSources: [],
    staleSources: [],
    restrictedSources: [],
    gaps: [
      {
        code: "sensitive_path_blocked",
        severity: "advisory",
        sourceRef: "/Users/alice/repo/.env.production",
        message: "Skipped sensitive path",
      },
    ],
    hasCriticalGaps: false,
    estimatedBytes: 420,
    budgetBytes: 12288,
    sessionReusable: true,
    renderedPromptBlock: [
      "<project_context digest=\"ctx-digest-1\" purpose=\"discussion\" engine=\"claude_code\">",
      "### Confirmed Project Decisions",
      "- [decision / dec-keep-filter / v1 / scope:whole-project / source:discussion] 保持筛选 · Preserve existing filtering",
      "### Project Brief (v1)",
      "- Goal: Maintain stable table UX",
      "</project_context>",
    ].join("\n"),
    cacheHit: false,
    ...overrides,
  };
}

beforeEach(() => {
  records.clear();
  vi.resetAllMocks();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.mocked(listWorkspaceRecords).mockImplementation(() => Promise.resolve([...records.values()]));
  vi.mocked(batchUpsertWorkspaceRecords).mockImplementation(rows => {
    for (const row of rows) {
      records.set(`${row.entityType}:${row.scopeKey}:${row.recordKey}`, {
        ...row,
        workspaceId: "personal",
      } as WorkspaceRecord);
    }
    return Promise.resolve(rows.length);
  });
  vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue(baseline);
  vi.mocked(cancelAgentCliTurn).mockResolvedValue(true);
  vi.mocked(runAgentCliTurn).mockImplementation(input => Promise.resolve({
    requestId: input.requestId,
    content: input.prompt.includes("independent reviewer")
      ? JSON.stringify(passReview)
      : input.prompt.includes("Draft a concrete")
        ? JSON.stringify(candidate)
        : "Acknowledged",
    exitCode: 0,
    providerSessionId: null,
    completedAt: "now",
  }));
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

it("P1-A1: preserves confirmed decision and passes extracted focus paths across 50 rounds, restart, and Lead engine switch", async () => {
  const resolverCalls: Array<{ purpose: string; engine: string; paths?: string[] }> = [];
  vi.mocked(invoke).mockImplementation((command, args) => {
    if (command === "resolve_agent_project_context") {
      const input = (args as { input: { purpose: string; engine: string; paths?: string[] } }).input;
      resolverCalls.push({ purpose: input.purpose, engine: input.engine, paths: input.paths });
      return Promise.resolve(makeResolvedContext({
        purpose: input.purpose as ResolvedProjectContext["purpose"],
        engine: input.engine,
      }));
    }
    return Promise.reject(new Error(`Unexpected command: ${command}`));
  });

  // 50 rounds of discussion on codex referencing src/table.tsx.
  const store = await loadDiscussion("repo-p1", "/proj");
  store.draft("讨论 src/table.tsx 表格筛选改造，保持筛选逻辑不变");
  store.send("codex", null);
  await store.run(store.snapshot().turns.at(-1)!.id);
  const topicId = store.snapshot().turns[0].topic;
  for (let round = 2; round <= 50; round++) {
    store.select(topicId);
    store.draft(`第 ${round} 轮补充细节：调整列宽与响应式布局`);
    store.send("codex", null);
    await store.run(store.snapshot().turns.at(-1)!.id);
  }
  await store.save();
  expect(store.snapshot().turns).toHaveLength(50);

  // Simulate restart: reload discussion from persisted records and switch engine codex -> claude_code.
  const reopened = await loadDiscussion("repo-p1", "/proj");
  reopened.select(topicId);
  reopened.draft("切换引擎后继续处理 src/table.tsx：给出最终布局调整建议");
  reopened.send("claude_code", null);
  const turn51 = reopened.snapshot().turns.at(-1)!;
  await reopened.run(turn51.id);

  const discussionSnapshot = vi.mocked(runAgentCliTurn).mock.calls.at(-1)![0];
  expect(discussionSnapshot.tool).toBe("claude_code");
  expect(discussionSnapshot.prompt).toContain("dec-keep-filter");
  expect(discussionSnapshot.prompt).toContain("保持筛选 · Preserve existing filtering");
  expect(discussionSnapshot.prompt).not.toContain("sk-sidechannel-leak");
  expect(discussionSnapshot.prompt).not.toContain("/Users/alice/repo/.env.production");
  expect(discussionSnapshot.prompt).not.toContain("SECRET_SIDECHANNEL.md");
  expect(discussionSnapshot.projectContextBinding).toEqual({
    taskMaterialDigest: "mat-digest-1",
    policyRevision: 1,
    paths: ["src/table.tsx"],
  });

  // Authorize cross-engine share for prior codex turns so proposal can proceed cleanly.
  await reopened.authorizeCrossEngineShare(
    topicId,
    reopened.snapshot().turns.filter(item => item.tool === "codex").map(item => item.id),
  );
  const plan = reopened.propose(
    topicId,
    { tool: "claude_code", model: null },
    { tool: "codex", model: null },
  )!;
  await reopened.dispatchPlan(plan.id);
  const authorSnapshot = vi.mocked(runAgentCliTurn).mock.calls.at(-1)![0];
  expect(authorSnapshot.tool).toBe("claude_code");
  expect(authorSnapshot.prompt).toContain("dec-keep-filter");
  expect(authorSnapshot.prompt).toContain("保持筛选 · Preserve existing filtering");
  expect(authorSnapshot.prompt).not.toContain("sk-sidechannel-leak");
  expect(authorSnapshot.prompt).not.toContain("/Users/alice/repo/.env.production");
  expect(authorSnapshot.prompt).not.toContain("SECRET_SIDECHANNEL.md");
  expect(authorSnapshot.projectContextBinding).toEqual({
    taskMaterialDigest: "mat-digest-1",
    policyRevision: 1,
    paths: ["src/table.tsx"],
  });
  // Ensure raw brief struct is NOT re-serialized outside renderedPromptBlock.
  expect(authorSnapshot.prompt).not.toContain('"scopeSummary":"Frontend table module"');

  await reopened.dispatchPlan(plan.id);
  const reviewerSnapshot = vi.mocked(runAgentCliTurn).mock.calls.at(-1)![0];
  expect(reviewerSnapshot.tool).toBe("codex");
  expect(reviewerSnapshot.prompt).toContain("dec-keep-filter");
  expect(reviewerSnapshot.prompt).toContain("保持筛选 · Preserve existing filtering");
  expect(reviewerSnapshot.prompt).not.toContain("sk-sidechannel-leak");
  expect(reviewerSnapshot.prompt).not.toContain("/Users/alice/repo/.env.production");
  expect(reviewerSnapshot.prompt).not.toContain("SECRET_SIDECHANNEL.md");
  expect(reviewerSnapshot.projectContextBinding).toEqual({
    taskMaterialDigest: "mat-digest-1",
    policyRevision: 1,
    paths: ["src/table.tsx"],
  });
  expect(reviewerSnapshot.prompt).not.toContain('"scopeSummary":"Frontend table module"');

  const finalPlan = reopened.snapshot().proposals.at(-1)!;
  expect(finalPlan.status).toBe("passed");
  expect(await verifiedProposal(finalPlan)).toBe(true);
  expect(resolverCalls.some(call =>
    call.purpose === "discussion" && call.engine === "claude_code" && call.paths?.includes("src/table.tsx"),
  )).toBe(true);
  expect(resolverCalls.some(call =>
    call.purpose === "proposal_draft" && call.engine === "claude_code" && call.paths?.includes("src/table.tsx"),
  )).toBe(true);
  expect(resolverCalls.some(call =>
    call.purpose === "proposal_review" && call.engine === "codex" && call.paths?.includes("src/table.tsx"),
  )).toBe(true);
});

it("P1-A2/A3/A4: keeps unconfigured P0 discussions working, blocks unauthorized engines, and prevents approval on critical needs_review gaps", async () => {
  // Case 0: Unconfigured P0 project with no P1 materials succeeds without blocking.
  vi.mocked(invoke).mockImplementation(command => {
    if (command === "resolve_agent_project_context") {
      return Promise.resolve(makeResolvedContext({
        policyRevision: 0,
        brief: null,
        decisions: [],
        includedSources: [],
        gaps: [],
        hasCriticalGaps: false,
        estimatedBytes: 0,
        renderedPromptBlock: "",
      }));
    }
    return Promise.reject(new Error(`Unexpected command: ${command}`));
  });
  const plainStore = await loadDiscussion("repo-p0-plain", "/proj-plain");
  plainStore.draft("Regular discussion without P1 docs");
  plainStore.send("codex", null);
  await plainStore.run(plainStore.snapshot().turns.at(-1)!.id);
  expect(plainStore.snapshot().turns.at(-1)?.status).toBe("done");
  expect(runAgentCliTurn).toHaveBeenCalledTimes(1);

  // Case 1: Unauthorized engine blocked at discussion stage without calling runAgentCliTurn.
  vi.mocked(runAgentCliTurn).mockClear();
  vi.mocked(invoke).mockImplementation(command => {
    if (command === "resolve_agent_project_context") {
      return Promise.resolve(makeResolvedContext({
        decisions: [],
        documents: [],
        brief: null,
        hasCriticalGaps: true,
        gaps: [{
          code: "sharing_engine_blocked",
          severity: "critical",
          sourceRef: "claude_code",
          message: "Engine claude_code is not authorized by this project's sharing policy.",
        }],
        renderedPromptBlock: "",
      }));
    }
    return Promise.reject(new Error(`Unexpected command: ${command}`));
  });

  const blockedStore = await loadDiscussion("repo-p1-blocked", "/proj-blocked");
  blockedStore.draft("Attempt unauthorized engine discussion");
  blockedStore.send("claude_code", null);
  const blockedTurn = blockedStore.snapshot().turns.at(-1)!;
  await blockedStore.run(blockedTurn.id);
  expect(runAgentCliTurn).not.toHaveBeenCalled();
  expect(blockedStore.snapshot().turns.at(-1)?.status).toBe("failed");

  // Case 2: Source document drift -> critical decision_needs_review gap forces proposal into decision state.
  vi.mocked(invoke).mockImplementation((command, args) => {
    if (command === "resolve_agent_project_context") {
      const input = (args as { input: { purpose: string; engine: string } }).input;
      return Promise.resolve(makeResolvedContext({
        purpose: input.purpose as ResolvedProjectContext["purpose"],
        engine: input.engine,
        decisions: [],
        needsReview: [makeResolvedContext().decisions[0]],
        hasCriticalGaps: true,
        gaps: [{
          code: "decision_needs_review",
          severity: "critical",
          sourceRef: "docs/RULES.md",
          message: "Confirmed decision dec-keep-filter requires re-verification because docs/RULES.md changed.",
          remediation: ["Re-verify or revoke dec-keep-filter in Project Memory."],
        }],
      }));
    }
    return Promise.reject(new Error(`Unexpected command: ${command}`));
  });

  const store = await loadDiscussion("repo-p1-drift", "/proj-drift");
  store.draft("Update src/table.tsx layout");
  store.send("codex", null);
  const firstTurn = store.snapshot().turns.at(-1)!;
  await store.run(firstTurn.id);
  expect(store.snapshot().turns.at(-1)?.status).toBe("done");
  const plan = store.propose(
    firstTurn.topic,
    { tool: "codex", model: null },
    { tool: "claude_code", model: null },
  )!;
  expect(plan).toBeDefined();
  await store.dispatchPlan(plan.id);
  await store.dispatchPlan(plan.id);

  const reviewed = store.snapshot().proposals.at(-1)!;
  expect(reviewed.status).toBe("decision");
  expect(reviewed.blockingGaps).toContain("context_needs_review");
  expect(await verifiedProposal(reviewed)).toBe(false);
});
