import { useState, type ComponentProps } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { computeWorkspaceDiffFingerprint, getAgentOrchestratorArtifact } from "../../platform/agent-cli-driver";
import {
  getAgentPipeline, getAgentPipelineHandoff, inspectAgentPipelineRecovery, openAgentPipelineConversation, updateAgentPipeline,
  type PipelineRun, type ProjectPipeline,
} from "../../platform/agent-pipeline";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { PipelineTokenUsage } from "./PipelineTokenUsage";
import { orderedPipelineRuns } from "./pipeline-progress";
import { MissionPipeline } from "./MissionPipeline";
import { ProjectPipelineBoard } from "./ProjectPipelineBoard";


vi.mock("../../platform", () => ({
  getPlatform: () => ({ getRuntimeInfo: () => Promise.resolve({ distribution: "community" }) }),
}));

vi.mock("../../platform/agent-cli-driver", () => ({
  computeWorkspaceDiffFingerprint: vi.fn(),
  getAgentOrchestratorArtifact: vi.fn(),
}));

vi.mock("../../platform/agent-pipeline", async original => ({
  ...await original<typeof import("../../platform/agent-pipeline")>(),
  getAgentPipeline: vi.fn(),
  getAgentPipelineHandoff: vi.fn().mockResolvedValue(null),
  updateAgentPipeline: vi.fn(),
  inspectAgentPipelineRecovery: vi.fn(),
  openAgentPipelineConversation: vi.fn(),
  onAgentPipelineChange: vi.fn().mockResolvedValue(() => undefined),
}));

const run: PipelineRun = {
  id: "run", planId: "plan", planVersion: 1, stepId: "implementation",
  engine: "claude_code", writes: true, attempt: 1, state: "awaiting_approval", decisionId: "decision",
  cancelRequested: false, updatedAtMs: 1000, recoveredAtMs: null, resultJson: null,
};
const limits = { project: 2, codex: 2, claude_code: 2, antigravity: 2 };

function submission(step: PipelineRun): ProjectPipeline {
  return {
    limits,
    plans: [{ planId: "plan", planVersion: 1, taskId: "task", repoKey: "repo", worktreePath: "/workspace/task", paused: false }],
    runs: [step],
    events: [{ atMs: 1000, kind: "submitted", planId: "plan", planVersion: 1, runId: null, sequence: 42 }],
  };
}

function TestBoard(props: Omit<ComponentProps<typeof ProjectPipelineBoard>, "view" | "onViewChange">) {
  const [view, setView] = useState({ workers: false, engine: "", status: "" });
  return <ProjectPipelineBoard {...props} view={view} onViewChange={setView} />;
}

function renderPipeline(onStart?: () => Promise<void>) {
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline taskId="task" projectPath="/workspace" repoKey="repo" onStart={onStart} />
  </QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(null);
});

it("starts planning a task explicitly from Mission", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ plans: [], runs: [], events: [], limits });
  const start = vi.fn().mockResolvedValue(undefined);
  renderPipeline(start);
  fireEvent.click(await screen.findByRole("button", { name: "Ask Lead to plan" }));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
});

it("creates a task from the board and starts planning only when requested", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ plans: [], runs: [], events: [], limits });
  const open = vi.fn();
  const start = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="task-form-example" tasks={[]} onOpenTask={open} onStartTask={start} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "New Task" }));
  const sheet = screen.getByRole("dialog", { name: "New Task" });
  expect(within(sheet).getByLabelText("Task name")).toHaveFocus();
  fireEvent.change(screen.getByLabelText("Task name"), { target: { value: " CSV export " } });
  fireEvent.change(screen.getByLabelText("Goal"), { target: { value: "Export the selected rows" } });
  fireEvent.change(screen.getByLabelText("Acceptance criteria"), { target: { value: "Include the column headers" } });
  fireEvent.click(within(sheet).getByRole("button", { name: "Create and Plan" }));
  await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({
    title: "CSV export", goal: "Export the selected rows", acceptanceCriteria: "Include the column headers",
    stage: "plan", deviceWorktreePath: null,
  })));
  expect(await listAgentTasks("task-form-example")).toHaveLength(1);
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ title: "CSV export" }));
  expect(screen.queryByRole("dialog", { name: "New Task" })).not.toBeInTheDocument();
});

