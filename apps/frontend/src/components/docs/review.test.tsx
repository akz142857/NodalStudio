import { act, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as delivery from "../../platform/delivery-evidence";
import * as pipeline from "../../platform/agent-pipeline";
import * as models from "../../platform/agent-models";
import { docs, type Root, type TaskSource } from "../../platform/docs";
import * as storage from "../code-view/agents/agent-storage";
import { pipelineTaskDraft } from "../agents/pipeline-task-draft";
import { comparisonLines, locateSelection, numericDifference } from "./comparison";
import { DocsContext } from "./handoff";
import DocsWorkspace from "./DocsWorkspace";
import { Session } from "./session";
import { inspectMoves } from "./move-impact";

const root: Root = { key: "d", id: "r", name: null, watching: true, path: "/docs", git: null };
const phrase = "离线模式下，单个音频文件最长支持 60 分钟。";
const guide = phrase.replace("60", "30");
const source: TaskSource = { repo: "audio", task: "t", revision: 1, version: "1", folder: "d", path: "spec.md", line: 3 };
const record = pipelineTaskDraft({ title: "Limits", goal: phrase, acceptanceCriteria: "accept 60", repoKey: "audio" }, "t");

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  window.getSelection()?.removeAllRanges();
});

async function workspace(links: TaskSource[] = [], text = "# Spec\n\n" + phrase + "\n\nPrivate") {
  const session = new Session();
  session.root = root;
  session.folders = [root];
  const read = vi.spyOn(docs, "read").mockImplementation((_, path) => Promise.resolve({
    text: path === "guide.md" ? "# Guide\n\n" + guide + "\nPRIVATE" : text, version: "1",
  }));
  vi.spyOn(docs, "revision").mockResolvedValue(1);
  vi.spyOn(docs, "folders").mockResolvedValue([root]);
  vi.spyOn(docs, "list").mockResolvedValue({ total: 1, entries: [{ path: "spec.md", folder: false }] });
  vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: links });
  vi.spyOn(docs, "search").mockImplementation((_, _id, _term, byName) =>
    Promise.resolve({ hits: byName ? [] : [{ path: "guide.md", line: 3, snippet: guide }], partial: false }));
  const save = vi.spyOn(storage, "saveAgentTask").mockImplementation(draft => Promise.resolve(draft));
  const send = vi.spyOn(models, "sendAgentChatCompletion");
  vi.spyOn(storage, "listAgentConnections").mockResolvedValue([]);
  vi.spyOn(storage, "listAgentTasks").mockResolvedValue([record]);
  await session.open("spec.md");
  const back = vi.fn();
  const update = vi.fn();
  const client = new QueryClient();
  const ui = (repo: string | undefined) => <QueryClientProvider client={client}>
    <DocsContext.Provider value={{
      session, repo, project: repo, canTask: !!repo, projectRoot: repo && "/" + repo,
      located: vi.fn(), register: vi.fn(), clear: vi.fn(), openCode: vi.fn(),
      openDocs: vi.fn(), forward: vi.fn(), returnToTask: back, updateDocument: update,
    }}>
      <DocsWorkspace sidebarId="nav" sidebar={false} setSidebar={vi.fn()} quitRef={{ current: vi.fn() }}
        consumeReply={vi.fn()} openExternal={vi.fn()} onReview={vi.fn()} showDocs={vi.fn()} />
    </DocsContext.Provider>
  </QueryClientProvider>;
  const view = render(ui("audio"));
  function pick(keyboard = false) {
    const block = screen.getAllByText(phrase)[0];
    const article = block.closest<HTMLElement>(".docs-preview")!;
    article.focus();
    const range = document.createRange();
    range.selectNodeContents(block);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    if (keyboard) {
      fireEvent.keyDown(article, { key: "F10", shiftKey: true, isComposing: true });
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.keyDown(article, { key: "F10", shiftKey: true });
    } else fireEvent.contextMenu(block);
  }
  return { pick, back, update, read, send, save, session, project: (repo?: string) => view.rerender(ui(repo)) };
}

it("creates only one local draft without calling a model, re-confirming after a project change", async () => {
  const { pick, send, save, project, back } = await workspace();
  pick(true);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Create task" }));
  const goal = await screen.findByRole("textbox", { name: "Goal" });
  expect(goal).toHaveValue(phrase);
  const submit = screen.getByRole("button", { name: "Save as draft" });
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox", { name: "Acceptance criteria" }), { target: { value: "one minute" } });
  project();
  expect(screen.getByText("Choose a code project first")).toBeVisible();
  expect(submit).toBeDisabled();
  project("other");
  expect(submit).toBeDisabled();
  expect(goal).toHaveValue(phrase);
  fireEvent.click(screen.getByRole("button", { name: "Confirm other" }));
  fireEvent.click(submit);
  fireEvent.click(submit);
  await screen.findByText(/Task draft saved/);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ goal: phrase, repoKey: "other", stage: "plan" }));
  const binding = vi.mocked(docs.links).mock.calls.map(([change]) => change).find(change => change?.kind === "bind");
  expect(binding).toMatchObject({ kind: "bind",
    source: { path: "spec.md", line: 3, repo: "other", range: { from: 8, to: 8 + phrase.length } } });
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Return to task" }));
  expect(back).toHaveBeenCalledWith(expect.objectContaining({ repo: "other", revision: 1 }));
});

