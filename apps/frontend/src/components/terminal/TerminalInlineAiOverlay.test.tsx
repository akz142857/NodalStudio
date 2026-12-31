import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { TerminalInlineAiPreview, TerminalInlineAiSuggestion } from "../../platform/terminal";
import { TerminalInlineAiOverlay } from "./TerminalInlineAiOverlay";

const suggestion: TerminalInlineAiSuggestion = {
  command: "ls", model: "fixture", explanation: "List entries",
  risk: { level: "readOnly", requiresExplicitConfirmation: false, categories: [], reasons: [] },
};
const preview: TerminalInlineAiPreview = {
  origin: "https://proxy.example:8443", model: "fixture",
  userPrompt: "List folders\nPASSWORD=[REDACTED]", reviewKey: "bound-preview",
};
async function previewRequest() {
  fireEvent.click(screen.getByRole("button", { name: "Preview request" }));
  return screen.findByRole("button", { name: "Generate" });
}
function typePrompt(value = "List folders") {
  const editor = screen.getByRole("textbox");
  fireEvent.change(editor, { target: { value } });
  return editor;
}

it("hands off the typed request once and keeps optional evidence out unless selected", () => {
  const onSendToAgent = vi.fn(() => true);
  const onClose = vi.fn();
  const readRecentError = vi.fn(() => "failure");
  const onPreview = vi.fn().mockResolvedValue(preview);
  render(<TerminalInlineAiOverlay isRemote={false} isProduction={false} offline
    onPreview={onPreview} onSuggest={vi.fn()}
    selection="unselected output" readRecentError={readRecentError}
    onInsertCommand={vi.fn()} onCopyCommand={vi.fn()} onClose={onClose} onSendToAgent={onSendToAgent} />);
  typePrompt("查看当前目录有多少个文件夹");
  expect(readRecentError).not.toHaveBeenCalled();
  expect(onPreview).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Preview request" })).toBeNull();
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
  const onPreview = vi.fn().mockResolvedValue(preview);
  const onInsert = vi.fn(() => true);
  const readRecentError = vi.fn(() => "PASSWORD=syntheticSecret");
  render(<TerminalInlineAiOverlay isRemote={false} isProduction={false} selection="unselected"
    readRecentError={readRecentError} onPreview={onPreview} onSuggest={onSuggest} onInsertCommand={onInsert} onCopyCommand={vi.fn()} onClose={vi.fn()} />);
  const editor = typePrompt();
  fireEvent.click(screen.getByRole("button", { name: "Include latest error" }));
  expect(readRecentError).toHaveBeenCalledTimes(1);
  const form = editor.closest("form")!;
  act(() => { fireEvent.submit(form); fireEvent.submit(form); });
  const generate = await screen.findByRole("button", { name: "Generate" });
  expect(onPreview).toHaveBeenCalledTimes(1);
  expect(screen.getByText(preview.origin)).toBeVisible();
  expect(screen.getByText(preview.model)).toBeVisible();
  expect(screen.getByLabelText("Text sent to the model").textContent).toBe(preview.userPrompt);
  expect(screen.queryByText(/syntheticSecret/)).toBeNull();
  fireEvent.submit(form);
  expect(onSuggest).not.toHaveBeenCalled();
  act(() => { fireEvent.click(generate); fireEvent.click(generate); });
  expect(onSuggest).toHaveBeenCalledTimes(1);
  expect(onSuggest).toHaveBeenCalledWith(expect.objectContaining({
    prompt: "List folders", recentError: "Source directory: unknown\nPASSWORD=[REDACTED:SECRET]", selection: undefined,
  }), preview.reviewKey);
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
  render(<TerminalInlineAiOverlay isRemote isProduction onPreview={vi.fn().mockResolvedValue(preview)} onSuggest={vi.fn().mockResolvedValue(suggestion)}
    onInsertCommand={onInsert} onCopyCommand={vi.fn()} onClose={vi.fn()} />);
  const editor = typePrompt();
  fireEvent.click(await previewRequest());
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
  render(<TerminalInlineAiOverlay isRemote={false} isProduction={false} onPreview={vi.fn().mockResolvedValue(preview)} onSuggest={vi.fn(() => pending)}
    onInsertCommand={onInsert} onCopyCommand={vi.fn()} onClose={onClose} />);
  const editor = typePrompt("check status");
  editor.focus();
  fireEvent.click(await previewRequest());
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

it("discards previews when evidence changes and requires fresh review after a provider change", async () => {
  const onPreview = vi.fn().mockResolvedValue(preview);
  const onSuggest = vi.fn().mockRejectedValue("[NODAL_AI_ERR:PROVIDER_CHANGED]");
  render(<TerminalInlineAiOverlay isRemote isProduction={false} shell="private-host" selection="selected output"
    onPreview={onPreview} onSuggest={onSuggest} onInsertCommand={vi.fn()} onCopyCommand={vi.fn()} onClose={vi.fn()} />);
  typePrompt();
  await previewRequest();
  expect(onPreview).toHaveBeenCalledWith(expect.objectContaining({ shell: undefined, selection: undefined }));
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  expect(screen.queryByRole("button", { name: "Generate" })).toBeNull();
  fireEvent.click(await previewRequest());
  expect(onSuggest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    selection: "Source directory: unknown\nselected output",
  }), preview.reviewKey);
  expect(await screen.findByRole("alert")).toHaveTextContent(/preview the request again/i);
  expect(screen.queryByRole("button", { name: "Generate" })).toBeNull();
  expect(screen.getByRole("button", { name: "Preview request" })).toBeEnabled();
});

