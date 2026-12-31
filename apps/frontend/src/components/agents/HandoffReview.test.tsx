import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { buildTerminalAttachment, formatAttachmentsForPrompt } from "./agent-draft-attachments";
import { HandoffReview } from "./HandoffReview";

it("shows the target path and terminal evidence independently and blocks a changed destination", () => {
  const attachment = buildTerminalAttachment({ kind: "terminal_selection", paneId: "internal-pane-id",
    cwd: "/source", rawText: "result output", titleFallback: "Terminal selection" });
  const onConfirm = vi.fn();
  const onRemove = vi.fn();
  const props = {
    target: { label: "Lead · Codex", worktree: "/destination" }, origins: [], message: "List folders",
    action: "send" as const, attachments: [attachment], context: "", changes: false,
    disabled: false, onConfirm, onRemove, onRemoveTable: vi.fn(), onExcludeDatabase: vi.fn(),
    onExcludeChanges: vi.fn(), onRefresh: vi.fn(), onDismiss: vi.fn(),
  };
  const view = render(<HandoffReview {...props} />);
  const dialog = within(screen.getByRole("dialog", { name: "Review before sending" }));
  expect(dialog.getByText("/destination")).toBeVisible();
  expect(dialog.getByText(/\/source/)).toBeVisible();
  expect(dialog.getAllByText("result output")).toHaveLength(1);
  expect(dialog.queryByText(/Attached Evidence|internal-pane-id/)).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Remove Terminal selection" }));
  expect(onRemove).toHaveBeenCalledExactlyOnceWith(attachment.id);
  view.rerender(<HandoffReview {...props} targetChanged />);
  fireEvent.click(dialog.getByRole("button", { name: "Confirm and send" }));
  expect(onConfirm).not.toHaveBeenCalled();
  expect(dialog.getByRole("alert")).toHaveTextContent("destination changed");
  view.rerender(<HandoffReview {...props} message="   " />);
  expect(dialog.queryByRole("heading", { name: "Message and references" })).toBeNull();
});

it("keeps the SSH alias in local review and labels missing source directories independently of the target", () => {
  const attachment = buildTerminalAttachment({
    kind: "terminal_command", paneId: "internal-pane", commandId: "internal-id",
    rawText: "error", titleFallback: "Command", commandText: "verify", exitCode: 2,
    isRemote: true, sshHostName: "Private Staging", startedAt: Date.parse("2026-12-30T04:05:06Z"),
  });
  const finalPrompt = formatAttachmentsForPrompt([attachment]);
  render(<HandoffReview target={{ label: "Agent", worktree: "/target" }} origins={[]} message="Explain"
    action="send" attachments={[attachment]} context="" finalPrompt={finalPrompt} changes={false} disabled={false}
    onConfirm={vi.fn()} onRemove={vi.fn()} onRemoveTable={vi.fn()} onExcludeDatabase={vi.fn()}
    onExcludeChanges={vi.fn()} onRefresh={vi.fn()} onDismiss={vi.fn()} />);
  expect(screen.getByTitle("Host alias shown locally only")).toHaveTextContent("Private Staging");
  expect(screen.getByText("Directory unknown")).toBeVisible();
  expect(screen.getByText("/target")).toBeVisible();
  expect(finalPrompt).toContain("Source: SSH (remote)");
  expect(finalPrompt).toContain("Remote Directory: unknown");
  expect(finalPrompt).toContain("Started: 2026-12-30T04:05:06.000Z");
  expect(finalPrompt).not.toMatch(/Private Staging|internal-pane|internal-id|\/target/);
});