it("blocks a changed excerpt and lets Escape dismiss the draft with no side effects", async () => {
  const { pick, save, read, send } = await workspace();
  pick();
  fireEvent.click(screen.getByRole("menuitem", { name: "Create task" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "Acceptance criteria" }), { target: { value: "test" } });
  read.mockResolvedValue({ version: "2", text: guide });
  fireEvent.click(screen.getByRole("button", { name: "Save as draft" }));
  await screen.findByText(/A source or target changed/);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "Goal" })).toBeNull();
  expect(save).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("asks to confirm ambiguous preview text in source instead of using the whole document", async () => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
  onTestFinished(() => {
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  });
  const { pick, save } = await workspace([], phrase + "\n\n" + phrase);
  pick();
  fireEvent.click(screen.getByRole("menuitem", { name: "Create task" }));
  fireEvent.click(await screen.findByRole("button", { name: "Confirm range in source" }));
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent(phrase));
  expect(save).not.toHaveBeenCalled();
});

it("keeps the comparison local and uses only the original selection for a task", async () => {
  const { pick, send } = await workspace();
  pick();
  fireEvent.click(screen.getByRole("menuitem", { name: "Find evidence" }));
  await screen.findByText("Different values · Check context");
  const panel = within(screen.getByRole("complementary", { name: "Find evidence" }));
  expect(panel.getByText(guide)).toBeVisible();
  expect(panel.getByText(/guide.md · L3/)).toBeVisible();
  expect(panel.queryByText(/PRIVATE/)).toBeNull();
  fireEvent.click(panel.getByRole("checkbox"));
  expect(panel.getByText("Review Agent sources (2)")).toBeVisible();
  fireEvent.click(panel.getByText("Create task from selection"));
  expect(screen.getByRole("textbox", { name: "Goal" })).toHaveValue(phrase);
  expect(send).not.toHaveBeenCalled();
});

it("shows the linked revision only for the current project and never applies historical evidence", async () => {
  const { back, project } = await workspace([{ ...source, version: "old" }]);
  fireEvent.click(await screen.findByRole("button", { name: "Linked tasks" }));
  await screen.findByText(/Historical link/);
  expect(screen.queryByText("Find affected documents")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Return to task/ }));
  expect(back).toHaveBeenCalledWith({ repo: "audio", taskId: "t", revision: 1, title: "Limits" });
  project("other");
  expect(screen.queryByText("Limits")).toBeNull();
  expect(screen.queryByRole("button", { name: "Linked tasks" })).toBeNull();
});

it("exposes failed conditions from the Agents verdict and does not offer writeback", async () => {
  const { update } = await workspace([source]);
  vi.mocked(storage.listAgentTasks).mockResolvedValue([{ ...record, deviceWorktreePath: "/work" }]);
  const plan = { taskId: "t", repoKey: "audio", planId: "p", planVersion: 1 };
  vi.spyOn(pipeline, "getAgentPipeline").mockResolvedValue({ plans: [plan], runs: [] } as unknown as pipeline.ProjectPipeline);
  vi.spyOn(pipeline, "getAgentPipelineHandoff").mockResolvedValue({
    ...plan, taskRevision: 1, taskGoal: phrase, worktreePath: "/work", steps: [], phase: "needs_changes",
    checkout: { headCommit: "head", fingerprint: "d" }, verdict: {
      criteria: [{ criterionId: "AC-01", status: "failed", failureReasons: ["Import was truncated"] }],
      canWritebackDocs: false, legacyRecordNeedsReverification: false,
    },
  } as unknown as pipeline.PipelineHandoff);
  fireEvent.click(await screen.findByRole("button", { name: "Linked tasks" }));
  fireEvent.click(await screen.findByRole("button", { name: /Acceptance criteria/ }));
  await screen.findByText("Import was truncated");
  expect(screen.queryByText("Find affected documents")).toBeNull();
  expect(update).not.toHaveBeenCalled();
});

