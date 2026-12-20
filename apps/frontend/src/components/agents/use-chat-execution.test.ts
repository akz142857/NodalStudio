import { createElement, type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import { computeWorkspaceDiffFingerprint, runAgentCliTurn } from "../../platform/agent-cli-driver";
import { execution } from "../../platform/lead-execution";
import { batchUpsertWorkspaceRecords, listWorkspaceRecords, type WorkspaceRecord } from "../../platform/workspace-records";
import type { ProjectPipeline } from "../../platform/agent-pipeline";
import { LeadExecution, type Project } from "./lead-execution-context";
import { loadDiscussion } from "./lead-discussion";
import { clearLocalRequirementSnapshots, getLocalRequirementSnapshot, proposalDigest, type Proposal } from "./lead-proposal";
import { useChatExecution } from "./use-chat-execution";
import { buildChatTerms, hasOverlappingApproval, type PendingChatConfirmation } from "./useLeadIntent";

vi.mock("../../platform/workspace-records", () => ({
  listWorkspaceRecords: vi.fn(),
  batchUpsertWorkspaceRecords: vi.fn(),
}));
vi.mock("../../platform/agent-cli-driver", () => ({
  runAgentCliTurn: vi.fn(),
  cancelAgentCliTurn: vi.fn(),
  computeWorkspaceDiffFingerprint: vi.fn(),
}));
vi.mock("../../platform/lead-execution", () => ({
  execution: vi.fn(),
}));

const db = new Map<string, WorkspaceRecord>();
const previewMock = vi.fn();
const reviewMock = vi.fn();
const confirmMock = vi.fn();
const saveIntentMock = vi.fn();
const listIntentsMock = vi.fn();
const cancelIntentMock = vi.fn();
const freezeMock = vi.fn();

const sampleCandidate = {
  title: "CSV export",
  goal: "Fix CSV quoting",
  scope: "Only exporter",
  approach: "Escape quotes",
  evidence: "exporter.ts",
  checks: [{ id: "AC-01", condition: "Quoted commas preserved", method: "Unit test" }],
  risk: "Low",
  delivery: "No commit",
  decisions: "Keep API",
  focus: "Edge cases",
};

function makeProject(overrides: Partial<Project> = {}): Project {
  const pipeline: ProjectPipeline = {
    plans: [],
    runs: [],
    events: [],
    limits: { project: 2, codex: 2, claude_code: 1, antigravity: 1 },
    policy: { revision: 1, rollout: "observe", autonomy: "L3" },
    leadRequests: [],
  };
  return {
    root: "/repo",
    repo: "alpha",
    level: "L3",
    pipeline,
    tasks: new Map(),
    approvals: new Set(),
    availableEngines: ["codex", "claude_code", "antigravity"],
    current: () => true,
    refresh: vi.fn(),
    open: vi.fn(),
    retry: vi.fn(),
    errors: {},
    ...overrides,
  };
}

function makeWrapper(project: Project) {
  return function Wrapper({ children }: { children: ReactNode }) {
    const i18n = useI18n("zhCn");
    return createElement(I18nProvider, {
      value: i18n,
      children: createElement(LeadExecution.Provider, { value: project, children }),
    });
  };
}

beforeEach(() => {
  db.clear();
  vi.resetAllMocks();
  vi.mocked(listWorkspaceRecords).mockImplementation(() => Promise.resolve([...db.values()]));
  vi.mocked(batchUpsertWorkspaceRecords).mockImplementation(rows => {
    for (const row of rows) db.set(row.scopeKey + row.recordKey, { ...row, workspaceId: "personal" } as WorkspaceRecord);
    return Promise.resolve(rows.length);
  });
  vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({
    headCommit: "abc1234",
    fingerprint: "fp-base",
    dirtyFiles: [],
  });
  previewMock.mockResolvedValue({ ticket: null, files: null });
  reviewMock.mockResolvedValue({ ticket: "ticket-1", files: null });
  confirmMock.mockResolvedValue({ taskId: "lead-task-1" });
  saveIntentMock.mockResolvedValue(undefined);
  listIntentsMock.mockResolvedValue([]);
  cancelIntentMock.mockResolvedValue({ revoked: 1 });
  freezeMock.mockResolvedValue(undefined);
  vi.mocked(execution).mockReturnValue({
    preview: previewMock,
    review: reviewMock,
    confirm: confirmMock,
    saveRequirementSnapshot: vi.fn().mockResolvedValue(undefined),
    saveIntent: saveIntentMock,
    listIntents: listIntentsMock,
    cancelIntent: cancelIntentMock,
    start: vi.fn(),
    finish: vi.fn(),
    freeze: freezeMock,
  });
});

describe("useLeadIntent helpers", () => {
  it("builds ChatTerms with collaboration, budget, requestId, requirementDigest, evidenceSpan, and previous", () => {
    const project = makeProject();
    const plan: Proposal = {
      id: "11111111-1111-4111-8111-111111111111",
      topic: "22222222-2222-4222-8222-222222222222",
      revision: 1,
      round: 0,
      author: { tool: "codex", model: null },
      reviewer: { tool: "claude_code", model: null },
      request: "33333333-3333-4333-8333-333333333333",
      reviewRequest: "44444444-4444-4444-8444-444444444444",
      sources: ["55555555-5555-4555-8555-555555555555"],
      created: 1,
      status: "passed",
      digest: "digest-abc",
      requirementDigest: "req-digest-xyz",
    };
    const terms = buildChatTerms({
      turnId: "66666666-6666-4666-8666-666666666666",
      plan,
      project,
      policy: 1,
      standalone: false,
      previous: "77777777-7777-4777-8777-777777777777",
      requestId: "req-1",
      collaboration: {
        developer: { engine: "codex", model: null },
        reviewer: { engine: "claude_code", model: null },
      },
      budget: 2,
      evidenceSpan: { startByte: 0, endByte: 12 },
    });
    expect(terms).toMatchObject({
      chat: "66666666-6666-4666-8666-666666666666",
      digest: "digest-abc",
      requirementDigest: "req-digest-xyz",
      previous: "77777777-7777-4777-8777-777777777777",
      requestId: "req-1",
      budget: 2,
      evidenceSpan: { startByte: 0, endByte: 12 },
    });
    expect(terms.collaboration?.reviewer.engine).toBe("claude_code");
  });

  it("deduplicates confirmation cards when an approval is already active for the topic task", () => {
    const topic = "22222222-2222-4222-8222-222222222222";
    const project = makeProject({
      approvals: new Set(["lead-task-1"]),
      pipeline: {
        plans: [],
        runs: [],
        events: [],
        limits: { project: 2, codex: 2, claude_code: 1, antigravity: 1 },
        policy: { revision: 1, rollout: "observe", autonomy: "L3" },
        leadRequests: [{
          topic,
          proposal: "11111111-1111-4111-8111-111111111111",
          revision: 1,
          taskId: "lead-task-1",
          taskRevision: 1,
          state: "planning",
          plan: null,
          version: null,
        }],
      },
    });
    const pending = { topic } as PendingChatConfirmation;
    expect(hasOverlappingApproval(pending, project)).toBe(true);
    expect(hasOverlappingApproval(pending, makeProject())).toBe(false);
  });
});

describe("useChatExecution P0-02/P0-04 guards", () => {
  it("previews without issuing a ticket, stages desktop confirmation, and issues+confirms only on user click", async () => {
    const store = await loadDiscussion("alpha", "/repo");
    store.draft("由 Codex 实现，Claude 审查，最多返工 2 次，开始修复 CSV 导出");
    store.send("codex", null);
    const turn = store.snapshot().turns[0];

    vi.mocked(runAgentCliTurn).mockImplementation(input => {
      if (input.requestId === turn.id) {
        return Promise.resolve({
          requestId: input.requestId,
          content: JSON.stringify({
            request: turn.id,
            tool: "implement",
            evidence: "开始修复 CSV 导出",
            reply: "我会起草并复核方案后等待你确认。",
          }),
          exitCode: 0,
          providerSessionId: null,
          completedAt: "now",
        });
      }
      if (input.prompt.includes("independent reviewer")) {
        return Promise.resolve({
          requestId: input.requestId,
          content: JSON.stringify({
            verdict: "pass",
            evidence: "Checked exporter.ts",
            issues: [],
            checkedCriteria: [{ id: "AC-01", status: "pass" }],
          }),
          exitCode: 0,
          providerSessionId: null,
          completedAt: "now",
        });
      }
      return Promise.resolve({
        requestId: input.requestId,
        content: JSON.stringify(sampleCandidate),
        exitCode: 0,
        providerSessionId: null,
        completedAt: "now",
      });
    });

    const project = makeProject();
    const { result, rerender } = renderHook(
      () => useChatExecution(store, { tool: "codex", model: null }, ["codex", "claude_code"], true, {}),
      { wrapper: makeWrapper(project) },
    );

    await act(async () => {
      await result.current.run(turn);
    });
    const plan = store.snapshot().proposals[0];
    expect(plan).toBeDefined();

    // Draft + independent review
    await act(async () => {
      await store.dispatchPlan(plan.id, true);
      await store.dispatchPlan(plan.id, true);
    });
    const passed = store.snapshot().proposals[0];
    expect(passed.status).toBe("passed");
    expect(passed.requirementDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(await proposalDigest(passed)).toBe(passed.digest);

    // Trigger layout effect -> preview ONLY (NO ticket issued and NO confirm yet!)
    rerender();
    await waitFor(() => expect(previewMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.confirmationForTopic(turn.topic)).toBeDefined());

    expect(reviewMock).not.toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(saveIntentMock).toHaveBeenCalledWith(expect.objectContaining({
      topic: turn.topic,
      turnId: turn.id,
      state: "awaiting_confirmation",
    }));

    const staged = result.current.confirmationForTopic(turn.topic);
    expect(staged?.terms.collaboration).toEqual({
      developer: { engine: "codex", model: null },
      reviewer: { engine: "claude_code", model: null },
    });
    expect(staged?.terms.budget).toBe(2);
    expect(staged?.terms.evidenceSpan).toBeDefined();
    expect(staged?.terms.requirementDigest).toBe(passed.requirementDigest);

    // Explicit desktop confirmation click issues ticket with desktopConfirmed: true and redeems it once.
    await act(async () => {
      await result.current.confirmPending(turn.topic);
    });
    expect(reviewMock).toHaveBeenCalledTimes(1);
    expect(reviewMock.mock.calls[0][0]).toMatchObject({ desktopConfirmed: true, budget: 2 });
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(confirmMock.mock.calls[0][0]).toMatchObject({ desktopConfirmed: true, budget: 2 });
    expect(confirmMock.mock.calls[0][1]).toBe("ticket-1");
    expect(result.current.confirmationForTopic(turn.topic)).toBeUndefined();
  });

  it("cancels staged confirmation cleanly and revokes backend intent without issuing a ticket", async () => {
    const store = await loadDiscussion("alpha", "/repo");
    store.draft("由 Antigravity 开发，Codex 审查，最多返工 2 次");
    store.send("codex", null);
    const turn1 = store.snapshot().turns[0];
    vi.mocked(runAgentCliTurn).mockImplementationOnce(input => Promise.resolve({
      requestId: input.requestId,
      content: "好的，记录了团队与预算。",
      exitCode: 0,
      providerSessionId: null,
      completedAt: "now",
    }));
    await store.run(turn1.id);

    store.draft("开始执行");
    store.send("codex", null);
    const turn2 = store.snapshot().turns[1];
    vi.mocked(runAgentCliTurn).mockImplementation(input => {
      if (input.requestId === turn2.id) {
        return Promise.resolve({
          requestId: input.requestId,
          content: JSON.stringify({
            request: turn2.id,
            tool: "implement",
            evidence: "开始执行",
            reply: "将沿用刚才约定的团队配置起草方案。",
          }),
          exitCode: 0,
          providerSessionId: null,
          completedAt: "now",
        });
      }
      if (input.prompt.includes("independent reviewer")) {
        return Promise.resolve({
          requestId: input.requestId,
          content: JSON.stringify({
            verdict: "pass",
            evidence: "ok",
            issues: [],
            checkedCriteria: [{ id: "AC-01", status: "pass" }],
          }),
          exitCode: 0,
          providerSessionId: null,
          completedAt: "now",
        });
      }
      return Promise.resolve({
        requestId: input.requestId,
        content: JSON.stringify(sampleCandidate),
        exitCode: 0,
        providerSessionId: null,
        completedAt: "now",
      });
    });

    const project = makeProject();
    const { result, rerender } = renderHook(
      () => useChatExecution(store, { tool: "codex", model: null }, ["codex", "claude_code"], true, {}),
      { wrapper: makeWrapper(project) },
    );

    await act(async () => {
      await result.current.run(turn2);
    });
    const plan = store.snapshot().proposals[0];
    await act(async () => {
      await store.dispatchPlan(plan.id, true);
      await store.dispatchPlan(plan.id, true);
    });
    rerender();
    await waitFor(() => expect(result.current.confirmationForTopic(turn2.topic)).toBeDefined());

    // Multi-turn retention: Turn 2 "开始执行" carried forward Turn 1's Antigravity->Codex & budget 2!
    const staged = result.current.confirmationForTopic(turn2.topic);
    expect(staged?.terms.collaboration).toEqual({
      developer: { engine: "antigravity", model: null },
      reviewer: { engine: "codex", model: null },
    });
    expect(staged?.terms.budget).toBe(2);

    // Cancel awaits backend intent revocation and never issues a ticket.
    await act(async () => {
      await result.current.cancelConfirmation(turn2.topic);
    });
    expect(result.current.confirmationForTopic(turn2.topic)).toBeUndefined();
    expect(cancelIntentMock).toHaveBeenCalledTimes(1);
    expect(reviewMock).not.toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it("refuses to stage unpersisted card on saveIntent failure and preserves card on cancelIntent failure", async () => {
    const store = await loadDiscussion("alpha", "/repo");
    store.draft("开始修复 CSV 导出");
    store.send("codex", null);
    const turn = store.snapshot().turns[0];

    vi.mocked(runAgentCliTurn).mockImplementation(input => {
      if (input.requestId === turn.id) {
        return Promise.resolve({
          requestId: input.requestId,
          content: JSON.stringify({
            request: turn.id,
            tool: "implement",
            evidence: "开始修复 CSV 导出",
            reply: "起草方案。",
          }),
          exitCode: 0,
          providerSessionId: null,
          completedAt: "now",
        });
      }
      if (input.prompt.includes("independent reviewer")) {
        return Promise.resolve({
          requestId: input.requestId,
          content: JSON.stringify({
            verdict: "pass",
            evidence: "ok",
            issues: [],
            checkedCriteria: [{ id: "AC-01", status: "pass" }],
          }),
          exitCode: 0,
          providerSessionId: null,
          completedAt: "now",
        });
      }
      return Promise.resolve({
        requestId: input.requestId,
        content: JSON.stringify(sampleCandidate),
        exitCode: 0,
        providerSessionId: null,
        completedAt: "now",
      });
    });

    // 1. saveIntent failure MUST NOT stage a dangling unpersisted card.
    saveIntentMock.mockRejectedValueOnce(new Error("sqlite busy"));
    const project = makeProject();
    const { result, rerender } = renderHook(
      () => useChatExecution(store, { tool: "codex", model: null }, ["codex", "claude_code"], true, {}),
      { wrapper: makeWrapper(project) },
    );
    await act(async () => {
      await result.current.run(turn);
    });
    const plan = store.snapshot().proposals[0];
    await act(async () => {
      await store.dispatchPlan(plan.id, true);
      await store.dispatchPlan(plan.id, true);
    });
    rerender();
    await waitFor(() => expect(saveIntentMock).toHaveBeenCalledTimes(1));
    expect(result.current.confirmationForTopic(turn.topic)).toBeUndefined();

    // 2. Restored intent preserves original requestId & files and rejects policy drift on reload.
    const passed = store.snapshot().proposals[0];
    listIntentsMock.mockResolvedValueOnce([{
      id: "persisted-intent-1",
      repo: "alpha",
      topic: turn.topic,
      turnId: turn.id,
      proposalId: passed.id,
      state: "awaiting_confirmation",
      confirmationReasonsJson: JSON.stringify(["discussion_to_execution"]),
      evidenceStartByte: 0,
      evidenceEndByte: 12,
      collaborationJson: null,
      budget: 2,
      standalone: false,
      requestId: "original-req-id-999",
      level: "L3",
      policyRevision: 1,
      filesJson: JSON.stringify(["src/exporter.ts"]),
      requirementDigest: passed.requirementDigest ?? null,
      previousProposal: null,
      updatedAt: 100,
    }]);
    const restored = renderHook(
      () => useChatExecution(store, { tool: "codex", model: null }, ["codex", "claude_code"], true, {}),
      { wrapper: makeWrapper(project) },
    );
    await waitFor(() => expect(restored.result.current.confirmationForTopic(turn.topic)).toBeDefined());
    const card = restored.result.current.confirmationForTopic(turn.topic)!;
    expect(card.terms.requestId).toBe("original-req-id-999");
    expect(card.terms.intentId).toBe("persisted-intent-1");
    expect(card.files).toEqual(["src/exporter.ts"]);

    // 3. cancelIntent failure MUST keep the card visible rather than silently swallowing the error.
    cancelIntentMock.mockRejectedValueOnce(new Error("cancel failed"));
    await act(async () => {
      await restored.result.current.cancelConfirmation(turn.topic);
    });
    expect(restored.result.current.confirmationForTopic(turn.topic)).toBeDefined();
    expect(restored.result.current.confirmationForTopic(turn.topic)?.error).toBe("cancel_failed");

    // 4. Same-ID retry after transient confirm failure reuses the issued ticket without re-calling review,
    // rebuilds evicted local snapshots cleanly, and clears cached snapshot after confirmation succeeds.
    clearLocalRequirementSnapshots();
    reviewMock.mockClear();
    confirmMock.mockClear();
    confirmMock.mockRejectedValueOnce(new Error("network_timeout"));
    await act(async () => {
      await restored.result.current.confirmPending(turn.topic);
    });
    expect(reviewMock).toHaveBeenCalledTimes(1);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(restored.result.current.confirmationForTopic(turn.topic)?.issuedTicket).toBe("ticket-1");

    await act(async () => {
      await restored.result.current.confirmPending(turn.topic);
    });
    expect(reviewMock).toHaveBeenCalledTimes(1);
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(confirmMock.mock.calls[1][0]).toMatchObject({ requestId: "original-req-id-999", intentId: "persisted-intent-1" });
    expect(confirmMock.mock.calls[1][1]).toBe("ticket-1");
    expect(restored.result.current.confirmationForTopic(turn.topic)).toBeUndefined();
    expect(getLocalRequirementSnapshot(passed.id)).toBeUndefined();
  });

  it("rejects invalid reviewer assignment (Antigravity) without silently substituting or starting a proposal", async () => {
    const store = await loadDiscussion("alpha", "/repo");
    store.draft("Codex 实现，Antigravity 审查，立即开始实现");
    store.send("codex", null);
    const turn = store.snapshot().turns[0];

    vi.mocked(runAgentCliTurn).mockResolvedValueOnce({
      requestId: turn.id,
      content: JSON.stringify({
        request: turn.id,
        tool: "implement",
        evidence: "立即开始实现",
        reply: "准备按指定分工起草方案。",
      }),
      exitCode: 0,
      providerSessionId: null,
      completedAt: "now",
    });

    const project = makeProject();
    const { result } = renderHook(
      () => useChatExecution(store, { tool: "codex", model: null }, ["codex", "claude_code"], true, {}),
      { wrapper: makeWrapper(project) },
    );

    await act(async () => {
      await result.current.run(turn);
    });

    expect(store.snapshot().proposals).toHaveLength(0);
    expect(store.snapshot().turns[0].notice).toContain("Antigravity");
    expect(previewMock).not.toHaveBeenCalled();
    expect(reviewMock).not.toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();
  });
});