it("keeps the task sheet open for invalid fields and saves a draft without starting planning", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ plans: [], runs: [], events: [], limits });
  const open = vi.fn();
  const start = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="task-sheet-draft" tasks={[]} onOpenTask={open} onStartTask={start} />
  </QueryClientProvider>);
  const trigger = screen.getByRole("button", { name: "New Task" });
  trigger.focus();
  fireEvent.click(trigger);
  const sheet = screen.getByRole("dialog", { name: "New Task" });
  const title = within(sheet).getByLabelText("Task name");
  fireEvent.change(title, { target: { value: " " } });
  fireEvent.click(within(sheet).getByRole("button", { name: "Save as draft" }));
  expect(title).toHaveFocus();
  expect(title).toHaveAttribute("aria-invalid", "true");
  expect(title).toHaveAccessibleDescription("Enter a task name.");
  expect(open).not.toHaveBeenCalled();
  expect(await listAgentTasks("task-sheet-draft")).toHaveLength(0);

  fireEvent.input(title, { target: { value: "CSV export" } });
  expect(title).not.toHaveAttribute("aria-invalid");
  fireEvent.input(within(sheet).getByLabelText("Goal"), { target: { value: "Export filtered rows" } });
  fireEvent.input(within(sheet).getByLabelText("Acceptance criteria"), { target: { value: "Includes headers" } });
  fireEvent.click(within(sheet).getByRole("button", { name: "Save as draft" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  expect(start).not.toHaveBeenCalled();
  expect(trigger).toHaveFocus();
  expect(await listAgentTasks("task-sheet-draft")).toHaveLength(1);
});

it("leaves Escape to an active IME and returns focus on dismissal", () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ plans: [], runs: [], events: [], limits });
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="task-sheet-ime" tasks={[]} onOpenTask={vi.fn()} />
  </QueryClientProvider>);
  const trigger = screen.getByRole("button", { name: "New Task" });
  trigger.focus();
  fireEvent.click(trigger);
  const title = screen.getByLabelText("Task name");
  fireEvent.keyDown(title, { key: "Escape", isComposing: true });
  expect(screen.getByRole("dialog", { name: "New Task" })).toBeVisible();
  fireEvent.keyDown(title, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "New Task" })).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});

