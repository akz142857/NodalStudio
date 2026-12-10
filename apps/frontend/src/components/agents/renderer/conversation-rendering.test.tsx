import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRunRecord } from "../../code-view/agents/agent-types";
import { listAgentRuns, resetInMemoryAgentStoreForTests, saveAgentRun } from "../../code-view/agents/agent-storage";
import { AgentTurnBubble } from "../sections/AgentTurnBubble";
import { NativeHistoryTurn } from "../sections/NativeHistoryTurn";
import { createAgentTurnsStore } from "../state/agent-turns-store";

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
  fireEvent.click(view.getByRole("button", { name: /Run command/ }));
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