it("limits numeric warnings to one measurement with matching object, qualifiers and unit", () => {
  expect(numericDifference(phrase, guide)).toBe(true);
  for (const other of [phrase, guide.replace("分钟", "秒"), guide.replace("离线", "在线"), "2025 年 30 分钟",
    "单个文件 30 分钟", "离线模式下，单个音频文件最长支持约 30 分钟。"]) expect(numericDifference(phrase, other)).toBe(false);
  expect(locateSelection("a\na", { text: "a" })).toBeUndefined();
  expect(locateSelection("a\na", { text: "a", range: { from: 2, to: 3 } })?.line).toBe(2);
  const file = { path: "a.md", version: "1", text: "first\nlast", line: 1, revision: 0, range: { from: 0, to: 10 } };
  const rows = comparisonLines({ ...file, path: "b.md" }, [file], ["last"]);
  expect(rows.candidates[0].source.range).toEqual({ from: 6, to: 10 });
});

it("checks incoming and outgoing links, skips code fences, and warns on partial results", async () => {
  const session = new Session();
  session.root = root;
  vi.spyOn(docs, "search").mockResolvedValue({ partial: true, hits: [
    { path: "intro.md", snippet: "[see](spec.md)", line: 1 },
    { path: "other.md", snippet: "[[spec]]", line: 3 },
  ] });
  vi.spyOn(docs, "read").mockResolvedValue({ version: "1", text: "![image](file.png)\n~~~\n[text](notes.md)\n~~~" });
  const report = await inspectMoves(session, root, [{ path: "spec.md", target: "archive/spec.md" }], new AbortController().signal);
  expect(report).toEqual({ incoming: ["intro.md · L1"], outgoing: ["spec.md · L1 → file.png"],
    ambiguous: ["other.md · L3"], partial: true });
});

it("does not silently turn an unsaved selection into a persistent source", async () => {
  const { session, save } = await workspace();
  vi.spyOn(docs, "backup").mockResolvedValue();
  vi.spyOn(docs, "save").mockResolvedValue({ version: "2", text: phrase });
  act(() => session.edit(session.active!, phrase));
  const block = screen.getByText(phrase);
  const range = document.createRange();
  range.selectNodeContents(block);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.contextMenu(block);
  fireEvent.click(screen.getByRole("menuitem", { name: "Create task" }));
  await waitFor(() => expect(screen.getByText(/To link to an existing task/)).toBeVisible());
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(save).not.toHaveBeenCalled();
  await act(() => session.flush().then(() => undefined));
});

it("requires live acceptance and the unchanged linked source before handing a criterion to Docs", async () => {
  const { update, read } = await workspace([source]);
  vi.mocked(storage.listAgentTasks).mockResolvedValue([{ ...record, deviceWorktreePath: "/work" }]);
  const plan = { taskId: "t", repoKey: "audio", planId: "p", planVersion: 1 };
  const run = { id: "run", stepId: "review", state: "completed", planId: "p", planVersion: 1,
    engine: "codex", writes: false, attempt: 1, updatedAtMs: 123456789 };
  vi.spyOn(pipeline, "getAgentPipeline").mockResolvedValue({ plans: [plan], runs: [run] } as unknown as pipeline.ProjectPipeline);
  vi.spyOn(pipeline, "getAgentPipelineHandoff").mockResolvedValue({
    ...plan, taskRevision: 1, taskGoal: phrase, worktreePath: "/work", phase: "verified", goalVerified: true,
    criteria: ["accept 60"], steps: [{ stepId: "review", runId: "run", state: "completed",
      review: { headCommit: "head" }, artifactId: "proof" }],
    checkout: { headCommit: "head", fingerprint: "d" },
    verdict: { criteria: [{ criterionId: "AC-01", status: "passed", definitionDigest: "hash" }],
      canWritebackDocs: true, legacyRecordNeedsReverification: false },
  } as unknown as pipeline.PipelineHandoff);
  const gate = vi.spyOn(delivery, "verifyAgentDocsWriteback").mockResolvedValue({
    allowed: true, currentFingerprint: "d",
  } as Awaited<ReturnType<typeof delivery.verifyAgentDocsWriteback>>);
  fireEvent.click(await screen.findByRole("button", { name: "Linked tasks" }));
  fireEvent.click(await screen.findByRole("button", { name: /Acceptance criteria/ }));
  const action = await screen.findByText("Find affected documents");
  fireEvent.click(action);
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  expect(gate).toHaveBeenCalledWith("/audio", "audio", "t", [{ criterionId: "AC-01", definitionDigest: "hash" }], "d");
  expect(update.mock.calls[0][0]).toMatchObject({ text: "accept 60", findRelated: "Limits" });
  read.mockResolvedValue({ text: "different", version: "2" });
  fireEvent.click(action);
  await screen.findByText(/A source or target changed/);
  expect(update).toHaveBeenCalledTimes(1);
});