it("moves a task through implementation, local tests and delivery based on actual step states", async () => {
  const task: AgentTaskRecord = {
    id: "task", repoKey: "repo", title: "CSV export", goal: "Export selected rows", acceptanceCriteria: "Headers",
    stage: "plan", revision: 1, deviceWorktreePath: "/workspace/task", baseCommit: null, targetCommit: null,
    isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [], createdAt: "2026-12-11", updatedAt: "2026-12-11",
  };
  const prior: PipelineRun = { ...run, state: "failed" };
  const implementation: PipelineRun = { ...run, id: "retry", attempt: 2, state: "running" };
  // Local tests take a write lock for build output, but belong to the checks lane.
  const test: PipelineRun = { ...run, id: "test", stepId: "test", engine: "local_test", writes: true, state: "queued" };
  const working = { ...submission(run), runs: [prior, implementation, test] };
  vi.mocked(getAgentPipeline).mockResolvedValue({ ...working, plans: [], runs: [] });
  const open = vi.fn();
  const client = new QueryClient();
  render(<QueryClientProvider client={client}>
    <TestBoard projectPath="/workspace" repoKey="repo" tasks={[task]} onOpenTask={open} />
  </QueryClientProvider>);
  const initial = await screen.findByRole("button", { name: /CSV export.*Ready to plan/ });
  expect(initial.closest("[data-stage]")).toHaveAttribute("data-stage", "plan");
  initial.focus();

  const laneBounds = vi.spyOn(HTMLOListElement.prototype, "getClientRects")
    .mockReturnValue([new DOMRect(0, 0, 840, 200)] as unknown as DOMRectList);
  const cardBounds = vi.spyOn(HTMLButtonElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLButtonElement) {
    const stage = this.closest("[data-stage]")?.getAttribute("data-stage");
    return new DOMRect(Math.max(0, ["plan", "build", "check", "deliver"].indexOf(stage ?? "")) * 210, 60, 200, 80);
  });
  const animate = vi.fn<(frames: Keyframe[], options: KeyframeAnimationOptions) => Animation>()
    .mockImplementation(() => new EventTarget() as Animation);
  const originalAnimate = Object.getOwnPropertyDescriptor(HTMLButtonElement.prototype, "animate");
  Object.defineProperty(HTMLButtonElement.prototype, "animate", { configurable: true, value: animate });
  const root = document.documentElement;
  try {
    act(() => { client.setQueryData(["agent-pipeline", "/workspace", "repo"], working); });
    expect(await screen.findByRole("button", { name: /CSV export.*Implementing/ })).toHaveFocus();
    const checkStarted: ProjectPipeline = {
      ...working,
      runs: [prior, { ...implementation, state: "completed" }, { ...test, state: "running" }],
      events: [...working.events, { sequence: 43, atMs: 2000, planId: "plan", planVersion: 1, runId: "test", kind: "started" }],
    };
    act(() => { client.setQueryData(["agent-pipeline", "/workspace", "repo"], checkStarted); });
    expect((await screen.findByRole("button", { name: /CSV export.*Checking/ })).closest("[data-stage]"))
      .toHaveAttribute("data-stage", "check");
    expect(within(screen.getByRole("log")).getByText("Checking · Local tests")).toBeVisible();
    act(() => {
      client.setQueryData(["agent-pipeline", "/workspace", "repo"], {
        ...checkStarted, runs: [prior, { ...implementation, state: "completed" }, { ...test, state: "completed" }],
      });
    });
    const delivered = await screen.findByRole("button", { name: /CSV export.*Steps finished.*2 \/ 2 steps complete/ });
    expect(delivered.closest("[data-stage]")).toHaveAttribute("data-stage", "deliver");
    expect(animate.mock.calls.map(([frames]) => frames[0]?.transform)).toEqual(Array(3).fill("translate3d(-210px, 0px, 0)"));
    fireEvent.click(delivered);
    expect(open).toHaveBeenCalledWith(task);

    act(() => { client.setQueryData(["agent-pipeline", "/workspace", "repo"], working); });
    expect(await screen.findByRole("button", { name: /CSV export.*Implementing/ })).toHaveFocus();
    expect(animate.mock.lastCall?.[0][0]?.transform).toBe("translate3d(420px, 0px, 0)");

    root.dataset.reduceMotion = "true";
    act(() => { client.setQueryData(["agent-pipeline", "/workspace", "repo"], checkStarted); });
    expect(await screen.findByRole("button", { name: /CSV export.*Checking/ })).toHaveFocus();
    expect(animate).toHaveBeenCalledTimes(4);
  } finally {
    delete root.dataset.reduceMotion;
    if (originalAnimate) Object.defineProperty(HTMLButtonElement.prototype, "animate", originalAnimate);
    else Reflect.deleteProperty(HTMLButtonElement.prototype, "animate");
    laneBounds.mockRestore();
    cardBounds.mockRestore();
  }
});

it("keeps step approval bound to its decision and refreshes with the event cursor", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission(run));
  vi.mocked(updateAgentPipeline).mockImplementation(() => {
    vi.mocked(getAgentPipeline).mockResolvedValue({ ...submission({ ...run, state: "queued" }), events: [] });
    return Promise.resolve(true);
  });
  renderPipeline();
  fireEvent.click(await screen.findByRole("button", { name: "Approve step" }));
  expect(await screen.findByRole("button", { name: /Claude Code.*Queued/ })).toBeVisible();
  expect(updateAgentPipeline).toHaveBeenCalledWith("/workspace", "repo", {
    kind: "decide", decisionId: "decision", approved: true,
  });
  expect(getAgentPipeline).toHaveBeenLastCalledWith("/workspace", "repo", 42);
});

it("requires the reviewed fingerprint before an interrupted step is released", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "interrupted" }));
  vi.mocked(inspectAgentPipelineRecovery).mockResolvedValue({
    workspace: { headCommit: "selected-head", fingerprint: "verified-fingerprint", dirtyFiles: ["source.ts"] },
    requiresReapproval: true,
  });
  vi.mocked(updateAgentPipeline).mockResolvedValue(true);
  renderPipeline();
  fireEvent.click(await screen.findByRole("button", { name: "Review interrupted run" }));
  expect(await screen.findByText(/verified-fingerprint/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Resume step" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Confirm review" }));
  await waitFor(() => expect(updateAgentPipeline).toHaveBeenCalledWith("/workspace", "repo", {
    kind: "recover", runId: "run", fingerprint: "verified-fingerprint", retry: false,
  }));
});

