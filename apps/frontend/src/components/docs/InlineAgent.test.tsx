import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as models from "../../platform/agent-models";
import { docs } from "../../platform/docs";
import * as sessions from "../../platform/local-agent-sessions";
import { selectWorkspaceGeneration } from "../../platform/workspace-storage";
import * as storage from "../code-view/agents/agent-storage";
import { pipelineTaskDraft } from "../agents/pipeline-task-draft";
import { DocsContext } from "./handoff";
import { Session } from "./session";
import DocsWorkspace from "./DocsWorkspace";
import { parseProposal } from "./inline-assistant";

const root = { id: "doc1", key: "qa", name: null, path: "/private", watching: true, git: null };
const quote = "I cannot tell which account received the refund.";
const task = { kind: "task", title: "Show destination", goal: "Explain the refund", criteria: ["Show the last four digits"] };
const response = (proposal: unknown): models.AgentChatResponse => ({
  content: JSON.stringify(proposal), model: "test", provider: "openai", requestId: "test",
  latencyMs: 10, inputTokens: null, outputTokens: null, completedAt: "", finishReason: "stop",
});

async function setup(fromSelection = false, projectRoot?: string) {
  const forward = vi.fn().mockReturnValue(true);
  const send = vi.spyOn(models, "sendAgentChatCompletion").mockResolvedValue(response(task));
  const save = vi.spyOn(storage, "saveAgentTask").mockImplementation(task => Promise.resolve(task));
  const links = vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: [] });
  const read = vi.spyOn(docs, "read").mockResolvedValue({ text: "# Notes\n\n> " + quote + "\n\nPRIVATE", version: "1" });
  vi.spyOn(storage, "listAgentConnections").mockResolvedValue([{
    provider: "openai", id: "demo", name: "Demo", defaultModel: "test", availableModels: [],
    credentialRef: "test", endpoint: "https://example.invalid", confirmedHost: "example.invalid", createdAt: "", updatedAt: "",
  }]);
  vi.spyOn(docs, "folders").mockResolvedValue([root]);
  vi.spyOn(docs, "open").mockResolvedValue(root);
  vi.spyOn(docs, "list").mockResolvedValue({ entries: [], total: 0 });
  vi.spyOn(docs, "drafts").mockResolvedValue([]);
  vi.spyOn(docs, "revision").mockResolvedValue(1);
  localStorage.setItem("nodalstudio:docs-last", root.key);
  localStorage.setItem("nodalstudio:docs:qa", JSON.stringify({ tabs: [{ path: "notes.md", preview: true }] }));
  function Workspace() {
    const [session, register] = useState<Session>();
    return <DocsContext.Provider value={{
      repo: "shop", project: "Shop", projectRoot, canTask: true, session, register, forward, clear: vi.fn(),
      located: vi.fn(), openDocs: vi.fn(), openCode: vi.fn(),
    }}>
      <DocsWorkspace sidebarId="nav" sidebar={false} setSidebar={vi.fn()} quitRef={{ current: vi.fn() }}
        consumeReply={vi.fn()} openExternal={vi.fn()} onReview={vi.fn()} showDocs={vi.fn()} />
    </DocsContext.Provider>;
  }
  const client = new QueryClient();
  const tree = () => <QueryClientProvider client={client}><Workspace /></QueryClientProvider>;
  const view = render(tree());
  function reset() {
    selectWorkspaceGeneration("next");
    client.removeQueries({ queryKey: ["docs-conversations"] });
    view.rerender(tree());
  }
  const block = await screen.findByText(quote);
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(block);
  selection.removeAllRanges();
  selection.addRange(range);
  const open = screen.getByRole("button", { name: "Ask Agent" });
  if (fromSelection) {
    const box = new DOMRect(60, 100, 140, 20);
    vi.spyOn(block.closest(".docs-preview")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 500));
    Object.defineProperty(range, "getClientRects", { value: () => [box] });
    vi.spyOn(range, "cloneRange").mockReturnValue(range);
    const floating = () => document.querySelector(".docs-selection-agent");
    fireEvent.mouseUp(block, { button: 0 });
    await waitFor(() => expect(floating()).toHaveTextContent("Ask Agent"));
    expect(send).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "Ask Agent" })).toBeNull();
    fireEvent.keyDown(block, { key: "Escape" });
    expect(floating()).toBeNull();
    fireEvent.mouseUp(block, { button: 0 });
    await waitFor(() => expect(floating()).not.toBeNull());
    fireEvent.mouseDown(floating()!);
    fireEvent.click(floating()!);
    expect(floating()).toBeNull();
  } else fireEvent.click(open);
  const region = await screen.findByRole("region", { name: "Ask Agent" });
  const panel = within(region);
  expect(region.closest(".docs-preview")).not.toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  const input = () => panel.getByRole("textbox", { name: "Ask Agent" });
  const submit = async (message: string) => {
    fireEvent.change(input(), { target: { value: message } });
    await waitFor(() => expect(panel.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.keyDown(input(), { key: "Enter" });
  };
  return { panel, send, save, links, read, forward, input, submit, open, reset };
}
afterEach(() => {
  vi.restoreAllMocks();
  selectWorkspaceGeneration(null);
  window.getSelection()?.removeAllRanges();
  localStorage.clear();
});

it("opens the inline prompt from a mouse selection without sending or including surrounding text", async () => {
  const { submit, send } = await setup(true);
  expect(send).not.toHaveBeenCalled();
  await submit("Draft a task");
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(JSON.parse(send.mock.calls[0][0].messages[1].content)).toMatchObject({ source: { text: quote } });
});

it("uses the captured text only, respects composition and passes the reviewed previous result into the next turn", async () => {
  const { input, submit, panel, send, save, links, forward } = await setup();
  send.mockResolvedValueOnce(response({ kind: "answer", text: "Show destination [S1]" }));
  fireEvent.change(input(), { target: { value: "What is missing?" } });
  fireEvent.keyDown(input(), { key: "Enter", isComposing: true, keyCode: 229 });
  fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
  expect(send).not.toHaveBeenCalled();
  await submit("What is missing?");
  const make = await panel.findByRole("button", { name: "Draft a task" });
  expect(send.mock.calls[0][0].messages[1].content).not.toContain("PRIVATE");
  expect(send.mock.calls[0][0].messages[1].content).toContain(quote);
  fireEvent.click(make);
  expect(send).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(input(), { key: "Enter" });
  const confirm = await panel.findByRole("button", { name: "Save as draft" });
  expect(send.mock.calls[1][0].messages[1].content).toContain("Show destination [S1]");
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(panel.getByRole("button", { name: "Edit" }));
  fireEvent.change(panel.getByDisplayValue(task.goal), { target: { value: "Reviewed goal" } });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await panel.findByText(/Execution has not started/);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][0]).toMatchObject({ repoKey: "shop", goal: "Reviewed goal", stage: "plan" });
  expect(links).toHaveBeenCalledWith(expect.objectContaining({ kind: "bind" }));
  expect(JSON.stringify(save.mock.calls)).not.toContain(quote);
  expect(forward).not.toHaveBeenCalled();
});

