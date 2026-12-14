import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as cliDriver from "../../../platform/agent-cli-driver";
import type { AgentRunRecord } from "../../code-view/agents/agent-types";
import { listAgentRuns, resetInMemoryAgentStoreForTests, saveAgentRun } from "../../code-view/agents/agent-storage";
import { AgentTurnBubble } from "../sections/AgentTurnBubble";
import { NativeHistoryTurn } from "../sections/NativeHistoryTurn";
import { createAgentTurnsStore } from "../state/agent-turns-store";
import { NativeConversationImageScope } from "./native-image-context";

const imageUri = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAdsAAAAASUVORK5CYII=";

const markdown = [
  "验证结果",
  "====",
  "",
  "保留 ***重点***、_斜体_、~~旧值~~ 与 ``a ` b``。",
  "普通续行。  ",
  "显式换行。查阅 [构建报告][build] 和脚注[^verify]。",
  "",
  "3) 验证构建",
  "   - [x] 完成检查",
  "",
  "     ~~~text",
  "     nested code",
  "       kept indentation",
  "     ~~~",
  "",
  "> 引用了验证记录。",
  ">",
  "> > 二级引用 **包含格式**。",
  "",
  "| 检查 | 结果 |",
  "| :--- | ---: |",
  "| `a\\|b` | 已通过 |",
  "| 未填结果 |",
  "",
  "### 表格后的标题 | 保留",
  "",
  "    indented code",
  "",
  "[build]: https://example.com/build \"Build log\"",
  "[^verify]: 来源为本次验证。"
].join("\n");

const run: AgentRunRecord = {
  id: "run", repoKey: "repo", roleId: "lead", roleLabel: "Lead", mode: "native_agent",
  nativeTool: "codex", codexAppServer: true, isOverride: false,
  connectionId: null, connectionName: null, provider: null, model: null, endpointHost: null,
  baseCommit: null, targetCommit: null, prompt: "检查构建结果。",
  contextSummary: [], responseText: null, status: "running", errorMessage: null, errorCode: null,
  startedAt: "2026-12-10T00:00:00Z", completedAt: null,
};

const activity = {
  id: "command", label: "command_execution", category: "command_execution",
  phase: "failed", detail: "printf fixture", exitCode: 7,
  output: "\x1b[31mfixture stdout\x1b[0m\n<img src=x onerror=alert(1)>",
} as const;

it("keeps the interruption visible even when a crashed step produced no output", () => {
  const view = render(<AgentTurnBubble run={{ ...run, status: "interrupted" }} repoKey="repo" sessionId="session"
    turnsStore={createAgentTurnsStore()} knownTables={[]} activeWorktreePath="" forwardMenuReplyText={null}
    onCopy={vi.fn()} onToggleForwardMenu={vi.fn()} />);
  expect(view.getByText("Interrupted")).toBeVisible();
});

function renderLiveTurn() {
  const store = createAgentTurnsStore();
  const requestId = "request";
  store.getState().startTurn({
    requestId, runId: run.id, repoKey: "repo", workspaceScopeKey: "repo", sessionId: "session",
    sessionToolKey: "codex", tool: "codex", prompt: run.prompt, text: "", thinkingText: "",
    toolsUsed: [], startedAtMs: 0, nativeTurnId: "native-turn",
  });
  const view = render(<AgentTurnBubble run={run} repoKey="repo" sessionId="session" turnsStore={store}
    knownTables={[]} activeWorktreePath="" forwardMenuReplyText={null} onCopy={vi.fn()} onToggleForwardMenu={vi.fn()} />);
  const message = (id: string, text: string, phase?: "commentary" | "partial_answer" | "final_answer") => {
    act(() => store.getState().applyCodexEvent({ requestId, kind: "message", item: { id, text, phase } }));
  };
  return { ...view, store, requestId, message };
}

function expectRichMarkdown(container: HTMLElement) {
  const view = within(container);
  expect(view.getByRole("heading", { name: "验证结果", level: 1 })).toBeVisible();
  expect(view.getByRole("heading", { name: "表格后的标题 | 保留", level: 3 })).toBeVisible();
  expect(container.querySelector("em strong, strong em")).toHaveTextContent("重点");
  expect(container.querySelector("del")).toHaveTextContent("旧值");
  expect(view.getByText("a ` b")).toBeVisible();
  expect(container.querySelectorAll(".agent-renderer-p br")).toHaveLength(1);
  expect(container.querySelector("ol[start='3'] ul .agent-renderer-task-box")).toHaveAttribute("data-checked", "true");
  expect(container.querySelector("ol[start='3'] pre")).toHaveTextContent("nested code");
  expect(container.querySelector("blockquote blockquote strong")).toHaveTextContent("包含格式");
  expect(within(view.getByRole("table")).getAllByRole("columnheader")).toHaveLength(2);
  expect(within(view.getByRole("table")).getByRole("cell", { name: "a|b" })).toBeVisible();
  expect(view.getByRole("link", { name: "构建报告" })).toHaveAttribute("href", "https://example.com/build");
  const reference = view.getByRole("doc-noteref");
  const footnote = container.querySelector("[role='doc-endnotes'] li");
  expect(reference).toHaveAttribute("href", `#${footnote?.id}`);
  expect(footnote).toHaveTextContent("来源为本次验证。");
  expect(view.getByText("indented code")).toBeVisible();
}

