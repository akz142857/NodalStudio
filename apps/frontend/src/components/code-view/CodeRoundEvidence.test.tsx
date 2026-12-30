import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { getAgentPipeline, getAgentPipelineHandoff, type PipelineHandoff, type PipelineRun } from "../../platform/agent-pipeline";
import { listAgentRuns } from "./agents/agent-storage";
import type { AgentRunRecord, AgentTaskRecord } from "./agents/agent-types";
import { CodeRoundEvidence } from "./CodeRoundEvidence";

vi.mock("../../platform", () => ({
  getPlatform: () => ({ getRuntimeInfo: () => Promise.resolve({ distribution: "community" }) }),
}));
vi.mock("../../platform/agent-pipeline", async original => ({
  ...(await original<typeof import("../../platform/agent-pipeline")>()),
  getAgentPipeline: vi.fn(),
  getAgentPipelineHandoff: vi.fn(),
  onAgentPipelineChange: vi.fn().mockResolvedValue(() => undefined),
}));
vi.mock("./agents/agent-storage", () => ({ listAgentRuns: vi.fn() }));

const task = { id: "task", repoKey: "repo", revision: 4, deviceWorktreePath: "/tmp/project" } as AgentTaskRecord;
const props = { task, path: "/private/tmp/project", repoKey: "repo", projectPath: "/tmp",
  fingerprint: "diff2", head: "1234567" + "8".repeat(33), startedAt: 1234, runId: "agent-run" };
const plan = { repoKey: "repo", taskId: "task", planId: "plan", planVersion: 2, worktreePath: "/tmp/project", paused: false };
const run: PipelineRun = {
  planId: "plan", planVersion: 2, stepId: "project-tests", attempt: 2, state: "completed", id: "test-run",
  startedAtMs: 1235, updatedAtMs: 1250, engine: "local_test", writes: false, cancelRequested: false,
  decisionId: null, recoveredAtMs: null, resultJson: null,
};
const pipeline = { plans: [plan], runs: [run], events: [], limits: { project: 2, codex: 1, claude_code: 1, antigravity: 1 } };
const step = { stepId: run.stepId, title: "Test", state: run.state, artifactId: "test-artifact",
  exitCode: 0, runId: run.id, detail: null, verdict: null };
const evidence: PipelineHandoff = {
  ...plan, taskRevision: 4, localTestRequired: true, projectStatus: "passed", phase: "verified",
  checkout: { fingerprint: "diff2", headCommit: "1234567", dirtyFiles: ["a.ts"] },
  branch: null, headSha: null, criteria: [], steps: [step],
};

function show(override: Partial<React.ComponentProps<typeof CodeRoundEvidence>> = {}) {
  return render(<QueryClientProvider client={new QueryClient()}>
    <CodeRoundEvidence {...props} {...override} />
  </QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listAgentRuns).mockResolvedValue([]);
  vi.mocked(getAgentPipeline).mockResolvedValue(pipeline);
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(evidence);
});

it("only reports the current attempt of the linked task on this checkout", async () => {
  show();
  expect(await screen.findByText("Project tests passed · Attempt 2")).toBeVisible();
  expect(getAgentPipelineHandoff).toHaveBeenCalledWith("/tmp", "repo", "task");
});

it.each([
  { taskRevision: 3 }, { taskId: "foreign" }, { worktreePath: "/elsewhere" }, { planVersion: 1 },
  { checkout: { ...evidence.checkout, fingerprint: "old" } }, { checkout: { ...evidence.checkout, headCommit: "abcdefa" } },
  { steps: [{ ...step, runId: "previous-run" }] }, { phase: "stale" },
] satisfies Partial<PipelineHandoff>[])("rejects stale or mismatched proof %j", async change => {
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({ ...evidence, ...change });
  show();
  expect(await screen.findByText(/Evidence is out of date/)).toBeVisible();
  expect(screen.queryByText(/Project tests passed/)).toBeNull();
});

it("ignores tests that started before the round and unconfirmed attempts", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ ...pipeline, runs: [run, { ...run, id: "retry", attempt: 3, state: "running" }] });
  const view = show();
  expect(await screen.findByText(/Evidence is out of date/)).toBeVisible();
  view.unmount();
  vi.mocked(getAgentPipeline).mockResolvedValue(pipeline);
  show({ startedAt: 1236 });
  expect(await screen.findByText(/Evidence is out of date/)).toBeVisible();
});

it.each([null, 1])("requires an actual successful exit even with a passing handoff (exit %s)", async exitCode => {
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({ ...evidence, steps: [{ ...step, exitCode }] });
  show();
  expect(await screen.findByText(exitCode == null ? /No verified result/ : /Project tests failed/)).toBeVisible();
});

it("does not adopt task or command results from another checkout", async () => {
  vi.mocked(listAgentRuns).mockResolvedValue([{ id: props.runId, repoKey: "repo", worktreePath: "/tmp/project" } as AgentRunRecord]);
  show({ path: "/tmp/other" });
  fireEvent.click(screen.getByText("Recorded commands for this run"));
  expect(await screen.findByText(/No commands recorded/)).toBeVisible();
  expect(screen.getByText(/Evidence is out of date/)).toBeVisible();
});

it("shows the specific CLI turn separately, never accepting shell commands or human claims as tests", async () => {
  const cli = { id: props.runId, repoKey: "repo", worktreePath: "/tmp/project", status: "completed",
    responseText: "All passed", testEvidence: { passed: true }, toolActivities: [
      { id: "cmd", category: "command_execution", detail: "pnpm test", exitCode: 0, output: "hidden" },
      { id: "b", category: "file_read", detail: "private path" },
    ] } as AgentRunRecord;
  vi.mocked(listAgentRuns).mockResolvedValue([{ ...cli, id: "wrong", toolActivities: [] }, cli]);
  show({ task: undefined });
  expect(screen.getByText(/No task is linked/)).toBeVisible();
  expect(listAgentRuns).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Recorded commands for this run"));
  expect(await screen.findByText("pnpm test")).toBeVisible();
  expect(listAgentRuns).toHaveBeenCalledOnce();
  expect(screen.getByText(/Exit code 0/)).toBeVisible();
  expect(screen.queryByText(/passed|hidden|private path/i)).toBeNull();
});

it("rejects a different pipeline revision even when the handoff cites the right task version", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValueOnce({ ...pipeline, plans: [{ ...plan, taskRevision: 3 }] });
  show();
  expect(await screen.findByText(/Evidence is out of date/)).toBeVisible();
  expect(screen.queryByText(/Project tests passed/)).toBeNull();
});