it("stops without dismissing, ignores a late result and restores the draft after Escape", async () => {
  const { submit, panel, send, input, open } = await setup();
  const cancel = vi.spyOn(models, "cancelAgentChatRequest").mockResolvedValue(true);
  let finish!: (value: models.AgentChatResponse) => void;
  send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await submit("Remember this");
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  fireEvent.click(panel.getByRole("button", { name: "Stop" }));
  expect(cancel).toHaveBeenCalledWith(send.mock.calls[0][0].requestId);
  await act(async () => { finish(response(task)); await Promise.resolve(); });
  expect(input()).toHaveValue("Remember this");
  fireEvent.keyDown(input(), { key: "Escape" });
  expect(screen.queryByRole("region", { name: "Ask Agent" })).toBeNull();
  fireEvent.click(open);
  expect(await screen.findByRole("textbox", { name: "Ask Agent" })).toHaveValue("Remember this");
  expect(screen.queryByText(task.title)).toBeNull();
});

it("checks source freshness before confirming a handoff and sends the message only to the draft bridge", async () => {
  const { submit, send, panel, read, forward } = await setup();
  send.mockResolvedValueOnce(response({ kind: "chat", message: "Discuss the issue" }));
  await submit("Take to chat");
  const open = await panel.findByRole("button", { name: "Open conversation draft" });
  expect(forward).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({ text: "changed", version: "2" });
  fireEvent.click(open);
  await panel.findByRole("alert");
  expect(forward).not.toHaveBeenCalled();
  fireEvent.click(open);
  await waitFor(() => expect(forward).toHaveBeenCalledTimes(1));
  expect(forward.mock.calls[0][0]).toMatchObject({ kind: "chat", source: { text: quote }, draft: { message: "Discuss the issue" } });
});