it("shows the persisted report and flags a changed checkout", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({
    ...run,
    state: "completed",
    resultJson: JSON.stringify({
      artifactId: "report", headCommit: "first-head", afterFingerprint: "first-diff",
      executionStatus: "completed", exitCode: 0,
      toolOutcomes: [{ category: "command_execution", phase: "failed", exitCode: 1 }],
    }),
  }));
  vi.mocked(getAgentOrchestratorArtifact).mockResolvedValue({
    id: "report", planId: "plan", stepId: run.stepId, delegationId: "delegation",
    targetRoleId: "builder", targetRoleLabel: "Builder", targetTool: "claude_code",
    mode: "write", title: "Implementation", content: "Saved worker report",
    beforeFingerprint: "before", afterFingerprint: "first-diff", contractViolation: false,
    dirtyFilesDelta: [], crossEngine: true, createdAt: "2026-12-11",
  });
  vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({
    headCommit: "current-head", fingerprint: "different-diff", dirtyFiles: [],
  });
  renderPipeline();
  fireEvent.click(await screen.findByRole("button", { name: /Implement task/ }));
  fireEvent.click(await screen.findByText("View report"));
  expect(await screen.findByText("Saved worker report")).toBeVisible();
  expect(await screen.findByText("This report describes an earlier version of the worktree.")).toBeVisible();
  expect(screen.getByText("Native CLI turn completed · Exit code 0")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /View run evidence.*Failed/ }));
  expect(screen.getByText("Exit code 1")).toBeVisible();
});

it.each([
  ["rate_limit", "Engine rate limit reached"],
  ["connection", "Temporary engine connection failure"],
])("shows a blocked run with its %s diagnostic", async (providerFailure, message) => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({
    ...run, state: "blocked",
    resultJson: JSON.stringify({ providerFailure, error: "cli_failed::Engine detail at host::port" }),
  }));
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "plan", planVersion: 1, phase: "blocked", branch: null, headSha: null,
    checkout: { headCommit: null, fingerprint: "diff", dirtyFiles: [] },
    criteria: [], localTestRequired: false, steps: [],
  });
  renderPipeline();
  expect(await screen.findByText(message)).toBeVisible();
  expect(await screen.findByText("Execution blocked")).toBeVisible();
  expect(screen.getByText("Engine detail at host::port")).toBeVisible();
  expect(screen.queryByText("Needs rework")).not.toBeInTheDocument();
});

it("rechecks delivery readiness before showing the existing draft PR preview", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "completed" }));
  const ready = {
    planId: "plan", planVersion: 1, phase: "ready_for_pr" as const, branch: "nodal/task",
    headSha: "0123456789abcdef0123456789abcdef01234567",
    checkout: { headCommit: "0123456", fingerprint: "tested-diff", dirtyFiles: [] },
    criteria: [], localTestRequired: true, steps: [],
  };
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(ready);
  const openDraft = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline taskId="task" projectPath="/workspace" repoKey="repo" onOpenDraftPr={openDraft} />
  </QueryClientProvider>);
  const button = await screen.findByRole("button", { name: "Draft PR" });
  fireEvent.click(button);
  await waitFor(() => expect(openDraft).toHaveBeenCalledWith(expect.objectContaining({
    headSha: ready.headSha,
  })));
  openDraft.mockClear();
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({ ...ready, phase: "stale" });
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent(/verified plan, branch or commit changed/);
  expect(openDraft).not.toHaveBeenCalled();
});

