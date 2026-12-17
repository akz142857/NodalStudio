import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { TerminalInlineAiSuggestion } from "../../platform/terminal";
import { TerminalInlineAiOverlay } from "./TerminalInlineAiOverlay";

const suggestion: TerminalInlineAiSuggestion = {
  command: "ls", model: "fixture", explanation: "List entries",
  risk: { level: "readOnly", requiresExplicitConfirmation: false, categories: [], reasons: [] },
};
function typePrompt(value = "List folders") {
  const editor = screen.getByRole("textbox");
  fireEvent.change(editor, { target: { value } });
  return editor;
}

it("hands off the typed request once and keeps optional evidence out unless selected", () => {
  const onSendToAgent = vi.fn(() => true);
  const onClose = vi.fn();
  const readRecentError = vi.fn(() => "failure");
  render(<TerminalInlineAiOverlay isRemote={false} isProduction={false} offline
    selection="unselected output" readRecentError={readRecentError}
    onInsertCommand={vi.fn()} onCopyCommand={vi.fn()} onClose={onClose} onSendToAgent={onSendToAgent} />);
  typePrompt("查看当前目录有多少个文件夹");
  expect(readRecentError).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Generate" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Continue in Agents" }));
  expect(onSendToAgent).toHaveBeenCalledExactlyOnceWith("查看当前目录有多少个文件夹", {
    selection: undefined, recentError: undefined,
  });
  expect(onClose).toHaveBeenCalledWith(false);
});

it("uses the selected evidence, prevents overlapping requests, and retires suggestions when the prompt changes", async () => {
  let reply!: (value: TerminalInlineAiSuggestion) => void;
  const result = new Promise<TerminalInlineAiSuggestion>(resolve => { reply = resolve; });
  const onSuggest = vi.fn(() => result);
  const onInsert = vi.fn(() => true);
  const readRecentError = vi.fn(() => "PASSWORD=syntheticSecret");
  render(<TerminalInlineAiOverlay isRemote={false} isProduction={false} selection="unselected"
    readRecentError={readRecentError} onSuggest={onSuggest} onInsertCommand={onInsert} onCopyCommand={vi.fn()} onClose={vi.fn()} />);
  const editor = typePrompt();
  fireEvent.click(screen.getByRole("button", { name: "Include latest error" }));
  expect(readRecentError).toHaveBeenCalledTimes(1);
  const form = editor.closest("form")!;
  act(() => { fireEvent.submit(form); fireEvent.submit(form); });
  expect(onSuggest).toHaveBeenCalledTimes(1);
  expect(onSuggest).toHaveBeenCalledWith(expect.objectContaining({
    prompt: "List folders", recentError: "PASSWORD=[REDACTED:SECRET]", selection: undefined,
  }));
  await act(() => { reply(suggestion); return result; });
  expect(screen.getByRole("button", { name: "Insert in terminal" })).toBeEnabled();
  expect(fireEvent.keyDown(editor, { key: "Tab" })).toBe(true);
  expect(onInsert).not.toHaveBeenCalled();
  typePrompt("Show status");
  expect(screen.queryByText("ls")).toBeNull();
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
  expect(onInsert).not.toHaveBeenCalled();
});

it("prevents direct execution on production even when the suggestion claims to be read-only", async () => {
  const onInsert = vi.fn(() => true);
  render(<TerminalInlineAiOverlay isRemote isProduction onSuggest={vi.fn().mockResolvedValue(suggestion)}
    onInsertCommand={onInsert} onCopyCommand={vi.fn()} onClose={vi.fn()} />);
  const editor = typePrompt();
  fireEvent.click(screen.getByRole("button", { name: "Generate" }));
  expect(await screen.findByRole("button", { name: "Run" })).toBeDisabled();
  fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
  expect(onInsert).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Insert in terminal" }));
  expect(onInsert).toHaveBeenCalledExactlyOnceWith("ls", false);
});

it("keeps focus for Escape while loading and blocks Bidi/Trojan Source control characters", async () => {
  let resolveSuggest!: (value: TerminalInlineAiSuggestion) => void;
  const pending = new Promise<TerminalInlineAiSuggestion>((resolve) => { resolveSuggest = resolve; });
  const onClose = vi.fn();
  const onInsert = vi.fn(() => true);
  render(<TerminalInlineAiOverlay isRemote={false} isProduction={false} onSuggest={vi.fn(() => pending)}
    onInsertCommand={onInsert} onCopyCommand={vi.fn()} onClose={onClose} />);
  const editor = typePrompt("check status");
  editor.focus();
  fireEvent.submit(editor.closest("form")!);
  // Input stays readOnly (not disabled) so browser focus never drops to document.body while loading.
  expect(editor).toHaveFocus();
  expect(editor).toHaveAttribute("readonly");
  await act(() => {
    resolveSuggest({ ...suggestion, command: "echo \u202eok" });
    return pending;
  });
  expect(screen.getByRole("button", { name: "Insert in terminal" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
  fireEvent.keyDown(editor, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});
