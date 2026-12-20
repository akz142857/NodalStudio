import { useRef, useState, type ComponentProps } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { computeWorkspaceDiffFingerprint, getAgentOrchestratorArtifact } from "../../platform/agent-cli-driver";
import {
  getAgentPipeline, getAgentPipelineHandoff, inspectAgentPipelineRecovery, openAgentPipelineConversation, updateAgentPipeline,
  type PipelineRun, type ProjectPipeline,
} from "../../platform/agent-pipeline";
import {
  listAgentDeliveryReports, listAgentProductFeedback, verifyAgentPrReadiness,
  type UnifiedDeliveryVerdict,
} from "../../platform/delivery-evidence";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { PipelineDocumentHost } from "./pipeline-document-host";
import { PipelineTokenUsage } from "./PipelineTokenUsage";
import { canEditPipelineRevision, matchesPipelineSubmission, orderedPipelineRuns } from "./pipeline-progress";
import { useProjectPipeline } from "./use-project-pipeline";
import { MissionPipeline as MissionPipelineView } from "./MissionPipeline";
import { ProjectPipelineActivity } from "./PipelineActivity";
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

vi.mock("../../platform/delivery-evidence", async original => ({
  ...await original<typeof import("../../platform/delivery-evidence")>(),
  listAgentDeliveryReports: vi.fn().mockResolvedValue([]),
  listAgentProductFeedback: vi.fn().mockResolvedValue([]),
  verifyAgentPrReadiness: vi.fn(),
}));

function passedP3Verdict(overrides?: Partial<UnifiedDeliveryVerdict>): UnifiedDeliveryVerdict {
  return {
    schemaVersion: 3,
    repoKey: "repo",
    taskId: "task",
    taskRevision: 1,
    planId: "plan",
    planVersion: 1,
    currentHeadCommit: "0123456",
    currentFingerprint: "tested-diff",
    overallStatus: "passed",
    dimensions: [
      { dimension: "implementation", status: "passed", summary: "ok", reasons: [], evidenceIds: [] },
      { dimension: "independent_review", status: "passed", summary: "ok", reasons: [], evidenceIds: ["ev_rev"] },
      { dimension: "project_tests", status: "passed", summary: "ok", reasons: [], evidenceIds: ["ev_test"] },
      { dimension: "runtime_verification", status: "not_required", summary: "n/a", reasons: [], evidenceIds: [] },
      { dimension: "human_experience", status: "not_required", summary: "n/a", reasons: [], evidenceIds: [] },
    ],
    criteria: [],
    blockingReasons: [],
    legacyRecordNeedsReverification: false,
    canAutoArchive: true,
    canWritebackDocs: true,
    canCreatePr: true,
    canAdvanceMilestone: true,
    verdictDigest: "vd-pass",
    ...overrides,
  };
}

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

function MissionPipeline(props: Omit<ComponentProps<typeof MissionPipelineView>, "pipeline">) {
  const pipeline = useProjectPipeline(props.projectPath, props.repoKey);
  const host = useRef<HTMLDivElement>(null);
  return <PipelineDocumentHost.Provider value={host}>
    <div ref={host}><MissionPipelineView pipeline={pipeline} {...props} /></div>
  </PipelineDocumentHost.Provider>;
}

function TestBoard(props: Omit<ComponentProps<typeof ProjectPipelineBoard>, "view" | "onViewChange" | "pipeline">) {
  const pipeline = useProjectPipeline(props.projectPath, props.repoKey);
  const [view, setView] = useState({ workers: false, engine: "", status: "" });
  return <>
    <ProjectPipelineBoard pipeline={pipeline} {...props} view={view} onViewChange={setView} />
    <aside><ProjectPipelineActivity pipeline={pipeline} tasks={props.tasks} onOpenTask={props.onOpenTask} /></aside>
  </>;
}