it("filters project workers without changing the live project counts", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({
    ...submission({ ...run, state: "running" }),
    runs: [
      { ...run, state: "running" },
      { ...run, id: "review", stepId: "review", engine: "codex", state: "queued" },
      { ...run, id: "test", stepId: "test", engine: "local_test", writes: false, state: "running" },
    ],
  });
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard onOpenTask={vi.fn()} projectPath="/workspace" repoKey="repo" tasks={[]} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("radio", { name: "Workers and activity" }));
  const workers = within(await screen.findByRole("region", { name: "Workers" }));
  expect(workers.getByText("2")).toBeVisible();
  expect(workers.getByText("1")).toBeVisible();
  fireEvent.change(workers.getByLabelText("Run status"), { target: { value: "checking" } });
  expect(workers.getByText("test")).toBeVisible();
  expect(workers.queryByText("implementation")).not.toBeInTheDocument();
  fireEvent.change(workers.getByLabelText("Run status"), { target: { value: "" } });
  fireEvent.change(workers.getByLabelText("Engine"), { target: { value: "claude_code" } });
  expect(workers.getByText("implementation")).toBeVisible();
  expect(workers.queryByText("review")).not.toBeInTheDocument();
  expect(workers.getByText("2")).toBeVisible();
  fireEvent.click(screen.getByRole("radio", { name: "Task board" }));
  fireEvent.click(screen.getByRole("radio", { name: "Workers and activity" }));
  expect(screen.getByLabelText("Engine")).toHaveValue("claude_code");
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByText("review")).toBeVisible();
});

it("counts native usage once per run across attempts and leaves missing reports unknown", async () => {
  const measured: PipelineRun = { ...run, startedAtMs: 100, state: "failed",
    resultJson: JSON.stringify({ usage: { totalTokens: 107 } }) };
  vi.mocked(getAgentPipeline).mockResolvedValue({
    ...submission(measured),
    runs: [
      measured, measured,
      { ...measured, id: "retry", attempt: 2, state: "completed", resultJson: null },
      { ...measured, id: "gemini", engine: "antigravity", stepId: "refinement", resultJson: null },
    ],
  });
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard onOpenTask={vi.fn()} projectPath="/workspace" repoKey="repo" tasks={[]} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("radio", { name: "Workers and activity" }));
  const usage = within(await screen.findByRole("region", { name: "Reported token usage" }));
  expect(usage.getByText("1 of 3 runs reported")).toBeVisible();
  expect(usage.getByText("Claude Code").closest("li")).toHaveTextContent(/107.*100%.*Unreported runs 1/);
  expect(usage.getByText("Gemini").closest("li")).toHaveTextContent("Unreported");
});

it("shows small engine shares without rounding the largest engine up to all usage", () => {
  const completed: PipelineRun = { ...run, startedAtMs: 100, state: "completed" };
  render(<PipelineTokenUsage runs={[
    { ...completed, id: "small", resultJson: JSON.stringify({ usage: { totalTokens: 190 } }) },
    { ...completed, id: "large", engine: "codex", resultJson: JSON.stringify({ usage: { totalTokens: 654442 } }) },
    { ...completed, id: "local", engine: "local_test", resultJson: JSON.stringify({ usage: { totalTokens: 100 } }) },
  ]} />);
  expect(screen.getByText("654,632")).toBeVisible();
  expect(screen.getByText("Codex").closest("li")).toHaveTextContent("99.97%");
  expect(screen.getByText("Claude Code").closest("li")).toHaveTextContent("0.03%");
  expect(screen.getByText("2 of 2 runs reported")).toBeVisible();
});

it("distinguishes actual zero from missing, invalid and in-flight token reports", () => {
  const pending: PipelineRun = { ...run, state: "running", startedAtMs: 100 };
  const invalid: PipelineRun = { ...pending, id: "invalid", engine: "codex", state: "failed",
    resultJson: JSON.stringify({ usage: { totalTokens: -2 } }) };
  const { rerender } = render(<PipelineTokenUsage runs={[pending, invalid]} />);
  expect(screen.getByText("—")).toBeVisible();
  expect(screen.getByText("0 of 1 runs reported")).toBeVisible();
  expect(screen.getByText("Claude Code").closest("li")).toHaveTextContent("No data yet");
  expect(screen.getByText("Codex").closest("li")).toHaveTextContent("Unreported");
  rerender(<PipelineTokenUsage runs={[{ ...pending, state: "completed",
    resultJson: JSON.stringify({ usage: { totalTokens: 0 } }) }, invalid]} />);
  expect(screen.getByText("1 of 2 runs reported")).toBeVisible();
  expect(screen.getByText("Claude Code").closest("li")).toHaveTextContent("0");
  expect(screen.queryByText(/%/)).not.toBeInTheDocument();
});