function expectCommandOutput(container: HTMLElement) {
  const view = within(container);
  fireEvent.click(view.getByRole("button", { name: /Run command|Turn activity/ }));
  fireEvent.click(view.getByText("Tool output"));
  expect(view.getByText("Exit code 7")).toBeVisible();
  const output = container.querySelector(".agents-tool-output pre");
  expect(output?.textContent).toBe("fixture stdout\n<img src=x onerror=alert(1)>");
  expect(output?.querySelector("img")).toBeNull();
}

afterEach(cleanup);

describe("Codex conversation rendering parity", () => {
  it("renders streamed Markdown and command output through the live turn", () => {
    const live = renderLiveTurn();
    expect(live.getByRole("article", { name: "You" })).toHaveClass("agents-chat-bubble-user");
    expect(live.getByRole("article", { name: "Lead" })).toHaveClass("agents-chat-bubble-assistant");
    live.message("progress", "正在 **检查**。", "commentary");
    expect(live.container.querySelector(".agents-native-progress strong")).toHaveTextContent("检查");
    live.message("answer", markdown, "final_answer");
    act(() => {
      live.store.getState().applyCliEvent({ requestId: live.requestId, kind: "tool", toolName: activity.label,
        toolActivity: { ...activity, phase: "running", exitCode: undefined, output: "first chunk" } });
      live.store.getState().applyCliEvent({ requestId: live.requestId, kind: "tool", toolName: activity.label, toolActivity: activity });
    });
    expectRichMarkdown(live.container);
    expectCommandOutput(live.container);
  });

  it("renders the same Markdown and tool output in a read-only native turn", () => {
    const { container } = render(<NativeHistoryTurn engineLabel="Codex" onCopy={vi.fn()} turn={{
      id: "native-turn",
      items: [
        { id: "user", role: "user", text: run.prompt },
        { id: "answer", role: "assistant", text: markdown },
      ],
      codex: { phases: { answer: "final_answer" }, toolActivities: [activity] },
    }} />);
    expectRichMarkdown(container);
    expectCommandOutput(container);
    expect(within(container).queryByRole("button", { name: /Send to Terminal|Open in Query/ })).toBeNull();
  });

  it.each(["Codex", "Claude Code", "Antigravity"])("renders pasted and generated images in %s history, including image-only messages", (engineLabel) => {
    const view = render(<NativeHistoryTurn engineLabel={engineLabel} onCopy={vi.fn()} turn={{
      id: "images", items: [
        { id: "pasted", role: "user", text: "", images: [imageUri] },
        { id: "generated", role: "assistant", text: "", images: [imageUri, null] },
      ],
      codex: engineLabel === "Codex" ? { phases: {} } : undefined,
    }} />);
    for (const name of ["You", engineLabel]) {
      expect(within(view.getByRole("article", { name })).getByRole("img", { name: "Conversation image" })).toHaveAttribute("src", imageUri);
    }
    expect(view.getByText("Image unavailable in this history")).toBeVisible();
  });

  it("uses the selected conversation when loading an output file outside the worktree", async () => {
    const spy = vi.spyOn(cliDriver, "readAgentPreviewImage").mockResolvedValue(imageUri);
    try {
      const conversation = { projectPath: "/workspace", localSessionId: "local" };
      const path = "/profile/visualizations/2026/12/10/session/report.png";
      const view = render(<NativeConversationImageScope.Provider value={conversation}>
        <NativeHistoryTurn engineLabel="Codex" worktreePath="/workspace" onCopy={vi.fn()} turn={{
          id: "report", items: [{ id: "answer", role: "assistant", text: `Preview ![Report](${path}).` }],
        }} />
      </NativeConversationImageScope.Provider>);
      expect(await view.findByRole("img", { name: "Report" })).toHaveAttribute("src", imageUri);
      expect(spy).toHaveBeenCalledWith("/workspace", path, conversation);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps live image events out of reply text", () => {
    const live = renderLiveTurn();
    act(() => {
      live.store.getState().applyCliEvent({ requestId: live.requestId, kind: "image", text: imageUri });
    });
    expect(live.getByRole("img", { name: "Conversation image" })).toBeVisible();
    expect(live.store.getState().byRequestId[live.requestId].text).toBe("");
  });

  it("groups native progress and tool output above the reply and copies the reply by itself", () => {
    const onCopy = vi.fn();
    const view = render(<NativeHistoryTurn engineLabel="Codex" onCopy={onCopy} turn={{
      id: "native-turn",
      items: [
        { id: "user", role: "user", text: "Check the layout" },
        { id: "progress", role: "assistant", text: "Checking the **layout**." },
        { id: "browser", role: "assistant", text: '::browser-complete{title="Verified both conversation views"}' },
        { id: "answer", role: "assistant", text: "## Layout verified" },
      ],
      codex: { phases: { progress: "commentary", browser: "commentary", answer: "final_answer" }, toolActivities: [activity] },
    }} />);
    const user = view.getByRole("article", { name: "You" });
    const assistant = view.getByRole("article", { name: "Codex" });
    expect(user).toHaveClass("agents-chat-bubble-user");
    expect(assistant).toHaveClass("agents-chat-bubble-assistant");
    expect(view.getAllByRole("article")).toEqual([user, assistant]);
    const reply = within(assistant);
    const activityToggle = reply.getByRole("button", { name: /Turn activity/ });
    expect(activityToggle).toHaveAttribute("aria-expanded", "false");
    expect(reply.getByRole("heading", { name: "Layout verified" })).toBeVisible();
    expect(reply.queryByText(/Checking the/)).not.toBeInTheDocument();
    fireEvent.click(activityToggle);
    expect(reply.getByText("Browser · Verified both conversation views")).toBeVisible();
    expect(reply.getByText("layout", { selector: "strong" })).toBeVisible();
    expect(reply.queryByText(/::browser-complete/u)).not.toBeInTheDocument();
    fireEvent.click(reply.getByRole("button", { name: "Copy reply" }));
    expect(onCopy).toHaveBeenCalledWith("## Layout verified");
  });

  it("keeps history messages ordered across a user follow-up within the native turn", () => {
    const view = render(<NativeHistoryTurn engineLabel="Codex" onCopy={vi.fn()} turn={{
      id: "steered-turn",
      items: [
        { id: "user", role: "user", text: "Check the build" },
        { id: "first", role: "assistant", text: "Build succeeded" },
        { id: "follow-up", role: "user", text: "Check the installer as well" },
        { id: "second", role: "assistant", text: "Installer verified" },
      ],
      codex: { phases: { first: "partial_answer", second: "final_answer" } },
    }} />);
    expect(view.getAllByRole("article").map((article) => article.dataset.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(view.getAllByRole("article", { name: "Codex" })[0]).toHaveTextContent("Build succeeded");
    expect(view.getAllByRole("article", { name: "Codex" })[1]).toHaveTextContent("Installer verified");
  });

  it("keeps incomplete fences inside their own native message when another item starts", () => {
    const live = renderLiveTurn();
    live.message("partial", "```text\nunfinished", "partial_answer");
    expect(live.container.querySelector(".agent-code-card-live")).not.toBeNull();
    live.message("final", "## Separate final answer", "final_answer");
    expect(live.getByRole("heading", { name: "Separate final answer" })).toBeVisible();
    expect(live.container.querySelector(".agent-code-card-live")).toBeNull();
    expect(live.container.querySelector(".agent-code-card pre")).not.toHaveTextContent("Separate final answer");
  });

  it("uses an unlabelled reply from older Codex sessions as the answer", () => {
    const live = renderLiveTurn();
    live.message("commentary", "Checking the old session.", "commentary");
    live.message("legacy-answer", "## Saved without a phase");
    expect(live.getByRole("heading", { name: "Saved without a phase" })).toBeVisible();
    expect(live.container.querySelector(".agents-native-progress")).toHaveTextContent("Checking the old session.");
  });

  it("keeps the tool receipt in run storage and reads the output from native history", async () => {
    resetInMemoryAgentStoreForTests();
    try {
      await saveAgentRun({ ...run, status: "completed", toolActivities: [activity] });
      const [saved] = await listAgentRuns(run.repoKey);
      expect(saved.toolActivities?.[0]).toMatchObject({ id: activity.id, exitCode: 7 });
      expect(saved.toolActivities?.[0]).not.toHaveProperty("output");
    } finally {
      resetInMemoryAgentStoreForTests();
    }
  });
});