function renderPipeline(onStart?: () => Promise<void>) {
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline taskId="task" projectPath="/workspace" repoKey="repo" onStart={onStart} />
  </QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(null);
  vi.mocked(listAgentDeliveryReports).mockResolvedValue([]);
  vi.mocked(listAgentProductFeedback).mockResolvedValue([]);
  vi.mocked(verifyAgentPrReadiness).mockResolvedValue({
    allowed: true,
    blockingReasons: [],
    headSha: "0123456789abcdef0123456789abcdef01234567",
    currentFingerprint: "tested-diff",
    verdictDigest: "vd-pass",
    verdict: passedP3Verdict(),
  });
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
  expect(within(within(sheet).getByRole("radiogroup", { name: "Plan execution" })).getAllByRole("radio")).toHaveLength(4);
  expect(within(sheet).getByRole("radio", { name: /L3 Auto-run/ })).toBeChecked();
  expect(within(sheet).getByRole("radiogroup", { name: "Plan execution" })).toHaveAccessibleDescription(/Run plans and dispatch automatically/);
  fireEvent.change(screen.getByLabelText("Task name"), { target: { value: " CSV export " } });
  fireEvent.change(screen.getByLabelText("Goal"), { target: { value: "Export the selected rows" } });
  fireEvent.change(screen.getByLabelText("Acceptance criteria"), { target: { value: "Include the column headers" } });
  fireEvent.click(within(sheet).getByRole("button", { name: "Create and Plan" }));
  await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({
    title: "CSV export", goal: "Export the selected rows", acceptanceCriteria: "Include the column headers",
    stage: "plan", deviceWorktreePath: null,
  })));
  const tasks = await listAgentTasks("task-form-example");
  expect(tasks).toHaveLength(1);
  expect(tasks[0].options).toMatchObject({ autonomy: "L3", confirmEach: false });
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

  expect(within(sheet).getAllByRole("textbox")).toHaveLength(3);
  expect(within(sheet).getByLabelText("Goal")).toHaveAttribute("rows", "6");
  expect(within(sheet).getByRole("radio", { name: "Normal" })).toBeChecked();
  fireEvent.click(within(sheet).getByRole("radio", { name: "High" }));
  fireEvent.click(within(sheet).getByRole("radio", { name: /L4 Goal-driven/ }));
  expect(within(sheet).queryByLabelText("Maximum corrections")).toBeNull();
  expect(within(sheet).getByText(/Automatic fixes are off/)).toBeVisible();
  fireEvent.click(within(sheet).getByRole("radio", { name: /L1 Step-by-step/ }));
  expect(within(sheet).queryByLabelText("Maximum corrections")).toBeNull();
  expect(within(sheet).getByRole("radiogroup", { name: "Plan execution" })).toHaveAccessibleDescription(/Confirm the plan and every dispatch/);
  fireEvent.input(title, { target: { value: "CSV export" } });
  expect(title).not.toHaveAttribute("aria-invalid");
  const goal = "Export filtered rows\nVerify the CSV with embedded commas.";
  fireEvent.input(within(sheet).getByLabelText("Goal"), { target: { value: goal } });
  fireEvent.input(within(sheet).getByLabelText("Acceptance criteria"), { target: { value: "Includes headers" } });
  fireEvent.click(within(sheet).getByRole("button", { name: "Save as draft" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  expect(start).not.toHaveBeenCalled();
  expect(trigger).toHaveFocus();
  const [draft] = await listAgentTasks("task-sheet-draft");
  expect(draft.goal).toBe(goal);
  expect(draft.options).toEqual({ autonomy: "L1", confirmEach: true, priority: 1 });
});

it("restricts paired reviews to read-only engines and saves explicit same-engine model choices", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ plans: [], runs: [], events: [], limits });
  const start = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="paired-task" tasks={[]} onOpenTask={vi.fn()} onStartTask={start}
      teamChoices={{ engines: ["codex", "claude_code", "antigravity"], catalogs: {}, load: vi.fn() }} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "New Task" }));
  fireEvent.change(screen.getByLabelText("Task name"), { target: { value: "Export" } });
  fireEvent.change(screen.getByLabelText("Goal"), { target: { value: "Add CSV download" } });
  fireEvent.change(screen.getByLabelText("Acceptance criteria"), { target: { value: "Keeps headers" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Assign models for implementation and review" }));
  const developer = screen.getByRole("combobox", { name: "Pipeline implementer" });
  const reviewer = screen.getByRole("combobox", { name: "Pipeline reviewer" });
  expect(within(developer).getByRole("group", { name: "Google Antigravity" })).toBeVisible();
  expect(within(reviewer).queryByRole("group", { name: "Google Antigravity" })).toBeNull();
  expect(reviewer).toHaveValue(JSON.stringify(["claude_code", null]));
  const submit = screen.getByRole("button", { name: "Create and Plan" });
  fireEvent.change(reviewer, { target: { value: JSON.stringify(["codex", "gpt-5.4"]) } });
  expect(submit).toBeDisabled();
  fireEvent.change(developer, { target: { value: JSON.stringify(["codex", "gpt-5.4"]) } });
  expect(submit).toBeDisabled();
  fireEvent.change(developer, { target: { value: JSON.stringify(["codex", "gpt-5.4-mini"]) } });
  fireEvent.click(submit);
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  const [task] = await listAgentTasks("paired-task");
  expect(task.options?.collaboration).toEqual({
    developer: { engine: "codex", model: "gpt-5.4-mini" }, reviewer: { engine: "codex", model: "gpt-5.4" },
  });
});

it("limits new tasks to the project level", () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ plans: [], runs: [], events: [], limits });
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="task-sheet-cap" projectLevel="L2" tasks={[]} onOpenTask={vi.fn()} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "New Task" }));
  const sheet = within(screen.getByRole("dialog", { name: "New Task" }));
  expect(sheet.getByText("Project limit L2")).toBeVisible();
  expect(sheet.getByRole("radio", { name: /L2 Confirm plan/ })).toBeChecked();
  expect(sheet.getByRole("radio", { name: /L3/ })).toBeDisabled();
  expect(sheet.getByRole("radio", { name: /L4/ })).toBeDisabled();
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

it("filters paired tasks by engine or model and restores all cards", async () => {
  const task: AgentTaskRecord = {
    id: "task", repoKey: "repo", title: "CSV export", goal: "Export selected rows", acceptanceCriteria: "Headers",
    stage: "plan", revision: 1, deviceWorktreePath: null, baseCommit: null, targetCommit: null,
    isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [], createdAt: "", updatedAt: "",
  };
  vi.mocked(getAgentPipeline).mockResolvedValue({ plans: [], runs: [], events: [], limits });
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="repo" tasks={[task, { ...task, id: "other", title: "JSON export",
      options: { priority: 0, confirmEach: false, collaboration: {
        developer: { engine: "antigravity", model: "gemini-4-neon" }, reviewer: { engine: "codex", model: null },
      } } }]} onOpenTask={vi.fn()} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: /Multi-model.*1/ }));
  expect(screen.queryByText("CSV export")).toBeNull();
  const search = screen.getByRole("searchbox");
  for (const keyword of ["NeON", "Antigravity", "Codex"]) {
    fireEvent.change(search, { target: { value: keyword } });
    expect(screen.getByText("JSON export")).toBeVisible();
  }
  fireEvent.change(search, { target: { value: "missing" } });
  expect(screen.queryByText("JSON export")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByText("CSV export")).toBeVisible();
  expect(screen.getByText("JSON export")).toBeVisible();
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

it("does not drain another page for a full window of recent events", async () => {
  const snapshot = submission(run);
  const events = Array.from({ length: 200 }, (_, index) => ({ ...snapshot.events[0], sequence: 1001 + index }));
  vi.mocked(getAgentPipeline).mockResolvedValueOnce({ ...snapshot, events }).mockResolvedValue({ ...snapshot, events: [] });
  const client = new QueryClient();
  render(<QueryClientProvider client={client}>
    <MissionPipeline projectPath="/workspace" repoKey="repo" taskId="task" />
  </QueryClientProvider>);
  await waitFor(() => expect(client.getQueryData<ProjectPipeline>(["agent-pipeline", "/workspace", "repo"])?.events).toEqual(events));
  expect(getAgentPipeline).toHaveBeenCalledOnce();
});

it("refills the latest window when retention removed a cached plan", async () => {
  const client = new QueryClient();
  const key = ["agent-pipeline", "/workspace", "repo"];
  const snapshot = submission(run);
  client.setQueryData(key, { ...snapshot, events: [{ ...snapshot.events[0], planId: "removed", sequence: 99 }] });
  vi.mocked(getAgentPipeline).mockImplementation((_, __, after) => Promise.resolve(after === 0 ? snapshot : { ...snapshot, events: [] }));
  render(<QueryClientProvider client={client}>
    <MissionPipeline projectPath="/workspace" repoKey="repo" taskId="task" />
  </QueryClientProvider>);
  await waitFor(() => expect(client.getQueryData<ProjectPipeline>(key)?.events).toEqual(snapshot.events));
  expect(getAgentPipeline).toHaveBeenCalledWith("/workspace", "repo", 99);
  expect(getAgentPipeline).toHaveBeenCalledWith("/workspace", "repo", 0);
});