it.each([false, true])("keeps the draft but retires the chat target on reset (verifying: %s)", async verifying => {
  const old: sessions.LocalAgentSession = {
    localSessionId: "prior", repositoryId: "shop", engine: "codex", profile: "default", source: "nodal",
    title: "Old discussion", cwd: "/shop", worktreePath: "/shop", updatedAt: 1, providerSessionId: "old",
    branch: null, roleId: null, taskId: null, compareRunId: null,
  };
  const list = vi.spyOn(sessions, "listLocalAgentSessions").mockResolvedValue([old]);
  const { submit, send, panel, read, forward, reset } = await setup(false, "/shop");
  send.mockResolvedValueOnce(response({ kind: "chat", message: "Discuss the issue" }));
  await submit("Take to chat");
  await panel.findByRole("option", { name: /Old discussion/ });
  const picker = panel.getByRole("combobox", { name: "Choose conversation" });
  const confirm = panel.getByRole("button", { name: "Open conversation draft" });
  fireEvent.change(picker, { target: { value: old.localSessionId } });
  expect(picker).toHaveValue(old.localSessionId);
  fireEvent.change(panel.getByDisplayValue("Discuss the issue"), { target: { value: "Reviewed draft" } });

  let finish!: () => void;
  if (verifying) {
    read.mockClear().mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ text: "# Notes\n\n> " + quote + "\n\nPRIVATE", version: "1" });
    }));
    fireEvent.click(confirm);
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
  }
  // An ID may be reused after reset. It still needs an explicit selection.
  list.mockResolvedValue(verifying ? [{ ...old, title: "New discussion", providerSessionId: "new" }] : []);
  reset();
  if (verifying) {
    await act(async () => { finish(); await Promise.resolve(); });
    await panel.findByRole("alert");
    await panel.findByRole("option", { name: /New discussion/ });
  }
  expect(forward).not.toHaveBeenCalled();
  expect(picker).toHaveValue("");
  expect(panel.getByDisplayValue("Reviewed draft")).toBeVisible();
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
  await waitFor(() => expect(forward).toHaveBeenCalledOnce());
  expect(forward.mock.calls[0][0]).toMatchObject({ draft: { message: "Reviewed draft", conversation: undefined } });
});

it("links only the selected task after rechecking the revision, without rewriting it", async () => {
  const { submit, send, panel, links, save } = await setup();
  const existing = pipelineTaskDraft({ title: "Refunds", goal: "Goal", acceptanceCriteria: "Case", repoKey: "shop" });
  vi.spyOn(storage, "listAgentTasks").mockResolvedValue([existing]);
  send.mockResolvedValueOnce(response({ kind: "link" }));
  await submit("Link this to my task");
  await panel.findByRole("option", { name: /Refunds/ });
  const confirm = panel.getByRole("button", { name: "Link source" });
  expect(confirm).toBeDisabled();
  fireEvent.change(panel.getByRole("combobox", { name: "Choose a task" }), { target: { value: existing.id } });
  fireEvent.click(confirm);
  await panel.findByText(/Source linked locally/);
  expect(save).not.toHaveBeenCalled();
  expect(links).toHaveBeenCalledWith(expect.objectContaining({ kind: "bind" }));
});

it("retries only the local link when saving the task itself succeeded", async () => {
  const { submit, panel, links, save } = await setup();
  await submit("Draft a task");
  const confirm = await panel.findByRole("button", { name: "Save as draft" });
  links.mockRejectedValueOnce(new Error("unavailable"));
  fireEvent.click(confirm);
  const retry = await panel.findByRole("button", { name: "Retry" });
  expect(save).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  await panel.findByText(/Execution has not started/);
  expect(save).toHaveBeenCalledTimes(1);
  expect(links.mock.calls.filter(([op]) => op?.kind === "bind")).toHaveLength(2);
});

it("never promotes malformed structured output into an action", () => {
  expect(parseProposal("plain **Markdown**")).toEqual({ kind: "answer", text: "plain **Markdown**" });
  expect(() => parseProposal('{"kind":"task","title":"unfinished"}')).toThrow("incomplete");
  expect(() => parseProposal('{"kind":"execute"}')).toThrow("incomplete");
});
