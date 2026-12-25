import { act, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalFocusReport, TerminalPlatform } from "../../platform/terminal";
import {
  useRegisterTerminalFocusTarget,
  useTerminalFocusBridge,
} from "./terminal-focus-bridge";

function FakeTerminalHost({
  testId,
  terminalId,
  sessionId,
  interactive,
}: {
  testId: string;
  terminalId: string;
  sessionId?: string;
  interactive: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  useRegisterTerminalFocusTarget(hostRef, { terminalId, sessionId, interactive });
  return (
    <div ref={hostRef} className="terminal-xterm-host" data-testid={testId}>
      <div className="xterm">
        <textarea aria-label={testId} className="xterm-helper-textarea" />
      </div>
    </div>
  );
}

function Harness({
  reportFocus,
  enabled = true,
  paneA = { terminalId: "pane-a", sessionId: "session-a", interactive: true },
  paneB = { terminalId: "pane-b", sessionId: "session-b", interactive: true },
  modalOpen = false,
  inlineAiOpen = false,
}: {
  reportFocus: (input: TerminalFocusReport) => Promise<void>;
  enabled?: boolean;
  paneA?: { terminalId: string; sessionId?: string; interactive: boolean };
  paneB?: { terminalId: string; sessionId?: string; interactive: boolean };
  modalOpen?: boolean;
  inlineAiOpen?: boolean;
}) {
  const api = { reportFocus } as unknown as TerminalPlatform;
  useTerminalFocusBridge(api, enabled);
  return (
    <div>
      <FakeTerminalHost testId="term-a" {...paneA} />
      <FakeTerminalHost testId="term-b" {...paneB} />
      <input aria-label="editor-search" type="text" />
      {modalOpen && (
        <dialog open aria-modal="true" aria-label="settings-modal">
          <input aria-label="modal-input" type="text" />
        </dialog>
      )}
      {inlineAiOpen && (
        <div className="terminal-inline-ai-overlay" role="dialog" aria-label="inline-ai">
          <input aria-label="inline-ai-input" type="text" />
        </div>
      )}
    </div>
  );
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("terminal-focus-bridge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports terminal focus, preserves focused=true across OS window blur, and clears on internal non-terminal focus", async () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const reportFocus = vi.fn<(input: TerminalFocusReport) => Promise<void>>().mockResolvedValue();

    const { getByLabelText } = render(<Harness reportFocus={reportFocus} />);
    await flushMicrotasks();
    // Never publishes an initial unfocused payload before any terminal is focused.
    expect(reportFocus).not.toHaveBeenCalled();

    const termAInput = getByLabelText("term-a");
    act(() => {
      termAInput.focus();
    });
    await flushMicrotasks();

    expect(reportFocus).toHaveBeenCalledTimes(1);
    expect(reportFocus).toHaveBeenLastCalledWith({
      terminal: "session-a",
      sessionId: "session-a",
      focused: true,
      overlay: false,
    });

    // Simulate switching to InputTranslator (OS window loses focus).
    hasFocus.mockReturnValue(false);
    act(() => {
      fireEvent.focusOut(termAInput);
      window.dispatchEvent(new Event("blur"));
    });
    await flushMicrotasks();
    // Must stay focused=true with no spurious unfocused publish.
    expect(reportFocus).toHaveBeenCalledTimes(1);

    // User switches back to Nodal Studio and focuses Terminal B.
    hasFocus.mockReturnValue(true);
    const termBInput = getByLabelText("term-b");
    act(() => {
      window.dispatchEvent(new Event("focus"));
      termBInput.focus();
    });
    await flushMicrotasks();

    expect(reportFocus).toHaveBeenCalledTimes(2);
    expect(reportFocus).toHaveBeenLastCalledWith({
      terminal: "session-b",
      sessionId: "session-b",
      focused: true,
      overlay: false,
    });

    // User clicks a non-terminal search input inside Nodal Studio.
    const searchInput = getByLabelText("editor-search");
    act(() => {
      searchInput.focus();
    });
    await flushMicrotasks();

    expect(reportFocus).toHaveBeenCalledTimes(3);
    expect(reportFocus).toHaveBeenLastCalledWith({
      terminal: "session-b",
      focused: false,
      overlay: false,
    });
  });

  it("tracks modal and inline-AI overlays and clears focus when active terminal becomes non-interactive", async () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const reportFocus = vi.fn<(input: TerminalFocusReport) => Promise<void>>().mockResolvedValue();

    const { getByLabelText, rerender } = render(<Harness reportFocus={reportFocus} />);
    const termAInput = getByLabelText("term-a");
    act(() => {
      termAInput.focus();
    });
    await flushMicrotasks();
    expect(reportFocus).toHaveBeenLastCalledWith({
      terminal: "session-a",
      sessionId: "session-a",
      focused: true,
      overlay: false,
    });

    // Opening a modal while InputTranslator is observing immediately marks overlay=true.
    hasFocus.mockReturnValue(false);
    rerender(<Harness reportFocus={reportFocus} modalOpen />);
    await flushMicrotasks();
    expect(reportFocus).toHaveBeenLastCalledWith({
      terminal: "session-a",
      sessionId: "session-a",
      focused: true,
      overlay: true,
    });

    // Closing the modal restores overlay=false.
    rerender(<Harness reportFocus={reportFocus} modalOpen={false} />);
    await flushMicrotasks();
    expect(reportFocus).toHaveBeenLastCalledWith({
      terminal: "session-a",
      sessionId: "session-a",
      focused: true,
      overlay: false,
    });

    // Opening the non-dialog inline AI overlay also marks overlay=true.
    rerender(<Harness reportFocus={reportFocus} inlineAiOpen />);
    await flushMicrotasks();
    expect(reportFocus).toHaveBeenLastCalledWith({
      terminal: "session-a",
      sessionId: "session-a",
      focused: true,
      overlay: true,
    });

    // If the active terminal becomes non-interactive (hidden/exited), even while OS window is blurred,
    // focused flips to false immediately.
    rerender(
      <Harness
        reportFocus={reportFocus}
        inlineAiOpen={false}
        paneA={{ terminalId: "pane-a", sessionId: "session-a", interactive: false }}
      />,
    );
    await flushMicrotasks();
    expect(reportFocus).toHaveBeenLastCalledWith({
      terminal: "session-a",
      focused: false,
      overlay: false,
    });
  });
});