it.each(["handoff", "pipeline"])("keeps the %s warning in place throughout a background retry", async source => {
  const client = new QueryClient();
  const data = submission({ ...run, state: "failed" });
  vi.mocked(getAgentPipeline).mockResolvedValue(data);
  if (source === "handoff") vi.mocked(getAgentPipelineHandoff).mockRejectedValue(new Error("offline"));
  else vi.mocked(getAgentPipeline).mockRejectedValue(new Error("offline"));

  const view = () => <QueryClientProvider client={client}>
    <MissionPipeline projectPath="/workspace" repoKey="repo" taskId="task" />
  </QueryClientProvider>;
  const { rerender } = render(view());
  const warning = await screen.findByRole("alert");
  const reload = within(warning).getByRole("button", { name: "Reload" });
  const panel = screen.getByRole("tabpanel");
  const key = source === "handoff" ? ["agent-pipeline-handoff", "/workspace", "repo", "task"]
    : ["agent-pipeline", "/workspace", "repo"];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  if (source === "handoff") vi.mocked(getAgentPipelineHandoff).mockImplementationOnce(async () => { await pending; return null; });
  else vi.mocked(getAgentPipeline).mockImplementationOnce(async () => { await pending; return data; });
  const retry = client.refetchQueries({ queryKey: key });
  expect(client.isFetching({ queryKey: key })).toBe(1);
  rerender(view());
  expect(screen.getByRole("alert")).toBe(warning);
  expect(reload).toBeEnabled();
  expect(screen.queryByText("Loading pipeline")).toBeNull();
  expect(screen.getByRole("tabpanel")).toBe(panel);
  await act(async () => { finish(); await retry; });
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("offers an immediate reload after checkout verification fails", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "completed" }));
  vi.mocked(getAgentPipelineHandoff).mockRejectedValue(new Error("unavailable"));
  renderPipeline();
  const alert = await screen.findByRole("alert");
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(null);
  fireEvent.click(within(alert).getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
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

it("keeps the current step by default and cancels only the confirmed attempt", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "running" }));
  vi.mocked(updateAgentPipeline).mockResolvedValue(true);
  renderPipeline();
  fireEvent.click(await screen.findByRole("button", { name: /Implement task.*Running/ }));
  const cancel = screen.getByRole("button", { name: "Cancel step" });
  expect(cancel).toHaveAttribute("data-variant", "danger");
  fireEvent.click(cancel);
  const dialog = screen.getByRole("dialog", { name: "Cancel this step?" });
  expect(within(dialog).getByText("Implement task")).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Keep step" })).toHaveFocus();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(updateAgentPipeline).not.toHaveBeenCalled();
  fireEvent.click(cancel);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel step" }));
  await waitFor(() => expect(updateAgentPipeline).toHaveBeenCalledExactlyOnceWith("/workspace", "repo", {
    kind: "cancel", runId: "run",
  }));
});

it("pauses and resumes the queue without cancelling the current step", async () => {
  const data = submission({ ...run, state: "running" });
  vi.mocked(getAgentPipeline).mockImplementation(() => Promise.resolve(data));
  vi.mocked(updateAgentPipeline).mockImplementation((_path, _repo, action) => {
    if (action.kind === "pause") data.plans = [{ ...data.plans[0], paused: action.paused }];
    return Promise.resolve(true);
  });
  renderPipeline();
  fireEvent.click(await screen.findByRole("button", { name: "Pause queue" }));
  fireEvent.click(await screen.findByRole("button", { name: "Resume queue" }));
  await waitFor(() => expect(updateAgentPipeline).toHaveBeenCalledTimes(2));
  expect(vi.mocked(updateAgentPipeline).mock.calls.map(call => call[2])).toEqual([true, false].map(paused => ({
    kind: "pause", planId: "plan", planVersion: 1, paused,
  })));
});

it("checks the checkout before restarting, never restarts cancelled work automatically", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({
    ...run, state: "cancelled", cancelRequested: true,
    resultJson: JSON.stringify({ error: "cancelled::The pipeline step was cancelled." }),
  }));
  const workspace = { headCommit: "head", fingerprint: "selected", dirtyFiles: ["cart.py"] };
  vi.mocked(inspectAgentPipelineRecovery).mockResolvedValueOnce({ workspace, requiresReapproval: true })
    .mockResolvedValueOnce({ workspace, requiresReapproval: false });
  vi.mocked(updateAgentPipeline).mockResolvedValue(true);
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline taskId="task" projectPath="/workspace" repoKey="repo" planning />
  </QueryClientProvider>);
  const restart = await screen.findByRole("button", { name: "Restart step" });
  expect(screen.getByText("Execution cancelled")).toBeVisible();
  expect(screen.queryByText(/The pipeline step was cancelled/)).toBeNull();
  expect(inspectAgentPipelineRecovery).not.toHaveBeenCalled();
  fireEvent.click(restart);
  await screen.findByText(/The checkout or approval changed/);
  expect(updateAgentPipeline).not.toHaveBeenCalled();
  fireEvent.click(restart);
  await waitFor(() => expect(updateAgentPipeline).toHaveBeenCalledExactlyOnceWith("/workspace", "repo", {
    kind: "recover", runId: "run", fingerprint: "selected", retry: true,
  }));
});

it("does not offer restart for a declined step", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "cancelled" }));
  renderPipeline();
  fireEvent.click(await screen.findByRole("button", { name: /Implement task.*Cancelled/ }));
  expect(screen.queryByRole("button", { name: "Restart step" })).toBeNull();
});

it("identifies an automatic corrective attempt without hiding history", async () => {
  const data = submission({ ...run, state: "completed" });
  data.runs.push({ ...run, id: "fix", attempt: 2, state: "running" });
  data.events.push({ ...data.events[0], sequence: 43, runId: "fix", kind: "rework" });
  vi.mocked(getAgentPipeline).mockResolvedValue(data);
  renderPipeline();
  expect(await screen.findByText("Automatic rework · round 1")).toBeVisible();
  expect(screen.getByText(/Retries: 1/)).toBeVisible();
  expect(screen.getByText(/Earlier attempts/)).toBeVisible();
});

it("keeps a reviewed interruption in history without asking for another checkout review", async () => {
  const data = submission({ ...run, state: "interrupted", recoveredAtMs: 1200 });
  data.runs.push({ ...run, id: "retry", attempt: 2, state: "completed" });
  vi.mocked(getAgentPipeline).mockResolvedValue(data);
  renderPipeline();
  fireEvent.click(await screen.findByText(/Earlier attempts/));
  expect(screen.getByRole("button", { name: /Attempt 1.*Interrupted · checkout reviewed/ })).toBeVisible();
  expect(screen.queryByText("Interrupted · review checkout")).toBeNull();
  expect(screen.queryByRole("button", { name: "Review interrupted run" })).toBeNull();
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
  const dialog = within(await screen.findByRole("dialog", { name: "Review interrupted run" }));
  expect(await dialog.findByText(/verified-fingerprint/)).toBeVisible();
  expect(dialog.getByText("source.ts")).toBeVisible();
  expect(dialog.getByText("Plan revision required")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Resume step" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Confirm review" }));
  await waitFor(() => expect(updateAgentPipeline).toHaveBeenCalledWith("/workspace", "repo", {
    kind: "recover", runId: "run", fingerprint: "verified-fingerprint", retry: false,
  }));
});