it("distinguishes the current directory and both selected SSH source directories before generating", async () => {
  const onPreview = vi.fn().mockResolvedValue(preview);
  const onSuggest = vi.fn().mockResolvedValue(suggestion);
  render(<TerminalInlineAiOverlay isRemote isProduction={false} shell="private-host" cwd="/srv/current"
    readRecentError={() => "failure"} recentErrorCwd="/srv/A?secret=test-private-dir&x=1"
    selection="later output" selectionCwd="/srv/B"
    onPreview={onPreview} onSuggest={onSuggest} onInsertCommand={vi.fn()} onCopyCommand={vi.fn()} onClose={vi.fn()} />);
  typePrompt("Compare");
  fireEvent.click(screen.getByRole("button", { name: "Include latest error" }));
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const generate = await previewRequest();
  expect(onPreview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    shell: undefined, cwd: "/srv/current", selection: "Source directory: /srv/B\nlater output",
  }));
  const input = onPreview.mock.calls[0][0] as { recentError: string };
  expect(input.recentError).toContain("Source directory: /srv/A");
  expect(input.recentError).not.toContain("test-private-dir");
  expect(onSuggest).not.toHaveBeenCalled();
  fireEvent.click(generate);
  expect(onSuggest).toHaveBeenCalledExactlyOnceWith(input, preview.reviewKey);
  expect(await screen.findByRole("button", { name: "Run" })).toBeVisible();
});

it("keeps draft handoff available without a preview-capable runtime", () => {
  const onSuggest = vi.fn();
  render(<TerminalInlineAiOverlay isRemote={false} isProduction={false} onSuggest={onSuggest}
    onInsertCommand={vi.fn()} onCopyCommand={vi.fn()} onClose={vi.fn()} onSendToAgent={vi.fn()} />);
  const editor = typePrompt();
  fireEvent.submit(editor.closest("form")!);
  expect(onSuggest).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Continue in Agents" })).toBeEnabled();
});

it("cancels an old request when the target changes, even if the provider responds late", async () => {
  let fail!: (error: Error) => void;
  const old = new Promise<never>((_, reject) => { fail = reject; });
  const onCancel = vi.fn().mockResolvedValue(undefined);
  const onPreview = vi.fn().mockResolvedValueOnce(preview).mockResolvedValue({ ...preview, reviewKey: "new" });
  const props = {
    isRemote: false, isProduction: false, onPreview, onCancel,
    onSuggest: vi.fn().mockReturnValueOnce(old).mockResolvedValue(suggestion),
    onInsertCommand: vi.fn(), onCopyCommand: vi.fn(), onClose: vi.fn(),
  };
  const view = render(<TerminalInlineAiOverlay {...props} cwd="/a" />);
  const editor = typePrompt();
  fireEvent.click(await previewRequest());
  expect(editor).toHaveAttribute("readonly");
  view.rerender(<TerminalInlineAiOverlay {...props} cwd="/b" />);
  expect(editor).not.toHaveAttribute("readonly");
  expect(onCancel).toHaveBeenCalledExactlyOnceWith(preview.reviewKey);
  fireEvent.click(await previewRequest());
  expect(await screen.findByRole("button", { name: "Run" })).toBeEnabled();
  await act(async () => { fail(new Error("late error")); await old.catch(() => {}); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "Run" })).toBeEnabled();
});

it("releases an unused late preview and discards pending generation on unmount", async () => {
  let ready!: (value: TerminalInlineAiPreview) => void;
  const old = new Promise<TerminalInlineAiPreview>(resolve => { ready = resolve; });
  const onCancel = vi.fn().mockResolvedValue(undefined);
  const props = {
    isRemote: true, isProduction: false, onCancel,
    onPreview: vi.fn().mockReturnValueOnce(old).mockResolvedValue({ ...preview, reviewKey: "new" }),
    onSuggest: vi.fn(() => new Promise<never>(() => {})),
    onInsertCommand: vi.fn(), onCopyCommand: vi.fn(), onClose: vi.fn(),
  };
  const view = render(<TerminalInlineAiOverlay {...props} />);
  typePrompt();
  fireEvent.click(screen.getByRole("button", { name: "Preview request" }));
  view.rerender(<TerminalInlineAiOverlay {...props} offline />);
  expect(screen.getByRole("textbox")).not.toHaveAttribute("readonly");
  await act(() => { ready(preview); return old; });
  expect(onCancel).toHaveBeenCalledExactlyOnceWith(preview.reviewKey);
  expect(screen.queryByRole("button", { name: "Generate" })).toBeNull();
  view.rerender(<TerminalInlineAiOverlay {...props} />);
  fireEvent.click(await previewRequest());
  view.unmount();
  expect(onCancel).toHaveBeenLastCalledWith("new");
});

it("does not offer a command from a different model than the preview", async () => {
  const onInsertCommand = vi.fn();
  render(<TerminalInlineAiOverlay isRemote={false} isProduction={false}
    onPreview={vi.fn().mockResolvedValue(preview)} onSuggest={vi.fn().mockResolvedValue({ ...suggestion, model: "other" })}
    onInsertCommand={onInsertCommand} onCopyCommand={vi.fn()} onClose={vi.fn()} />);
  const editor = typePrompt();
  fireEvent.click(await previewRequest());
  expect(await screen.findByRole("alert")).toHaveTextContent(/preview the request again/i);
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
  expect(onInsertCommand).not.toHaveBeenCalled();
});
