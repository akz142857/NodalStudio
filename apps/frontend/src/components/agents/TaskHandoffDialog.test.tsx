import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { LocalAgentHandoff } from "../../platform/agent-handoffs";
import { TaskHandoffDialog } from "./TaskHandoffDialog";

const labels = { codex: "Codex", claude_code: "Claude Code", antigravity: "Antigravity" };
const preview: LocalAgentHandoff = {
  id: "handoff", sourceSessionId: "source", targetSessionId: null, targetEngine: "antigravity",
  taskId: "task", taskRevision: 1, readOnly: true, headCommit: "test-head", fingerprint: "test-fingerprint",
  schemaVersion: 1, content: "Preview returned by the desktop", memoryRevoked: false, state: "draft", createdAt: 1,
};

it("requires a preview and pins Antigravity to read-only", async () => {
  const prepare = vi.fn().mockResolvedValue(preview);
  const send = vi.fn().mockResolvedValue(undefined);
  render(<TaskHandoffDialog engines={["claude_code", "antigravity"]} labels={labels} checkout="/test-tree" requiresReadOnly={false}
    onPrepare={prepare} onSend={send} onDismiss={vi.fn()} />);
  fireEvent.change(screen.getByRole("combobox", { name: "Receiving tool" }), { target: { value: "antigravity" } });
  const readOnly = screen.getByRole("checkbox", { name: "Read-only review" });
  expect(readOnly).toBeChecked();
  expect(readOnly).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox", { name: "What should the next agent do?" }), { target: { value: "Review the failing test" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview handoff" }));
  expect(await screen.findByText(preview.content)).toBeVisible();
  expect(prepare).toHaveBeenCalledWith("antigravity", "Review the failing test", false, true);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Start new conversation" }));
  await waitFor(() => expect(send).toHaveBeenCalledWith(preview));
});

it("cannot send a saved handoff after its project decision has been revoked", () => {
  const props = { engines: ["antigravity"] as const, labels, checkout: "/test-tree", requiresReadOnly: true,
    saved: preview, onPrepare: vi.fn(), onSend: vi.fn(), onDismiss: vi.fn() };
  const { rerender } = render(<TaskHandoffDialog {...props} />);
  expect(screen.getByText(preview.content)).toBeVisible();
  expect(screen.getByRole("button", { name: "Start new conversation" })).toBeEnabled();
  rerender(<TaskHandoffDialog {...props} latest={{ ...preview, memoryRevoked: true, content: "" }} />);
  expect(screen.getByRole("status")).toHaveTextContent("project decision that has changed");
  expect(screen.queryByText(preview.content)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Start new conversation" })).not.toBeInTheDocument();
});