it("opens the interrupted task worktree for inspection without confirming recovery", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "interrupted" }));
  vi.mocked(inspectAgentPipelineRecovery).mockResolvedValueOnce({
    workspace: { headCommit: "head", fingerprint: "snapshot", dirtyFiles: ["source.ts"] }, requiresReapproval: true,
  });
  const viewChanges = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline taskId="task" projectPath="/workspace" repoKey="repo" onOpenCodeDiff={viewChanges} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Review interrupted run" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Review interrupted run" }));
  fireEvent.click(await dialog.findByRole("button", { name: "View local changes" }));
  expect(viewChanges).toHaveBeenCalledWith("/workspace/task", "local");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(updateAgentPipeline).not.toHaveBeenCalled();
});

it("dismisses without recovery and requires a fresh inspection after a stale confirmation", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "interrupted" }));
  const inspect = vi.mocked(inspectAgentPipelineRecovery);
  const workspace = { headCommit: "head", fingerprint: "before", dirtyFiles: [] };
  inspect.mockResolvedValue({ workspace, requiresReapproval: false });
  vi.mocked(updateAgentPipeline).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  renderPipeline();
  const review = await screen.findByRole("button", { name: "Review interrupted run" });
  fireEvent.click(review);
  await screen.findByText("Ready to resume");
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(updateAgentPipeline).not.toHaveBeenCalled();
  fireEvent.click(review);
  fireEvent.click(await screen.findByRole("button", { name: "Resume step" }));
  const refresh = await screen.findByRole("button", { name: "Check again" });
  expect(screen.queryByRole("button", { name: "Resume step" })).not.toBeInTheDocument();
  inspect.mockResolvedValueOnce({ workspace: { ...workspace, fingerprint: "after" }, requiresReapproval: false });
  fireEvent.click(refresh);
  await screen.findByText("after");
  fireEvent.click(screen.getByRole("button", { name: "Resume step" }));
  await waitFor(() => expect(updateAgentPipeline).toHaveBeenLastCalledWith("/workspace", "repo", {
    kind: "recover", runId: "run", fingerprint: "after", retry: true,
  }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("shows requested changes once, renders the report and asks before revising an observe-only plan", async () => {
  const report = [
    '::browser-complete{title="Checked browser access"}',
    "### Review findings", "", "**Issue** in the export.", "",
    "REWORK: Preserve quoted commas.", "VERDICT: REQUEST_CHANGES",
  ].join("\n");
  const data = submission({
    ...run, writes: false, state: "failed", decisionId: null,
    resultJson: JSON.stringify({
      context: { resumed: null, sources: [] }, artifactId: "review", executionStatus: "completed", exitCode: 0,
      verification: { classification: "missing_evidence" },
      specialistVerdict: "REQUEST_CHANGES", headCommit: "head", afterFingerprint: "fp",
    }),
  });
  data.policy = { autonomy: "L2", rollout: "observe", revision: 1 };
  vi.mocked(getAgentPipeline).mockResolvedValue(data);
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "plan", planVersion: 1, phase: "needs_changes", branch: null, headSha: "head", policy: data.policy,
    checkout: { headCommit: "head", fingerprint: "fp", dirtyFiles: [] },
    criteria: [], localTestRequired: false,
    steps: [{ ...completedStep, title: "Final review", state: "failed", verdict: "REQUEST_CHANGES", detail: report, artifactId: "review" }],
  });
  vi.mocked(getAgentOrchestratorArtifact).mockResolvedValue({
    id: "review", planId: "plan", stepId: run.stepId, delegationId: "delegation",
    targetRoleId: "reviewer", targetRoleLabel: "Reviewer", targetTool: "claude_code",
    mode: "read_only", title: "Review", content: report,
    beforeFingerprint: "fp", afterFingerprint: "fp", contractViolation: false,
    dirtyFilesDelta: [], crossEngine: false, createdAt: "2026-12-11",
  });
  vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({
    headCommit: "head", fingerprint: "fp", dirtyFiles: [],
  });
  const start = vi.fn();
  renderPipeline(start);
  expect(await screen.findByText("Preserve quoted commas.")).toBeVisible();
  expect(screen.queryByText("Missing acceptance evidence")).toBeNull();
  expect(screen.getByRole("button", { name: /Final review.*Needs rework/ })).toBeVisible();
  expect(screen.getByText(/Automatic fixes are off for this plan/)).toBeVisible();
  expect(screen.queryByText(/Review findings|REQUEST_CHANGES|browser-complete/)).toBeNull();
  const sourceButton = screen.getByRole("button", { name: "Context sources" });
  sourceButton.focus();
  fireEvent.click(sourceButton);
  const drawer = within(screen.getByRole("dialog", { name: /Context sources.*Final review/ }));
  expect(drawer.getByRole("tab", { name: "Context sources" })).toHaveAttribute("aria-selected", "true");
  expect(getAgentOrchestratorArtifact).not.toHaveBeenCalled();
  expect(computeWorkspaceDiffFingerprint).not.toHaveBeenCalled();
  fireEvent.keyDown(drawer.getByRole("tab", { name: "Context sources" }), { key: "ArrowLeft" });
  expect(drawer.getByRole("tab", { name: "Report" })).toHaveFocus();
  expect(await screen.findByRole("heading", { name: "Review findings" })).toBeVisible();
  expect(screen.getByText("Issue").tagName).toBe("STRONG");
  expect(screen.queryByText(/browser-complete/)).toBeNull();
  expect(screen.getByText("Native CLI turn completed · Exit code 0")).toBeVisible();
  fireEvent.scroll(drawer.getByRole("tabpanel"), { target: { scrollTop: 360 } });
  fireEvent.click(drawer.getByRole("tab", { name: "Context sources" }));
  expect(drawer.queryByText("Review findings")).toBeNull();
  expect(drawer.getByRole("tabpanel").scrollTop).toBe(0);
  fireEvent.click(drawer.getByRole("tab", { name: "Report" }));
  expect(drawer.getByRole("tabpanel").scrollTop).toBe(360);
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(sourceButton).toHaveFocus();
  fireEvent.click(screen.getByRole("tab", { name: "Verification" }));
  expect(screen.getByText("Preserve quoted commas.")).toBeVisible();
  expect(screen.queryByText(/Review findings|REQUEST_CHANGES|browser-complete/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Rework from review" }));
  const sheet = within(screen.getByRole("dialog"));
  expect(sheet.getByText("L2 · Confirm plan")).toBeVisible();
  expect(sheet.getByText("Observe and compare")).toBeVisible();
  expect(sheet.queryByText(/v—|No comparable evidence/)).toBeNull();
  expect(sheet.getByRole("textbox")).toHaveFocus();
  fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
  expect(start).not.toHaveBeenCalled();
});

it("shows the effective level and blocks confirmation if settings change while typing", async () => {
  const data = submission({ ...run, state: "completed" });
  data.policy = { autonomy: null, rollout: "auto", revision: 3 };
  data.testCommand = { program: "pnpm", args: ["test", "two words"] };
  vi.mocked(getAgentPipeline).mockResolvedValue(data);
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "plan", planVersion: 1, phase: "stale", branch: null, headSha: null, autonomy: "L2",
    checkout: { headCommit: null, fingerprint: "old", dirtyFiles: [] },
    criteria: [], localTestRequired: false, steps: [completedStep],
  });
  const onStart = vi.fn();
  const client = new QueryClient();
  const view = (taskLevel: "L3" | "L4") => <QueryClientProvider client={client}>
    <MissionPipeline taskId="task" projectPath="/workspace" repoKey="repo" taskLevel={taskLevel} onStart={onStart} />
  </QueryClientProvider>;
  const { rerender } = render(view("L3"));
  fireEvent.click(await screen.findByRole("button", { name: "Replan with current settings" }));
  const sheet = within(screen.getByRole("dialog"));
  expect(await sheet.findByText("Previously L2 · Confirm plan")).toBeVisible();
  expect(sheet.getByText("L3 · Auto-run")).toBeVisible();
  expect(sheet.getByText('pnpm test "two words"')).toBeVisible();
  expect(sheet.getByRole("button", { name: "Replan" })).toBeEnabled();
  fireEvent.change(sheet.getByRole("textbox"), { target: { value: "Retest export" } });
  rerender(view("L4"));
  expect(sheet.getByRole("textbox")).toHaveValue("Retest export");
  expect(sheet.getByRole("alert")).toHaveTextContent("Project settings changed");
  expect(sheet.getByRole("button", { name: "Replan" })).toBeDisabled();
  fireEvent.click(sheet.getByRole("button", { name: "Use updated settings" }));
  expect(sheet.getByRole("button", { name: "Replan" })).toBeEnabled();
  expect(sheet.getByRole("textbox")).toHaveValue("Retest export");
  expect(onStart).not.toHaveBeenCalled();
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
  const drawer = within(screen.getByRole("dialog"));
  expect(await drawer.findByText("Saved worker report")).toBeVisible();
  expect(drawer.getByRole("region", { name: "Report" })).toHaveFocus();
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(await screen.findByText("This report describes an earlier version of the worktree.")).toBeVisible();
  expect(screen.getByText(/failure count refers to individual tool calls/)).toBeVisible();
  expect(screen.getByText("Native CLI turn completed · Exit code 0")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /View run evidence.*Failed/ }));
  expect(screen.getByText("Exit code 1")).toBeVisible();
});