it("shows the latest project events first and expands earlier history without changing views", async () => {
  const snapshot = submission(run);
  vi.mocked(getAgentPipeline).mockResolvedValue({ ...snapshot, events: Array.from({ length: 6 }, (_, sequence) =>
    ({ ...snapshot.events[0], sequence, atMs: sequence * 1000 })) });
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="repo" tasks={[]} onOpenTask={vi.fn()} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("radio", { name: "Workers and activity" }));
  const log = await screen.findByRole("log");
  expect(within(log).getAllByRole("listitem")).toHaveLength(4);
  expect(log.querySelector("time")).toHaveAttribute("datetime", new Date(5000).toISOString());
  const toggle = screen.getByRole("button", { name: "Show 2 more" });
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(within(log).getAllByRole("listitem")).toHaveLength(6);
  fireEvent.click(toggle);
  expect(within(log).getAllByRole("listitem")).toHaveLength(4);
});

it("routes worker and activity actions to the selected task and checkout", async () => {
  const task: AgentTaskRecord = {
    id: "task", repoKey: "repo", title: "Export", goal: "Export orders", acceptanceCriteria: "Headers",
    stage: "plan", revision: 1, deviceWorktreePath: "/workspace/task", baseCommit: null, targetCommit: null,
    isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [], createdAt: "2026-12-11", updatedAt: "2026-12-11",
  };
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "completed" }));
  const open = vi.fn();
  const changes = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="repo" tasks={[task]} onOpenTask={open} onOpenChanges={changes} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("radio", { name: "Workers and activity" }));
  const workers = within(await screen.findByRole("region", { name: "Workers" }));
  fireEvent.click(workers.getByRole("button", { name: /Export/ }));
  expect(open).toHaveBeenCalledWith(task);
  fireEvent.click(workers.getByRole("button", { name: "Changes" }));
  expect(changes).toHaveBeenCalledWith("/workspace/task", "auto");
  fireEvent.click(within(screen.getByRole("log")).getByRole("button", { name: "Export" }));
  expect(open).toHaveBeenCalledTimes(2);
});

it("opens the worker saved under the selected pipeline run", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({
    ...run, state: "completed", resultJson: JSON.stringify({ providerSessionId: "provider-run" }),
  }));
  const session = {
    localSessionId: "worker", repositoryId: "repo", providerSessionId: "provider-run", title: "Implementation",
    engine: "claude_code" as const, source: "nodal" as const, profile: "profile", cwd: "/workspace/task",
    worktreePath: "/workspace/task", branch: "task", roleId: "builder", taskId: "task", compareRunId: null, updatedAt: 1000,
  };
  vi.mocked(openAgentPipelineConversation).mockResolvedValue(session);
  const onOpen = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline projectPath="/workspace" repoKey="repo" taskId="task" onOpenConversation={onOpen} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: /Implement task/ }));
  fireEvent.click(await screen.findByRole("button", { name: "View conversation" }));
  await waitFor(() => expect(onOpen).toHaveBeenCalledWith(session));
  expect(openAgentPipelineConversation).toHaveBeenCalledWith("/workspace", "repo", "run");
});

