import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AgentTaskRecord } from "./agents/agent-types";
import { CodeTaskAcceptance } from "./CodeTaskAcceptance";
import { getAgentPipelineHandoff, getAgentPipeline } from "../../platform/agent-pipeline";
vi.mock("../../platform", () => ({
  getPlatform: () => ({ getRuntimeInfo: () => Promise.resolve({ distribution: "community" }) }),
}));
vi.mock("../../platform/agent-pipeline", async (original) => ({
  ...(await original<typeof import("../../platform/agent-pipeline")>()),
  getAgentPipeline: vi.fn(),
  getAgentPipelineHandoff: vi.fn(),
  onAgentPipelineChange: vi.fn().mockResolvedValue(() => undefined),
}));

const task = {
  id: "t",
  repoKey: "repo",
  revision: 2,
  title: "Local task",
  goal: "Approved goal",
  acceptanceCriteria: "One\nTwo",
  stage: "plan",
  deviceWorktreePath: "/private/tmp/a",
} as AgentTaskRecord;
it("hides unrelated tasks, asks on ambiguity, and only opens a review for a numbered failure", async () => {
  const changed = { ...task, id: "wrong", title: "Other checkout", deviceWorktreePath: "/tmp/b" };
  const different = { ...task, id: "foreign", repoKey: "repo2" };
  const review = vi.fn();
  const client = new QueryClient();
  const view = (tasks: AgentTaskRecord[]) => (
    <QueryClientProvider client={client}>
      <CodeTaskAcceptance tasks={tasks} path="/tmp/a" repoKey="repo" projectPath="/tmp" onReview={review} />
    </QueryClientProvider>
  );
  const { rerender } = render(view([changed, different]));
  expect(screen.queryByText("Requirements and verification")).toBeNull();
  const other = { ...task, id: "t2", title: "Other task", goal: "Other goal" };
  rerender(view([task, changed, different, other]));
  expect(getAgentPipeline).not.toHaveBeenCalled();
  vi.mocked(getAgentPipeline).mockResolvedValue({
    limits: { project: 2, codex: 1, claude_code: 1, antigravity: 1 },
    events: [],
    plans: [{ planId: "p", repoKey: "repo", taskId: "t", planVersion: 1, worktreePath: "/tmp/a", paused: false }],
    runs: [
      {
        id: "r",
        state: "failed",
        planId: "p",
        planVersion: 1,
        stepId: "review",
        engine: "codex",
        writes: false,
        attempt: 1,
        decisionId: null,
        cancelRequested: false,
        updatedAtMs: 1,
        recoveredAtMs: null,
        resultJson: null,
      },
    ],
  });
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "p",
    planVersion: 1,
    repoKey: "repo",
    taskId: "t",
    taskRevision: 2,
    phase: "needs_changes",
    worktreePath: "/tmp/a",
    criteria: ["One", "Two"],
    localTestRequired: false,
    checkout: { headCommit: "h", fingerprint: "f", dirtyFiles: [] },
    branch: null,
    headSha: null,
    steps: [
      {
        stepId: "review",
        title: "Review",
        runId: "r",
        state: "failed",
        verdict: "REQUEST_CHANGES",
        artifactId: "report",
        detail: null,
        exitCode: null,
        review: { headCommit: "h", fingerprint: "f", passed: [], failed: [2] },
      },
    ],
  });
  fireEvent.click(screen.getByText("Requirements and verification"));
  const select = await screen.findByRole("combobox");
  expect(select).toHaveValue("");
  expect(screen.queryByText("Other checkout")).toBeNull();
  fireEvent.change(select, { target: { value: "t" } });
  fireEvent.click(await screen.findByText("Failed"));
  expect(screen.getByText("Not verified")).toBeVisible();
  expect(review).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Review in Agents" }));
  expect(review).toHaveBeenCalledWith({
    taskId: "t",
    repoKey: "repo",
    path: "/tmp/a",
    revision: 2,
    runId: "r",
    index: 2,
    headCommit: "h",
    fingerprint: "f",
  });
  rerender(view([{ ...task, revision: 3 }]));
  await waitFor(() => expect(screen.queryByText("Failed")).toBeNull());
  expect(await screen.findAllByText("Evidence out of date")).toHaveLength(2);
});