it("identifies a legacy worker's rejected CLI default once and explains how to replan", async () => {
  const error = "cli_failed::The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.";
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({
    ...run, engine: "codex", model: null, state: "blocked", resultJson: JSON.stringify({ providerFailure: "model_unavailable", error }),
  }));
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "plan", planVersion: 1, phase: "blocked", branch: null, headSha: null,
    checkout: { headCommit: null, fingerprint: "diff", dirtyFiles: [] },
    criteria: [], localTestRequired: false, steps: [{ ...completedStep, state: "blocked", detail: error }],
  });
  renderPipeline();
  expect(await screen.findByText(/Update Codex CLI.*replan/)).toBeVisible();
  expect(screen.getByText("Codex · gpt-6.3-astra")).toBeVisible();
  expect(screen.queryByText(/cli_failed::|not supported when using Codex/)).toBeNull();
});

it("shows the model recorded at worker launch", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, model: "gpt-6.2-sol", engine: "codex", state: "running" }));
  renderPipeline();
  expect(await screen.findByText("Codex · gpt-6.2-sol")).toBeVisible();
});

it.each([
  ["model_unavailable", "Model unavailable"],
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

const completedStep = {
  runId: run.id, stepId: run.stepId, state: "completed" as const, title: "Build",
  artifactId: null, exitCode: null, verdict: null, detail: null,
};

it.each([{ phase: "stale" as const }, { branch: "renamed" }, { steps: [{ ...completedStep, runId: "retry" }] }])(
  "rechecks delivery readiness before showing the draft PR preview %j", async change => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "completed" }));
  const verdict = passedP3Verdict({
    currentHeadCommit: "0123456",
    currentFingerprint: "tested-diff",
    canCreatePr: true,
  });
  const ready = {
    planId: "plan", planVersion: 1, phase: "ready_for_pr" as const, branch: "nodal/task",
    headSha: "0123456789abcdef0123456789abcdef01234567",
    checkout: { headCommit: "0123456", fingerprint: "tested-diff", dirtyFiles: [] },
    criteria: [], localTestRequired: true, steps: [completedStep], verdict,
  };
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(ready);
  vi.mocked(verifyAgentPrReadiness).mockResolvedValue({
    allowed: true,
    blockingReasons: [],
    headSha: ready.headSha,
    currentFingerprint: ready.checkout.fingerprint,
    verdictDigest: verdict.verdictDigest,
    verdict,
  });
  const openDraft = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline taskId="task" projectPath="/workspace" repoKey="repo" onOpenDraftPr={openDraft} />
  </QueryClientProvider>);
  const button = await screen.findByRole("button", { name: "Draft PR" });
  fireEvent.click(button);
  await waitFor(() => expect(openDraft).toHaveBeenCalledWith(expect.objectContaining({
    headSha: ready.headSha,
  })));
  expect(verifyAgentPrReadiness).toHaveBeenCalledWith(
    "/workspace",
    "repo",
    "task",
    ready.headSha,
    ready.checkout.fingerprint,
  );
  openDraft.mockClear();
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({ ...ready, ...change });
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent(/verified plan, branch or commit changed/);
  expect(openDraft).not.toHaveBeenCalled();
});