it("keeps verification separate from delivery and links to a dirty task checkout", async () => {
  const writer: PipelineRun = { ...run, state: "completed", decisionId: null, startedAtMs: 1 };
  const test: PipelineRun = { ...writer, stepId: "project-tests", id: "tests", engine: "local_test", startedAtMs: 2 };
  const review: PipelineRun = { ...writer, stepId: "review", id: "review", engine: "codex", writes: false, startedAtMs: 3 };
  vi.mocked(getAgentPipeline).mockResolvedValue({ ...submission(writer), runs: [review, test, writer] });
  const steps = [writer, review, test].map(item => ({
    stepId: item.stepId, title: item === writer ? "Sum prices" : item === review ? "Read-only review" : "Run configured project tests",
    state: item.state, exitCode: item === test ? 0 : null, verdict: item === review ? "APPROVE" : null, artifactId: null, detail: null,
  }));
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "plan", planVersion: 1, phase: "verified", branch: "task", headSha: "head",
    checkout: { headCommit: "head", fingerprint: "current", dirtyFiles: ["cart.py"] },
    criteria: [], localTestRequired: true, steps,
  });
  const changes = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline projectPath="/workspace" repoKey="repo" taskId="task" onOpenChanges={changes} />
  </QueryClientProvider>);
  expect(await screen.findByText("Verified")).toBeVisible();
  expect(screen.getByText("Uncommitted files: 1")).toBeVisible();
  expect(screen.queryByText("Deliver")).not.toBeInTheDocument();
  expect(screen.queryByText("Run configured project tests")).not.toBeInTheDocument();
  expect(screen.queryByText(/APPROVE/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "View local changes" }));
  expect(changes).toHaveBeenCalledWith("/workspace/task");
  const rows = within(screen.getByRole("tabpanel")).getAllByRole("button");
  expect(rows[0]).toHaveTextContent("Sum prices");
  expect(rows[1]).toHaveTextContent("Run local tests");
  expect(rows[2]).toHaveTextContent("Review code");
  fireEvent.keyDown(screen.getByRole("tab", { name: "Steps" }), { key: "ArrowRight" });
  expect(screen.getByRole("tab", { name: "Verification" })).toHaveFocus();
  expect(screen.getByText(/APPROVE/)).toBeVisible();
});

it("keeps a failed step open, hides prior attempt actions and scopes project settings to a dialog", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ ...submission(run), runs: [
    run, { ...run, id: "latest", attempt: 2, state: "failed", resultJson: JSON.stringify({ error: "Expected 330" }) },
  ] });
  renderPipeline(vi.fn());
  expect(await screen.findByText("Expected 330")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Approve step" })).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Project settings" }));
  const dialog = screen.getByRole("dialog", { name: "Project settings" });
  expect(within(dialog).getByText("Project test command")).toBeVisible();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("places the appended project tests before the dependent review, even while queued", () => {
  const test = { ...run, stepId: "project-tests" };
  const review = { ...run, stepId: "review" };
  const order = orderedPipelineRuns([review, test, run], [
    { id: run.stepId, dependsOn: [] },
    { id: review.stepId, dependsOn: [test.stepId] },
    { id: test.stepId, dependsOn: [run.stepId] },
  ]);
  expect(order).toEqual([run, test, review]);
});

it.each(["stale", "differentPlan", "error"])("never promotes %s evidence to a current success or draft action", async scenario => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "completed" }));
  if (scenario === "error") vi.mocked(getAgentPipelineHandoff).mockRejectedValue(new Error("Missing checkout"));
  else vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "plan", planVersion: scenario === "differentPlan" ? 2 : 1,
    phase: scenario === "stale" ? "stale" : "ready_for_pr", branch: "task", headSha: "head",
    checkout: { headCommit: "head", fingerprint: "old", dirtyFiles: [] },
    criteria: [], localTestRequired: false, steps: [],
  });
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline projectPath="/workspace" repoKey="repo" taskId="task" onOpenDraftPr={vi.fn()} />
  </QueryClientProvider>);
  if (scenario === "error") await screen.findByRole("alert");
  else await screen.findByText(scenario === "stale" ? "Verification needs rerunning" : "Steps finished");
  expect(screen.queryByText("Verified")).toBeNull();
  expect(screen.queryByRole("button", { name: "Draft PR" })).toBeNull();
});

it("previews a pending plan without approving it", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ limits, plans: [], runs: [], events: [] });
  const preview = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline projectPath="/workspace" repoKey="repo" taskId="task" planApprovalPending onOpenPlan={preview} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "View plan" }));
  expect(preview).toHaveBeenCalledOnce();
  expect(updateAgentPipeline).not.toHaveBeenCalled();
});

it("opens the selected parallel worker's output by run id", async () => {
  const one = { ...run, state: "running" as const };
  const two = { ...one, id: "other", stepId: "other-step", engine: "codex" as const };
  vi.mocked(getAgentPipeline).mockResolvedValue({ ...submission(one), runs: [one, two] });
  const open = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline projectPath="/workspace" repoKey="repo" taskId="task" outputFor={id => () => { open(id); }} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: /Implement task.*Codex/ }));
  fireEvent.click(within(screen.getByRole("tabpanel")).getByRole("button", { name: "View live output" }));
  expect(open).toHaveBeenCalledExactlyOnceWith("other");
});