it("blocks Draft PR when handoff lacks a P3 verdict or backend PR gate rejects", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "completed" }));
  const legacyReady = {
    planId: "plan", planVersion: 1, phase: "ready_for_pr" as const, branch: "nodal/task",
    headSha: "0123456789abcdef0123456789abcdef01234567",
    checkout: { headCommit: "0123456", fingerprint: "tested-diff", dirtyFiles: [] },
    criteria: [], localTestRequired: true, steps: [completedStep],
  };
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(legacyReady);
  const openDraft = vi.fn();
  const client = new QueryClient();
  const { rerender } = render(<QueryClientProvider client={client}>
    <MissionPipeline taskId="task" projectPath="/workspace" repoKey="repo" onOpenDraftPr={openDraft} />
  </QueryClientProvider>);
  expect(await screen.findByText("Steps finished")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Draft PR" })).toBeNull();

  const verdict = passedP3Verdict({
    currentHeadCommit: "0123456",
    currentFingerprint: "tested-diff",
    canCreatePr: true,
  });
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({ ...legacyReady, verdict });
  vi.mocked(verifyAgentPrReadiness).mockResolvedValue({
    allowed: false,
    blockingReasons: ["head_changed::Worktree HEAD changed"],
    headSha: legacyReady.headSha,
    currentFingerprint: legacyReady.checkout.fingerprint,
    verdictDigest: verdict.verdictDigest,
    verdict,
  });
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["agent-pipeline-handoff", "/workspace", "repo", "task"] });
  });
  rerender(<QueryClientProvider client={client}>
    <MissionPipeline taskId="task" projectPath="/workspace" repoKey="repo" onOpenDraftPr={openDraft} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Draft PR" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/head_changed/);
  expect(openDraft).not.toHaveBeenCalled();
});

it.each([
  ["rework_stalled", /No new code changes/],
  ["rework_exhausted", /Two repair rounds/],
] as const)("shows %s and sends new information with the reviewed plan", async (kind, message) => {
  const data = submission({ ...run, state: "failed" });
  data.events.push({ ...data.events[0], sequence: 43, runId: run.id, kind });
  vi.mocked(getAgentPipeline).mockResolvedValue(data);
  const handoff = {
    planId: "plan", planVersion: 1, phase: "needs_changes" as const, branch: null, headSha: null,
    checkout: { headCommit: null, fingerprint: "same", dirtyFiles: [] },
    criteria: [], localTestRequired: false, steps: [{ ...completedStep, state: "failed" as const }],
    corrections: 4, starts: 12, goalVerified: false,
  };
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(handoff);
  const start = vi.fn();
  renderPipeline(start);
  expect(await screen.findByText(message)).toBeVisible();
  expect(await screen.findByText("Starts 12/16 · Corrections 4 · View settings")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Revise plan" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(/Additional requirements/), { target: { value: " Try a different parser " } });
  fireEvent.click(dialog.getByRole("button", { name: "Replan" }));
  await waitFor(() => expect(start).toHaveBeenCalledWith("plan", handoff, undefined, "Try a different parser"));
});

it("never reuses cached handoff evidence when a rework refresh fails", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "completed" }));
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "plan", planVersion: 1, phase: "stale", branch: null, headSha: null,
    checkout: { headCommit: null, fingerprint: "old", dirtyFiles: [] },
    criteria: [], localTestRequired: false, steps: [completedStep],
  });
  const start = vi.fn();
  renderPipeline(start);
  const button = await screen.findByRole("button", { name: "Revise plan" });
  vi.mocked(getAgentPipelineHandoff).mockRejectedValue(new Error("Checkout lost"));
  fireEvent.click(button);
  fireEvent.click(screen.getByRole("button", { name: "Replan" }));
  await screen.findByRole("button", { name: "Reload" });
  expect(start).not.toHaveBeenCalled();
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
  fireEvent.click(await screen.findByRole("radio", { name: "Workers and usage" }));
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
  fireEvent.click(screen.getByRole("radio", { name: "Workers and usage" }));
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
  fireEvent.click(await screen.findByRole("radio", { name: "Workers and usage" }));
  const usage = within(await screen.findByRole("region", { name: "Reported token usage" }));
  expect(usage.getByText("1 of 3 runs reported")).toBeVisible();
  expect(usage.getByText("Claude Code").closest("li")).toHaveTextContent(/107.*100%.*Unreported runs 1/);
  expect(usage.getByText("Google Antigravity").closest("li")).toHaveTextContent("Unreported");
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
    ({ ...snapshot.events[0], sequence, atMs: sequence * 1000, kind: ["paused", "unpaused", "late_result"][sequence] ?? "submitted" })) });
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="repo" tasks={[]} onOpenTask={vi.fn()} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("radio", { name: "Workers and usage" }));
  const log = await within(screen.getByRole("complementary")).findByRole("log");
  expect(screen.getAllByRole("log")).toHaveLength(1);
  expect(within(log).getAllByRole("listitem")).toHaveLength(4);
  expect(log.querySelector("time")).toHaveAttribute("datetime", new Date(5000).toISOString());
  const toggle = screen.getByRole("button", { name: "Show 2 more" });
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(within(log).getAllByRole("listitem")).toHaveLength(6);
  for (const label of ["Queue paused", "Queue resumed", "Late result ignored"]) {
    expect(within(log).getByText(label)).toBeVisible();
  }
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
  fireEvent.click(screen.getByRole("radio", { name: "Workers and usage" }));
  const workers = within(await screen.findByRole("region", { name: "Workers" }));
  expect(workers.getByText("Implement task", { selector: "strong" })).toBeVisible();
  fireEvent.click(workers.getByRole("button", { name: /Export/ }));
  expect(open).toHaveBeenCalledWith(task);
  fireEvent.click(workers.getByRole("button", { name: "Changes" }));
  expect(changes).toHaveBeenCalledWith("/workspace/task", "auto", {
    repo: "repo",
    revision: 1,
    taskId: "task",
    title: "Export",
  });
  fireEvent.click(within(screen.getByRole("log")).getByRole("button", { name: "Export" }));
  expect(open).toHaveBeenCalledTimes(2);
});

it.each([{ hasConversation: true }, { providerSessionId: "provider-run" }])("opens the worker for a projected or legacy result %j", async result => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({
    ...run, state: "completed", resultJson: JSON.stringify(result),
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
    runId: item.id, stepId: item.stepId, title: item === writer ? "Sum prices" : item === review ? "Read-only review" : "Run configured project tests",
    state: item.state, exitCode: item === test ? 0 : null, verdict: item === review ? "APPROVE" : null, artifactId: null, detail: null,
  }));
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "plan", planVersion: 1, phase: "verified", branch: "task", headSha: "head",
    checkout: { headCommit: "head", fingerprint: "current", dirtyFiles: ["cart.py"] },
    criteria: [], localTestRequired: true, steps,
    verdict: passedP3Verdict({
      currentHeadCommit: "head",
      currentFingerprint: "current",
      canCreatePr: false,
    }),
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
  expect(screen.getByRole("tabpanel")).not.toHaveAttribute("tabindex");
  const rows = within(screen.getByRole("tabpanel")).getAllByRole("button");
  expect(rows[0]).toHaveTextContent("Sum prices");
  expect(rows[1]).toHaveTextContent("Run local tests");
  expect(rows[2]).toHaveTextContent("Review code");
  fireEvent.keyDown(screen.getByRole("tab", { name: "Steps" }), { key: "ArrowRight" });
  expect(screen.getByRole("tab", { name: "Verification" })).toHaveFocus();
  expect(screen.getByText(/APPROVE/)).toBeVisible();
});

it("keeps a failed step open, hides prior attempt actions and excludes project editing from task actions", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ ...submission(run), runs: [
    run, { ...run, id: "latest", attempt: 2, state: "failed", resultJson: JSON.stringify({ error: "Expected 330" }) },
  ] });
  renderPipeline(vi.fn());
  expect(await screen.findByText("Expected 330")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Approve step" })).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Project settings" })).not.toBeInTheDocument();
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
  const panel = within(screen.getByRole("tabpanel"));
  const output = panel.getByRole("button", { name: "View live output" });
  const cancel = panel.getByRole("button", { name: "Cancel step" });
  expect(output.parentElement).toHaveClass("pipeline-step-actions");
  expect(output.parentElement?.lastElementChild).toBe(cancel);
  expect(cancel).toHaveClass("pipeline-step-cancel");
  fireEvent.click(output);
  expect(open).toHaveBeenCalledExactlyOnceWith("other");
  expect(updateAgentPipeline).not.toHaveBeenCalled();
});

it("sums decimal u64 reports exactly and excludes malformed or overflowing counts", () => {
  const values = ["18446744073709551615", "2", "18446744073709551616", "01", Number.MAX_SAFE_INTEGER + 1];
  render(<PipelineTokenUsage runs={values.map((totalTokens, index) => ({
    ...run, state: "completed", id: String(index), startedAtMs: 1, resultJson: JSON.stringify({ usage: { totalTokens } }),
  }))} />);
  expect(screen.getAllByText("18,446,744,073,709,551,617")).toHaveLength(2);
  expect(screen.getByText("2 of 5 runs reported")).toBeVisible();
  expect(screen.getByText("Invalid counts excluded: 3")).toBeVisible();
});

it("blocks approval until a workspace over the scan budget is readable again", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission(run));
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue({
    planId: "plan", planVersion: 1, phase: "waiting", branch: null, headSha: null,
    checkout: { headCommit: null, fingerprint: "unavailable", dirtyFiles: [], issue: "byte_limit" },
    criteria: [], localTestRequired: false, steps: [],
  });
  renderPipeline();
  const warning = await screen.findByRole("alert");
  expect(warning).toHaveTextContent("32 MiB");
  expect(screen.getByRole("button", { name: "Approve step" })).toBeDisabled();
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(null);
  fireEvent.click(within(warning).getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Approve step" })).toBeEnabled());
  expect(updateAgentPipeline).not.toHaveBeenCalled();
});

it("distinguishes a requested session from referenced summaries", async () => {
  const source = { stepId: "spec", engine: "codex", planVersion: 1, attempt: 2, runId: "old" };
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({
    ...run, state: "failed", resultJson: JSON.stringify({ context: {
      resumed: { ...source, engine: "claude_code", stepId: "write" }, sources: [source],
    } }),
  }));
  renderPipeline();
  fireEvent.click(await screen.findByRole("button", { name: "Context sources" }));
  expect(within(screen.getByRole("dialog")).queryByRole("tablist")).toBeNull();
  expect(screen.getByText("Session requested from write · Claude Code · v1 · attempt 2")).toBeVisible();
  expect(screen.getByText("spec · Codex · v1 · attempt 2")).toBeVisible();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("rejects unavailable verification even when every attempt matches", () => {
  const completed: PipelineRun = { ...run, state: "completed" };
  const current = submission(completed);
  const valid = {
    planId: "plan", planVersion: 1, phase: "verified" as const, branch: "branch", headSha: "head",
    checkout: { headCommit: "head", fingerprint: "valid", dirtyFiles: [] },
    criteria: [], localTestRequired: false, steps: [completedStep],
  };
  expect(matchesPipelineSubmission(current.plans[0], current.runs, valid)).toBe(true);
  expect(matchesPipelineSubmission(current.plans[0], current.runs, {
    ...valid, checkout: { ...valid.checkout, fingerprint: "unavailable" },
  })).toBe(false);
  expect(matchesPipelineSubmission(current.plans[0], current.runs, {
    ...valid, checkout: { ...valid.checkout, issue: "git" },
  })).toBe(false);
});

it("confirms a whole task stop separately and scopes it to the displayed version", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "running" }));
  vi.mocked(updateAgentPipeline).mockResolvedValue(true);
  renderPipeline();
  const stop = await screen.findByRole("button", { name: "Cancel entire task" });
  fireEvent.click(stop);
  const dialog = screen.getByRole("dialog", { name: "Cancel entire task" });
  expect(within(dialog).getByRole("button", { name: "Back to task" })).toHaveFocus();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(updateAgentPipeline).not.toHaveBeenCalled();
  fireEvent.click(stop);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel entire task" }));
  await waitFor(() => expect(updateAgentPipeline).toHaveBeenCalledExactlyOnceWith("/workspace", "repo", {
    kind: "cancel_task", planId: "plan", planVersion: 1,
  }));
});

it("orders the baseline before writes and never presents an existing failure as success", async () => {
  const sample: PipelineRun = { ...run, id: "base", stepId: "project-baseline", state: "completed", engine: "local_test" };
  expect(orderedPipelineRuns([run, sample], [{ id: run.stepId, dependsOn: [] }])[0]).toBe(sample);
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...sample, stepId: "project-tests",
    resultJson: JSON.stringify({ verification: { classification: "existing", failed: 1, count: 2 } }) }));
  renderPipeline();
  expect((await screen.findAllByText("Pre-existing failure")).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: /pull request/i })).toBeNull();
});

it("allows a new assignment only when every queued step is downstream of terminal failures", () => {
  const plan = { id: "plan", version: 1, steps: [
    { id: "test", dependsOn: [run.stepId] }, { id: "review", dependsOn: ["test"] },
  ] };
  const steps: PipelineRun[] = [{ ...run, state: "failed" }, { ...run, stepId: "review", state: "queued" },
    { ...run, stepId: "test", state: "queued" }];
  expect(canEditPipelineRevision(steps, plan)).toBe(true);
  expect(canEditPipelineRevision(steps, { ...plan, version: 2 })).toBe(false);
  expect(canEditPipelineRevision(steps, null)).toBe(false);
  expect(canEditPipelineRevision(steps, { ...plan, version: undefined })).toBe(false);
  for (const state of ["queued", "awaiting_approval", "running", "claimed", "interrupted"] as const) {
    expect(canEditPipelineRevision([...steps, { ...run, stepId: "unrelated", state }], plan)).toBe(false);
  }
});

it("opens the actual failing role and changes models on the next revision only", async () => {
  const collaboration = { developer: { engine: "antigravity" as const, model: "gemini-4-neon" },
    reviewer: { engine: "codex" as const, model: "gpt-5.4" } };
  const task: AgentTaskRecord = {
    id: "task", repoKey: "repo", title: "CSV export", goal: "Export selected rows", acceptanceCriteria: "Headers",
    stage: "plan", revision: 1, deviceWorktreePath: "/workspace/task", baseCommit: null, targetCommit: null,
    isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [], createdAt: "", updatedAt: "",
    options: { collaboration, priority: 0, confirmEach: false },
  };
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "failed", engine: "codex", writes: false, model: "gpt-5.4" }));
  const handoff = {
    planId: "plan", planVersion: 1, phase: "needs_changes" as const, branch: null, headSha: null,
    checkout: { headCommit: "head", fingerprint: "same", dirtyFiles: [] },
    criteria: [], localTestRequired: false, steps: [{ ...completedStep, state: "failed" as const, verdict: "REQUEST_CHANGES" }],
  };
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(handoff);
  const start = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline taskId="task" task={task} projectPath="/workspace" repoKey="repo" onStart={start}
      teamChoices={{ engines: ["codex", "antigravity"], catalogs: {}, load: vi.fn() }} />
  </QueryClientProvider>);
  const teamReview = await screen.findByRole("button", { name: /Read-only review.*gpt-5.4/ });
  expect(screen.getByRole("group", { name: "Assigned models" })).toContainElement(teamReview);
  fireEvent.click(teamReview);
  await waitFor(() => expect(document.activeElement).toHaveClass("pipeline-step-toggle"));
  fireEvent.click(screen.getByRole("button", { name: "Rework from review" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByRole("combobox", { name: "Pipeline reviewer" }), { target: { value: JSON.stringify(["codex", "gpt-5.4-mini"]) } });
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Save revision and replan" }));
  await waitFor(() => expect(start).toHaveBeenCalledWith("plan", handoff, undefined, undefined, {
    goal: task.goal, acceptanceCriteria: task.acceptanceCriteria,
    collaboration: { ...collaboration, reviewer: { engine: "codex", model: "gpt-5.4-mini" } },
  }));
  expect(task.options?.collaboration?.reviewer.model).toBe("gpt-5.4");
});

it("keeps changed requirements local until the user confirms a new revision", async () => {
  const task: AgentTaskRecord = {
    id: "task", repoKey: "repo", title: "CSV export", goal: "Export selected rows", acceptanceCriteria: "Headers",
    stage: "plan", revision: 1, deviceWorktreePath: "/workspace/task", baseCommit: null, targetCommit: null,
    isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [], createdAt: "", updatedAt: "",
  };
  vi.mocked(getAgentPipeline).mockResolvedValue(submission({ ...run, state: "failed" }));
  const handoff = {
    planId: "plan", planVersion: 1, phase: "needs_changes" as const, branch: null, headSha: null,
    checkout: { headCommit: "head", fingerprint: "same", dirtyFiles: [] },
    criteria: [], localTestRequired: false, steps: [{ ...completedStep, state: "failed" as const }],
  };
  vi.mocked(getAgentPipelineHandoff).mockResolvedValue(handoff);
  const start = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <MissionPipeline taskId="task" task={task} projectPath="/workspace" repoKey="repo" onStart={start} />
  </QueryClientProvider>);
  const change = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Revise plan" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByText("Edit requirements"));
    fireEvent.change(dialog.getByDisplayValue("Headers"), { target: { value: "Headers " } });
    expect(dialog.queryByRole("button", { name: "Save revision and replan" })).toBeNull();
    fireEvent.change(dialog.getByDisplayValue("Headers"), { target: { value: "UTF-8 headers" } });
    return dialog;
  };
  fireEvent.click((await change()).getByRole("button", { name: "Cancel" }));
  expect(start).not.toHaveBeenCalled();
  fireEvent.click((await change()).getByRole("button", { name: "Save revision and replan" }));
  await waitFor(() => expect(start).toHaveBeenCalledWith("plan", handoff, undefined, undefined,
    { goal: task.goal, acceptanceCriteria: "UTF-8 headers" }));
  expect(task.acceptanceCriteria).toBe("Headers");
});

it("accepts just a goal at L4 and records recovery consent only when auto is enabled", async () => {
  vi.mocked(getAgentPipeline).mockResolvedValue({ plans: [], runs: [], events: [], limits,
    policy: { revision: 2, autonomy: "L4", rollout: "auto" } });
  const start = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <TestBoard projectPath="/workspace" repoKey="goal-only" tasks={[]} onOpenTask={vi.fn()} onStartTask={start} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "New Task" }));
  const sheet = within(screen.getByRole("dialog"));
  expect(sheet.queryByRole("checkbox", { name: /cached dependencies/ })).toBeNull();
  fireEvent.click(sheet.getByRole("radio", { name: /L4/ }));
  expect(await sheet.findByRole("checkbox", { name: /cached dependencies/ })).toBeChecked();
  const cross = sheet.getByRole("checkbox", { name: /Allow task context/ });
  const online = sheet.getByRole("checkbox", { name: /Allow downloads/ });
  expect(cross).not.toBeChecked();
  expect(online).not.toBeChecked();
  fireEvent.click(cross);
  fireEvent.click(online);
  fireEvent.change(sheet.getByLabelText("Goal"), { target: { value: "Export CSV" } });
  fireEvent.click(sheet.getByRole("button", { name: "Create and Plan" }));
  await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({
    title: "Export CSV", goal: "Export CSV", acceptanceCriteria: "",
    options: { autonomy: "L4", autonomousRecovery: true, crossEngineRecovery: true, onlineDependencies: true, priority: 0, confirmEach: false },
  })));
});
