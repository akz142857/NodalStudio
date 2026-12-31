import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";
import { useNumberShortcuts } from "../use-number-shortcuts";
import { I18nProvider, useI18n } from "../../i18n";
import * as agentDriver from "../../platform/agent-cli-driver";
import type { OpsPlatform, PortForwardRule } from "../../platform/ops";
import type { SessionForwardPlatform, TerminalPlatform, TerminalRemoteDrop, TerminalRemotePath, TerminalRemoteTransferOutcome, TerminalStreamEvent } from "../../platform/terminal";
import { defaultAppSettings } from "../../platform/settings-defaults";
import { AgentSessionTerminal } from "../agents/AgentSessionTerminal";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import { TerminalQuickDrawer } from "./TerminalQuickDrawer";
import { TerminalWorkspace } from "./TerminalWorkspace";
import type { TerminalWorkspaceProps } from "./TerminalWorkspace";
import { clearSavedTerminalWorkspaceLayout, loadTerminalWorkspaceLayout } from "./terminal-persistence";

const terminalOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const terminalInput = vi.hoisted(() => [] as Array<(data: string) => void>);
const terminalLines = vi.hoisted(() => [] as string[]);
const terminalKey = vi.hoisted(() => [] as Array<(key: { key: string; domEvent: KeyboardEvent }) => void>);
const keyboardHandlers = vi.hoisted(() => [] as Array<(event: KeyboardEvent) => boolean>);
const directoryReports = vi.hoisted(() => [] as Array<(payload: string) => boolean>);
const programClipboardWrites = vi.hoisted(() => [] as Array<(payload: string) => boolean>);
const terminalResets = vi.hoisted(() => vi.fn());
const terminalFit = vi.hoisted(() => vi.fn());
const terminalMenuFixture = vi.hoisted(() => ({ screen: false, selection: "", line: "" }));
const inputText = (data: string | Uint8Array) => typeof data === "string" ? data : new TextDecoder().decode(data);

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    element?: HTMLElement;
    onTerminalData?: (data: string) => void;
    unicode = { activeVersion: "6" };
    modes = { bracketedPasteMode: false };
    index = terminalOptions.length;
    buffer = {
      get normal() { return this.active; },
      active: {
        type: "normal", viewportY: 0, baseY: 0, cursorX: 0, cursorY: 0, length: 1,
        getLine: (row: number) => row === 0 && terminalMenuFixture.screen
          ? { length: 0, isWrapped: false, translateToString: () => terminalLines[this.index] ?? terminalMenuFixture.line }
          : undefined,
        getNullCell: () => undefined,
      },
      onBufferChange: () => ({ dispose: () => {} }),
    };
    parser = {
      registerOscHandler: (code: number, handler: (payload: string) => boolean) => {
        if (code === 7) directoryReports.push(handler);
        if (code === 52) programClipboardWrites.push(handler);
        return { dispose: () => {} };
      },
      registerEscHandler: () => ({ dispose: () => {} }),
    };
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      terminalOptions.push(this.options);
    }
    loadAddon() {}
    open(container: HTMLElement) {
      this.element = container;
      if (!terminalMenuFixture.screen) return;
      const terminalScreen = document.createElement("div");
      terminalScreen.className = "xterm-screen";
      terminalScreen.tabIndex = 0;
      terminalScreen.getBoundingClientRect = () => new DOMRect(0, 0, 800, 240);
      const clearSelection = () => { terminalMenuFixture.selection = ""; };
      terminalScreen.addEventListener("contextmenu", clearSelection);
      terminalScreen.addEventListener("mousedown", clearSelection);
      container.append(terminalScreen);
    }
    focus() {}
    clear() {}
    reset() { terminalResets(); }
    selectAll() {}
    hasSelection() { return Boolean(terminalMenuFixture.selection); }
    getSelection() { return terminalMenuFixture.selection; }
    input(text: string) { this.onTerminalData?.(text); }
    paste(text: string) { this.onTerminalData?.(text); }
    write(data: Uint8Array | string, cb?: () => void) {
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      if (text === "\x1b]11;?\x07") this.onTerminalData?.("\x1b]11;rgb:ffff/ffff/ffff\x1b\\");
      cb?.();
    }
    onTitleChange() { return { dispose: () => {} }; }
    onResize() { return { dispose: () => {} }; }
    onScroll() { return { dispose: () => {} }; }
    onWriteParsed() { return { dispose: () => {} }; }
    onKey(handler: (key: { key: string; domEvent: KeyboardEvent }) => void) {
      terminalKey.push(handler);
      return { dispose: () => {} };
    }
    onData(handler: (data: string) => void) {
      this.onTerminalData = handler;
      terminalInput.push(handler);
      return { dispose: () => {} };
    }
    onBinary() { return { dispose: () => {} }; }
    onSelectionChange() { return { dispose: () => {} }; }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) { keyboardHandlers.push(handler); }
    dispose() {}
  }
  return { Terminal: MockTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class { fit() { terminalFit(); } },
}));

vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    onDidChangeResults() { return { dispose: () => {} }; }
    findNext() { return false; }
    findPrevious() { return false; }
    clearDecorations() {}
  },
}));

vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class {},
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {},
}));

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss() {}
    dispose() {}
  },
}));

function createMockTerminalApi() {
  let seq = 0;
  const listeners = new Map<string, (event: TerminalStreamEvent) => void>();
  const listProfiles = vi.fn<TerminalPlatform["listProfiles"]>(() => Promise.resolve([
    { id: "zsh", label: "Zsh", path: "/bin/zsh", args: ["-l"], isDefault: true },
    { id: "bash", label: "Bash", path: "/bin/bash", args: ["-l"], isDefault: false },
  ]));
  const spawn = vi.fn<TerminalPlatform["spawn"]>((input, onEvent) => {
    seq += 1;
    const sessionId = `session-${seq}`;
    listeners.set(sessionId, onEvent);
    return Promise.resolve({
      sessionId,
      shellName: "zsh",
      initialCwd: input.cwd ?? "/Users/tester/NodalStudio",
      pid: 1000 + seq,
    });
  });
  const write = vi.fn<TerminalPlatform["write"]>(() => Promise.resolve());
  const resize = vi.fn<TerminalPlatform["resize"]>(() => Promise.resolve());
  const ack = vi.fn<TerminalPlatform["ack"]>(() => Promise.resolve());
  const kill = vi.fn<TerminalPlatform["kill"]>(() => Promise.resolve());
  const getCwd = vi.fn<TerminalPlatform["getCwd"]>(() => Promise.resolve("/Users/tester/NodalStudio/apps"));
  const openUrl = vi.fn<TerminalPlatform["openUrl"]>(() => Promise.resolve());
  const api: TerminalPlatform = {
    listProfiles,
    spawn,
    write,
    resize,
    ack,
    kill,
    getCwd,
    openUrl,
  };
  return { api, listeners, mocks: { spawn, kill, getCwd, write, ack } };
}

function Harness({ api, visible = true, ...props }: Pick<TerminalWorkspaceProps, "api" | "opsApi" | "detailsOpen" | "detailsId" | "onCloseDetails" | "settings" | "onOpenTerminalSettings" | "tabSelectorRef" | "showShortcutBadges" | "openRequest" | "onConsumeOpenRequest"> & { visible?: boolean }) {
  const i18n = useI18n("en");
  return (
    <I18nProvider value={i18n}>
      <TerminalWorkspace api={api} visible={visible} activeProjectName="NodalStudio" {...props} />
    </I18nProvider>
  );
}

function ShortcutHarness({ switchWorkspace, ...props }: Pick<TerminalWorkspaceProps, "api" | "opsApi"> & {
  switchWorkspace: (index: number) => void;
}) {
  const ref = useRef<((index: number, last: boolean) => void) | null>(null);
  const badges = useNumberShortcuts({
    enabled: true, apple: true, terminalVisible: true, switchWorkspace,
    selectTerminalTab: (index, last) => ref.current?.(index, last),
  });
  return <Harness {...props} tabSelectorRef={ref} showShortcutBadges={badges === "terminal"} />;
}

afterEach(() => {
  cleanup();
  clearSavedTerminalWorkspaceLayout();
  terminalOptions.length = 0;
  terminalInput.length = 0;
  terminalLines.length = 0;
  terminalKey.length = 0;
  keyboardHandlers.length = 0;
  directoryReports.length = 0;
  programClipboardWrites.length = 0;
  terminalResets.mockClear();
  terminalFit.mockClear();
  Object.assign(terminalMenuFixture, { screen: false, selection: "", line: "" });
});

describe("TerminalWorkspace", () => {
  it("supports Find in the quick drawer and only offers actions for this session", async () => {
    const { api, mocks } = createMockTerminalApi();
    const expand = vi.fn();
    function Drawer() {
      return <I18nProvider value={useI18n("en")}>
        <TerminalQuickDrawer api={api} visible onClose={vi.fn()} onExpandToTerminalMode={expand} />
      </I18nProvider>;
    }
    const { container } = render(<Drawer />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    fireEvent.contextMenu(container.querySelector(".terminal-xterm-host")!);
    expect(screen.queryByRole("menuitem", { name: /Split Right|Split Down|Change Title/ })).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Find in terminal/i }));
    const search = await screen.findByRole("searchbox");
    await waitFor(() => expect(search).toHaveFocus());
    fireEvent.change(search, { target: { value: "error" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Find in terminal" }));
    expect(screen.getByRole("searchbox")).toHaveValue("error");
    expect(expand).not.toHaveBeenCalled();
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("sends one stop per session on an explicit close, even after tiling", async () => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Tile Open Terminals into Grid" }));
    fireEvent.click(within(screen.getByRole("tab")).getByRole("button", { name: /Close / }));
    expect(mocks.kill.mock.calls.map(call => call[0]).sort()).toEqual(["session-1", "session-2"]);
  });

  it("does not steal input when a split directory lookup finishes after a tab switch", async () => {
    const { api, mocks } = createMockTerminalApi();
    let resolve!: (path: string) => void;
    mocks.getCwd.mockImplementationOnce(() => new Promise<string>(done => { resolve = done; }));
    render(<Harness api={api} />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Split Right" }));
    expect(mocks.getCwd).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    const second = screen.getAllByRole("tab")[1];
    await act(() => { resolve("/late"); return Promise.resolve(); });
    expect(second).toHaveAttribute("aria-selected", "true");
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["Split Right", "ArrowRight", "ArrowDown"],
    ["Split Down", "ArrowDown", "ArrowRight"],
  ])("keeps keyboard resizing bound to the current %s split and its original shells", async (split, move, ignore) => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: split }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    const handle = screen.getByRole("separator", { name: "Resize split pane" });
    fireEvent.keyDown(handle, { key: ignore });
    expect(handle).toHaveAttribute("aria-valuenow", "50");
    fireEvent.keyDown(handle, { key: move });
    expect(handle).toHaveAttribute("aria-valuenow", "55");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(handle).toHaveAttribute("aria-valuenow", "50");
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it("stops even queued broadcasts on zoom and requires a new opt-in after restoring the grid", async () => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Split Right" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    const toggle = () => screen.getByRole("button", { name: /Toggle Broadcast Sync/ });
    const zoom = () => act(() => {
      keyboardHandlers[1](new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, shiftKey: true }));
    });
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    let finish!: () => void;
    mocks.write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    act(() => terminalInput[1]("q"));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    zoom();
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    zoom();
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    await act(() => { finish(); return Promise.resolve(); });
    expect(mocks.write.mock.calls.map(([id]) => id)).toEqual(["session-2"]);
    fireEvent.click(toggle());
    await act(() => { terminalInput[1]("b"); return Promise.resolve(); });
    await waitFor(() => expect(mocks.write.mock.calls.map(([id]) => id))
      .toEqual(["session-2", "session-2", "session-1"]));
  });

  it("drops Return already queued at a slow recipient when zoom ends the original broadcast", async () => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Split Right" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    const toggle = () => screen.getByRole("button", { name: /Toggle Broadcast Sync/ });
    const zoom = () => act(() => {
      keyboardHandlers[1](new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, shiftKey: true }));
    });
    fireEvent.click(toggle());
    let finish!: () => void;
    mocks.write.mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const sent = () => mocks.write.mock.calls.map(([id, bytes]) => [id, inputText(bytes)]);
    await act(() => { terminalInput[1]("x"); return Promise.resolve(); });
    await act(() => { terminalInput[1]("\r"); return Promise.resolve(); });
    expect(sent()).toEqual([["session-2", "x"], ["session-1", "x"], ["session-2", "\r"]]);
    zoom();
    zoom();
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    await act(() => { terminalInput[1]("y"); return Promise.resolve(); });
    await act(() => { finish(); return Promise.resolve(); });
    expect(sent().filter(([id]) => id === "session-1")).toEqual([["session-1", "x"], ["session-1", "y"]]);
  });

  it.each(["first", "last", "source", "queued prompt", "write failure"])("guards all recipients when a pane cannot receive input (%s)", async issue => {
    terminalMenuFixture.screen = true;
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    for (let count = 2; count <= 3; count++) {
      fireEvent.click(screen.getByRole("button", { name: "Split Right" }));
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(count));
    }
    const toggle = () => screen.getByRole("button", { name: /Toggle Broadcast Sync/ });
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    const send = (value: string) => act(() => { terminalInput[2](value); return Promise.resolve(); });
    if (issue === "queued prompt") {
      let first!: () => void;
      let last!: () => void;
      mocks.write.mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => new Promise<void>(resolve => { first = resolve; }))
        .mockImplementationOnce(() => new Promise<void>(resolve => { last = resolve; }));
      await send("x");
      await send("y");
      terminalLines[0] = "Password:";
      await act(() => { first(); return Promise.resolve(); });
      await act(() => { last(); return Promise.resolve(); });
    } else if (issue === "write failure") {
      mocks.write.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("write interrupted"));
      await send("x");
    } else {
      terminalLines[issue === "first" ? 0 : issue === "last" ? 1 : 2] = "Password:";
      await send("x");
    }
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    terminalLines.length = 0;
    await send("\r");
    const sent = mocks.write.mock.calls.map(([id, bytes]) => [id, inputText(bytes)]);
    expect(sent.filter(([, text]) => text === "\r")).toEqual([["session-3", "\r"]]);
    if (issue === "queued prompt") {
      expect(sent.filter(([id]) => id !== "session-3")).toEqual([["session-1", "x"], ["session-2", "x"]]);
    } else if (issue !== "write failure") {
      expect(sent).toEqual([["session-3", "x"], ["session-3", "\r"]]);
    }
    if (issue === "source") {
      fireEvent.click(screen.getByRole("button", { name: "Resume" }));
      expect(toggle()).toHaveAttribute("aria-pressed", "true");
    } else {
      expect(screen.getByText(/Broadcast stopped.*check all panes/i)).toBeVisible();
    }
  });

  it("cancels pending broadcast when the group moves to a new grid", async () => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Split Right" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: /Toggle Broadcast Sync/ }));
    expect(screen.getByRole("button", { name: /Toggle Broadcast Sync/ })).toHaveAttribute("aria-pressed", "true");
    let finish!: () => void;
    mocks.write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    act(() => terminalInput[1]("a"));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole("button", { name: "Tile Open Terminals into Grid" }));
    expect(screen.getByRole("button", { name: /Toggle Broadcast Sync/ })).toHaveAttribute("aria-pressed", "false");
    await act(() => { finish(); return Promise.resolve(); });
    act(() => terminalInput[1]("b"));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(2));
    expect(mocks.write.mock.calls.map(([id]) => id)).toEqual(["session-2", "session-2"]);
  });

  it.each([2, 4, 16])("tiles %i live terminals without killing, respawning or redirecting input", async (count) => {
    const { api, mocks } = createMockTerminalApi();
    const { container, unmount } = render(<Harness api={api} />);
    const add = await screen.findByRole("button", { name: "New Terminal" });
    for (let i = 1; i < count; i++) fireEvent.click(add);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(count));
    const hosts = Array.from(container.querySelectorAll(".terminal-xterm-host"));
    const active = container.querySelector(".terminal-split-pane-box:not([hidden]) .terminal-xterm-host");
    fireEvent.click(screen.getByRole("button", { name: "Tile Open Terminals into Grid" }));
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledTimes(count);
    expect(terminalInput).toHaveLength(count);
    for (const host of hosts) expect(host).toBeVisible();
    expect(active?.closest(".terminal-pane")).toHaveAttribute("data-active", "true");
    act(() => terminalInput.forEach((input, i) => input(String(i))));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(count));
    expect(mocks.write.mock.calls.map(([id, data]) => [id, inputText(data)])).toEqual(
      Array.from({ length: count }, (_, i) => [`session-${i + 1}`, String(i)]),
    );
    unmount();
    expect(mocks.kill).toHaveBeenCalledTimes(count);
  });

  it("offers the same live grid action in the compact toolbar", async () => {
    const { api, mocks } = createMockTerminalApi();
    const size = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(640);
    try {
      render(<Harness api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: "New Terminal" }));
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
      fireEvent.click(screen.getByRole("button", { name: "More terminal actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Tile Open Terminals into Grid" }));
      expect(screen.getAllByRole("tab")).toHaveLength(1);
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
      expect(mocks.kill).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Split terminal" }));
      expect(screen.getByRole("menuitem", { name: /Split Down/ })).toBeEnabled();
      expect(screen.getByRole("menuitem", { name: "Split Right" })).toBeEnabled();
    } finally {
      size.mockRestore();
    }
  });

  it.each(["request", "event"])("restores before a cold external open via %s and saves both tabs", async (source) => {
    const origin = createMockTerminalApi();
    const initial = render(<Harness api={origin.api} />);
    fireEvent.contextMenu(await screen.findByRole("tab"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Pin Tab/i }));
    fireEvent.click(screen.getByRole("button", { name: "Split Right" }));
    await waitFor(() => expect(origin.mocks.spawn).toHaveBeenCalledTimes(2));
    fireEvent(window, new Event("pagehide"));
    const saved = loadTerminalWorkspaceLayout()!.tabs[0];
    initial.unmount();
    const { api, mocks } = createMockTerminalApi();
    const request = { id: 42, cwd: "/external", title: "From Code" };
    const props = { api, openRequest: source === "request" ? request : undefined, onConsumeOpenRequest: vi.fn() };
    const view = render(<Harness {...props} visible={source === "request"} />);
    if (source === "event") {
      fireEvent(window, new CustomEvent("nodalstudio:terminal-open-at", { detail: request }));
    }
    view.rerender(<Harness {...props} />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    expect(mocks.spawn.mock.calls[0][0].cwd).toBe(request.cwd);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent(request.title);
    expect(props.onConsumeOpenRequest).toHaveBeenCalledTimes(source === "request" ? 1 : 0);
    fireEvent(window, new Event("pagehide"));
    const layout = loadTerminalWorkspaceLayout()!;
    expect(layout.tabs.map(tab => tab.id)).toEqual([saved.id, layout.activeTabId]);
    expect(layout.tabs[0]).toMatchObject({ pinned: true, root: saved.root, activePaneId: saved.activePaneId });
    expect(Object.keys(layout.panes)).toHaveLength(3);
    expect(layout.panes[saved.activePaneId].sessionId).toBeUndefined();
  });

  it("resizes session details from the right and remembers the width when reopened", () => {
    const { api } = createMockTerminalApi();
    const onCloseDetails = vi.fn();
    const widthKey = "nodalstudio:terminal:details-width";
    localStorage.removeItem(widthKey);
    try {
      const { unmount } = render(<Harness api={api} detailsOpen detailsId="terminal-details" onCloseDetails={onCloseDetails} />);
      const splitter = screen.getByRole("separator", { name: "Resize Session details" });
      expect(splitter).toHaveAttribute("aria-controls", "terminal-details");
      expect(splitter).toHaveAttribute("aria-valuenow", "280");
      fireEvent.pointerDown(splitter, { button: 0, isPrimary: true, pointerId: 1, clientX: 700 });
      fireEvent.pointerMove(window, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 650 });
      fireEvent.pointerUp(window, { pointerId: 1 });
      expect(splitter).toHaveAttribute("aria-valuenow", "330");
      expect(screen.getByRole("complementary", { name: "Session details" })).toHaveStyle({ width: "330px" });
      fireEvent.keyDown(splitter, { key: "ArrowLeft" });
      expect(splitter).toHaveAttribute("aria-valuenow", "346");
      fireEvent.doubleClick(splitter);
      expect(onCloseDetails).toHaveBeenCalledOnce();

      unmount();
      render(<Harness api={api} detailsOpen />);
      expect(screen.getByRole("separator", { name: "Resize Session details" })).toHaveAttribute("aria-valuenow", "346");
    } finally {
      localStorage.removeItem(widthKey);
    }
  });

  it("keeps tab navigation out of WebKit composition even when isComposing is false", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { api } = createMockTerminalApi();
      const { container } = render(<Harness api={api} />);
      await screen.findByRole("tab");
      fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
      const [first, second] = await screen.findAllByRole("tab");
      const host = container.querySelector(".terminal-xterm-host")!;
      host.innerHTML = '<div class="xterm"><textarea></textarea><div class="composition-view active"></div></div>';
      const input = host.querySelector("textarea")!;
      input.focus();
      const chord = { key: "¡", code: "Digit1", metaKey: true, altKey: true };
      expect(fireEvent.keyDown(input, { ...chord, keyCode: 229 })).toBe(true);
      expect(fireEvent.keyDown(input, chord)).toBe(true);
      for (const type of ["keydown", "keypress", "keyup"]) {
        const event = new KeyboardEvent(type, { ...chord, cancelable: true });
        Object.defineProperty(event, "target", { value: input });
        expect(keyboardHandlers.at(-1)?.(event)).toBe(false);
        expect(event.defaultPrevented).toBe(false);
      }
      expect(second).toHaveAttribute("aria-selected", "true");
      host.querySelector(".composition-view")!.classList.remove("active");
      // Idle IME keyCode 229 without active preedit must still switch tabs cleanly and block PTY leakage.
      const idleImeEvent = new KeyboardEvent("keydown", { key: "Process", code: "Digit1", metaKey: true, altKey: true, cancelable: true });
      Object.defineProperty(idleImeEvent, "keyCode", { value: 229 });
      Object.defineProperty(idleImeEvent, "target", { value: input });
      act(() => {
        expect(keyboardHandlers.at(-1)?.(idleImeEvent)).toBe(false);
      });
      expect(idleImeEvent.defaultPrevented).toBe(true);
      expect(first).toHaveAttribute("aria-selected", "true");
      // Switch back to second tab with Option+Cmd+2 via window keydown even under idle keyCode 229.
      expect(fireEvent.keyDown(input, { key: "™", code: "Digit2", metaKey: true, altKey: true, keyCode: 229 })).toBe(false);
      expect(second).toHaveAttribute("aria-selected", "true");
      expect(fireEvent.keyDown(input, chord)).toBe(false);
      expect(first).toHaveAttribute("aria-selected", "true");
    } finally {
      platform.mockRestore();
    }
  });

  it("cancels Agent terminal paste review on hiding and accepts a new safe paste", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    try {
      const { api, mocks } = createMockTerminalApi();
      const agent = (visible: boolean) => <AgentSessionTerminal terminalApi={api} tool="codex" cwd="/tmp/agent-test" visible={visible} />;
      const { container, rerender } = render(agent(true));
      await waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
      mocks.write.mockClear();
      const paste = (text: string) => fireEvent.paste(container.querySelector(".agent-session-xterm")!, {
        clipboardData: { getData: () => text },
      });
      paste("first\nsecond");
      expect(await screen.findByRole("dialog", { name: "Review terminal paste" })).toBeVisible();
      rerender(agent(false));
      rerender(agent(true));
      expect(screen.queryByRole("dialog")).toBeNull();
      paste("safe");
      await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
      expect(inputText(mocks.write.mock.calls[0][1])).toBe("safe");
    } finally { vi.unstubAllGlobals(); }
  });

  it("lets the agent terminal search input confirm or cancel the IME first", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    try {
      const { api, mocks } = createMockTerminalApi();
      render(<AgentSessionTerminal terminalApi={api} tool="codex" cwd="/tmp/agent-test" visible />);
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
      act(() => {
        keyboardHandlers.at(-1)?.(new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true }));
      });
      const find = screen.getByRole("textbox");
      expect(fireEvent.keyDown(find, { key: "Enter", isComposing: true })).toBe(true);
      expect(fireEvent.keyDown(find, { key: "Escape", keyCode: 229 })).toBe(true);
      expect(find).toBeInTheDocument();
      expect(fireEvent.keyDown(find, { key: "Escape" })).toBe(false);
      expect(find).not.toBeInTheDocument();
    } finally {
      platform.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("spawns exactly one new tab for each routed shortcut in the visible workspace", async () => {
    const { api, mocks } = createMockTerminalApi();
    const { container, rerender } = render(<Harness api={api} />);
    await screen.findByRole("tab");
    fireEvent.contextMenu(container.querySelector(".terminal-pane")!, { clientX: 100, clientY: 100 });
    expect(screen.getByRole("menuitem", { name: "Copy mode" })).toBeVisible();
    act(() => { window.dispatchEvent(new Event("nodalstudio:terminal-new-tab")); });
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getAllByRole("tab")[1]).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("menuitem", { name: "Copy mode" })).toBeNull();
    fireEvent.click(screen.getAllByRole("tab")[0]);
    expect(screen.queryByRole("menuitem", { name: "Copy mode" })).toBeNull();

    rerender(<Harness api={api} visible={false} />);
    act(() => { window.dispatchEvent(new Event("nodalstudio:terminal-new-tab")); });
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it("auto-spawns first tab and supports full tab context menu (split, pin, copy id, color, rename, close)", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.getCwd.mockResolvedValueOnce("/Users/tester/NodalStudio");
    const openSettings = vi.fn();
    render(<Harness api={api} detailsOpen onOpenTerminalSettings={openSettings} />);

    await waitFor(() => {
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
    });

    const tab = await screen.findByRole("tab");
    expect(tab.textContent).toContain("NodalStudio");
    const details = await screen.findByRole("complementary", { name: "Session details" });
    await waitFor(() => expect(details).toHaveTextContent("/Users/tester/NodalStudio"));
    expect(details).toHaveTextContent("Running");
    fireEvent.click(screen.getByRole("button", { name: "Open Terminal settings" }));
    expect(openSettings).toHaveBeenCalledOnce();

    // Open context menu on the tab
    fireEvent.contextMenu(tab);
    expect(screen.getByRole("menuitem", { name: /Split terminal/i })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Pin Tab/i })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Copy Tab ID/i })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /^Close$/i })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Close Others/i })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: /Change Title/i })).toBeTruthy();

    // Select Tab Color = Blue
    fireEvent.click(screen.getByRole("radio", { name: "Blue" }));
    expect(tab.getAttribute("data-color")).toBe("blue");

    // Open context menu again and trigger Change Title
    fireEvent.contextMenu(tab);
    fireEvent.click(screen.getByRole("menuitem", { name: /Change Title/i }));
    const renameInput = screen.getByRole("textbox", { name: /Change Title/i });
    fireEvent.change(renameInput, { target: { value: "Backend Dev" } });
    fireEvent.keyDown(renameInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(renameInput, { key: "Escape", keyCode: 229 });
    expect(renameInput).toBeInTheDocument();
    fireEvent.keyDown(renameInput, { key: "Enter" });
    expect(screen.getByRole("tab").textContent).toContain("Backend Dev");

    // Open context menu and split right -> inherits live CWD from getCwd()
    fireEvent.contextMenu(screen.getByRole("tab"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Split terminal/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Split Right/i }));

    await waitFor(() => {
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
    });
    expect(mocks.getCwd).toHaveBeenCalledWith("session-1");
    expect(mocks.spawn).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: "/Users/tester/NodalStudio/apps" }),
      expect.any(Function),
    );
    await waitFor(() => expect(details).toHaveTextContent("/Users/tester/NodalStudio/apps"));
  });

  it("applies a new palette and bar cursor width to the running shell", async () => {
    const { api, mocks } = createMockTerminalApi();
    const { rerender } = render(<Harness api={api} />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    const liveOptions = terminalOptions[0];
    expect(liveOptions.cursorWidth).toBe(1);
    expect(liveOptions.minimumContrastRatio).toBe(4.5);
    rerender(<Harness api={api} settings={{ ...defaultAppSettings().terminal!, cursorStyle: "bar", cursorWidth: 4, palette: "nord" }} />);
    expect(liveOptions).toMatchObject({ cursorStyle: "bar", cursorWidth: 4, theme: { background: "#2e3440" } });
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("scopes the shell palette to open terminals and lets the empty state start a new shell", async () => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} settings={{ ...defaultAppSettings().terminal!, palette: "nord" }} />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());

    const workspace = screen.getByRole("region", { name: "Terminal" });
    const canvas = workspace.querySelector(".terminal-main-column")!;
    const panel = screen.getByRole("tabpanel");
    expect(canvas).not.toHaveStyle({ "--ds-terminal-bg": "#2e3440" });
    expect(panel).toHaveStyle({ "--ds-terminal-bg": "#2e3440", "--ds-terminal-fg": "#d8dee9" });
    fireEvent.click(screen.getByRole("button", { name: "Close NodalStudio" }));

    const emptyState = screen.getByText("No open terminals").parentElement!;
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("button", { name: "Split Right" })).toBeNull();
    expect(screen.getByRole("button", { name: "Choose shell profile" })).toBeVisible();
    fireEvent.click(within(emptyState).getByRole("button", { name: "New Terminal" }));

    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("tabpanel")).toHaveStyle({ "--ds-terminal-bg": "#2e3440" });
    expect(screen.getByRole("button", { name: "Split Right" })).toBeEnabled();
  });

  it("answers a color query received before the PTY session ID is returned", async () => {
    const { api, mocks } = createMockTerminalApi();
    const query = new TextEncoder().encode("\x1b]11;?\x07");
    let completeSpawn!: (session: Awaited<ReturnType<TerminalPlatform["spawn"]>>) => void;
    const spawning = new Promise<Awaited<ReturnType<TerminalPlatform["spawn"]>>>((resolve) => { completeSpawn = resolve; });
    mocks.spawn.mockImplementationOnce((_input, event) => {
      event({ kind: "data", bytes: query });
      return spawning;
    });
    render(<Harness api={api} />);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.ack).not.toHaveBeenCalled();
    await act(async () => {
      completeSpawn({ sessionId: "early-query", shellName: "zsh", pid: 42, initialCwd: "/Users/tester" });
      await spawning;
    });
    expect(mocks.write.mock.calls.map(([id, data]) => [id, inputText(data)]))
      .toEqual([["early-query", "\x1b]11;rgb:ffff/ffff/ffff\x1b\\"]]);
    await waitFor(() => expect(mocks.ack).toHaveBeenCalledExactlyOnceWith("early-query", query.length, query.length));
  });

  it("sends the first keystroke immediately and batches later IME text and Return in order", async () => {
    const { api, mocks } = createMockTerminalApi();
    let finishFirstWrite!: () => void;
    const firstWrite = new Promise<void>((resolve) => { finishFirstWrite = resolve; });
    mocks.write.mockReturnValueOnce(firstWrite);
    render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const emitInput = terminalInput[0];
    emitInput("a");
    expect(mocks.write.mock.calls.map(([id, data]) => [id, inputText(data)])).toEqual([["session-1", "a"]]);
    emitInput("系统");
    emitInput("？！#");
    emitInput("\r");
    expect(mocks.write).toHaveBeenCalledTimes(1);
    finishFirstWrite();
    await waitFor(() => expect(mocks.write.mock.calls.map(([id, data]) => [id, inputText(data)]))
      .toEqual([["session-1", "a"], ["session-1", "系统？！#\r"]]));
  });

  it.each(["workspace", "agent"] as const)("discards queued Return and requires an explicit resume after a %s terminal write fails", async (surface) => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    try {
      const { api, mocks } = createMockTerminalApi();
      if (surface === "workspace") {
        render(<Harness api={api} detailsOpen />);
        await screen.findByText("Running");
      } else {
        render(<AgentSessionTerminal terminalApi={api} tool="codex" cwd="/tmp/agent-test" visible />);
        // Wait for the initial CLI launch so the failure is associated with user input.
        await waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
        mocks.write.mockClear();
      }
      let failWrite!: (reason: unknown) => void;
      const pendingWrite = new Promise<void>((_, reject) => { failWrite = reject; });
      mocks.write.mockReturnValueOnce(pendingWrite);
      const emitInput = terminalInput[0];
      emitInput("中文");
      emitInput("\r");
      emitInput("later");
      expect(mocks.write.mock.calls.map(([, data]) => inputText(data))).toEqual(["中文"]);
      await act(() => {
        failWrite(new Error("partial write"));
        return pendingWrite.catch(() => undefined);
      });
      expect(screen.getByRole("alert")).toHaveTextContent("queued keys were discarded");
      emitInput("\r");
      expect(mocks.write).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByRole("button", { name: "Resume Input" }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(mocks.write).toHaveBeenCalledOnce();
      emitInput("fresh input");
      await waitFor(() => expect(mocks.write.mock.calls.map(([, data]) => inputText(data))).toEqual(["中文", "fresh input"]));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("forwards macOS modified Return and CLI control bytes to the PTY", async () => {
    const platform = vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { api, mocks } = createMockTerminalApi();
      render(<Harness api={api} detailsOpen />);
      await screen.findByText("Running");
      const enter = new KeyboardEvent("keydown", { key: "Enter", metaKey: true, shiftKey: true, cancelable: true });
      expect(keyboardHandlers[0](enter)).toBe(true);
      terminalKey[0]({ key: "\r", domEvent: enter });
      terminalInput[0]("\r");
      terminalInput[0]("\x03\x0a");
      await waitFor(() => expect(mocks.write.mock.calls.map(([id, data]) => [id, inputText(data)]))
        .toEqual([["session-1", "\x1b\r"], ["session-1", "\x03\x0a"]]));
    } finally {
      platform.mockRestore();
    }
  });

  it("routes Command numbers only to focused terminal tabs, with matching badges and no fallback", async () => {
    const { api, mocks } = createMockTerminalApi();
    const switchWorkspace = vi.fn();
    const { container } = render(<ShortcutHarness api={api} switchWorkspace={switchWorkspace} />);
    await screen.findByRole("tab");
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    const [first, second] = screen.getAllByRole("tab");
    const host = container.querySelector(".terminal-tab-panel:not([hidden]) .terminal-xterm-host")!;
    const input = document.createElement("textarea");
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    xterm.append(input);
    host.append(xterm);
    input.focus();
    fireEvent.keyDown(input, { key: "Meta", metaKey: true });
    await waitFor(() => expect(first.querySelector("kbd")).toHaveTextContent("⌘1"));
    expect(second.querySelector("kbd")).toHaveTextContent("⌘2");
    // Repeated modifier keydown events must keep the badges visible.
    fireEvent.keyDown(input, { key: "Meta", metaKey: true, repeat: true });
    expect(first.querySelector("kbd")).toHaveTextContent("⌘1");
    expect(fireEvent.keyDown(input, { key: "Unidentified", code: "Digit1", keyCode: 229, metaKey: true })).toBe(false);
    expect(first).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(first, { key: "2", metaKey: true, repeat: true });
    fireEvent.keyDown(first, { key: "9", metaKey: true });
    expect(first).toHaveAttribute("aria-selected", "true");
    // Ctrl+Cmd+digit forces workspace navigation and unlocks terminal scope for the rest of the hold.
    fireEvent.keyDown(input, { key: "1", ctrlKey: true, metaKey: true });
    expect(first.querySelector("kbd")).toBeNull();
    expect(switchWorkspace).toHaveBeenCalledTimes(1);
    expect(switchWorkspace).toHaveBeenLastCalledWith(0);
    fireEvent.keyDown(input, { key: "2", metaKey: true });
    expect(switchWorkspace).toHaveBeenCalledTimes(2);
    expect(switchWorkspace).toHaveBeenLastCalledWith(1);
    fireEvent.keyUp(window, { key: "Meta" });
    expect(first.querySelector("kbd")).toBeNull();
    fireEvent.keyDown(first, { key: "2", metaKey: true });
    expect(second).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(document.body, { key: "¡", code: "Digit1", altKey: true, metaKey: true });
    expect(first).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(document.body, { key: "3", metaKey: true });
    expect(switchWorkspace).toHaveBeenCalledTimes(3);
    expect(switchWorkspace).toHaveBeenLastCalledWith(2);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("cycles visible tabs once per Command bracket press without sending brackets to the shell", async () => {
    const platform = vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { api, mocks } = createMockTerminalApi();
      render(<Harness api={api} />);
      await screen.findByRole("tab");
      for (const count of [2, 3]) {
        fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
        await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(count));
      }
      const [first, second, third] = screen.getAllByRole("tab");
      const right = { key: "]", code: "BracketRight", metaKey: true, cancelable: true };
      for (const type of ["keydown", "keypress", "keyup"]) {
        const event = new KeyboardEvent(type, right);
        act(() => { expect(keyboardHandlers[2](event)).toBe(false); });
        expect(event.defaultPrevented).toBe(true);
      }
      expect(first).toHaveAttribute("aria-selected", "true");
      fireEvent.keyDown(first, { ...right, repeat: true });
      expect(first).toHaveAttribute("aria-selected", "true");
      fireEvent.keyDown(first, { key: "[", metaKey: true });
      expect(third).toHaveAttribute("aria-selected", "true");
      fireEvent.keyDown(third, { key: "[", metaKey: true });
      expect(second).toHaveAttribute("aria-selected", "true");
      expect(mocks.write).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it("cycles macOS tabs with shifted brackets and closes only one pane per key press", async () => {
    const platform = vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { api, mocks } = createMockTerminalApi();
      render(<Harness api={api} />);
      await screen.findByRole("tab");
      const sendKey = (paneIndex: number, key: string, modifiers: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent("keydown", { key, metaKey: true, cancelable: true, ...modifiers });
        act(() => { keyboardHandlers[paneIndex](event); });
        expect(event.defaultPrevented).toBe(true);
      };

      const newTabKey = new KeyboardEvent("keydown", { key: "t", metaKey: true, cancelable: true });
      expect(keyboardHandlers[0](newTabKey)).toBe(false);
      expect(newTabKey.defaultPrevented).toBe(false);
      act(() => { window.dispatchEvent(new Event("nodalstudio:terminal-new-tab")); });
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
      const [firstTab, secondTab] = screen.getAllByRole("tab");
      expect(secondTab).toHaveAttribute("aria-selected", "true");

      sendKey(1, "{", { code: "BracketLeft", shiftKey: true });
      expect(firstTab).toHaveAttribute("aria-selected", "true");
      sendKey(0, "}", { code: "BracketRight", shiftKey: true });
      expect(secondTab).toHaveAttribute("aria-selected", "true");

      sendKey(1, "¡", { code: "Digit1", altKey: true });
      expect(firstTab).toHaveAttribute("aria-selected", "true");
      const leakedKeypress = new KeyboardEvent("keypress", { key: "¡", code: "Digit1", metaKey: true, altKey: true, cancelable: true });
      expect(keyboardHandlers[1](leakedKeypress)).toBe(false);
      expect(leakedKeypress.defaultPrevented).toBe(true);
      sendKey(0, "ª", { code: "Digit9", altKey: true });
      expect(secondTab).toHaveAttribute("aria-selected", "true");

      const digit = new KeyboardEvent("keypress", { key: "9", code: "Digit9", metaKey: true, cancelable: true });
      expect(keyboardHandlers[1](digit)).toBe(false);
      expect(digit.defaultPrevented).toBe(true);

      sendKey(1, "w");
      sendKey(0, "w", { repeat: true });
      expect(screen.getAllByRole("tab")).toEqual([firstTab]);
      expect(mocks.write).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it("supports iTerm2-style macOS line editing, font zoom, and Option-as-Meta setting", async () => {
    const platform = vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { api, mocks } = createMockTerminalApi();
      const { rerender } = render(<Harness api={api} detailsOpen />);
      await screen.findByText("Running");
      const liveOptions = terminalOptions[0];
      expect(liveOptions.macOptionIsMeta).toBe(false);

      const press = (key: string, modifiers: KeyboardEventInit) => {
        const event = new KeyboardEvent("keydown", { key, cancelable: true, ...modifiers });
        expect(keyboardHandlers[0](event)).toBe(false);
        expect(event.defaultPrevented).toBe(true);
      };

      press("ArrowLeft", { altKey: true });
      press("ArrowRight", { altKey: true });
      press("Delete", { altKey: true });
      press("ArrowLeft", { metaKey: true });
      press("ArrowRight", { metaKey: true });
      press("Backspace", { metaKey: true });
      await waitFor(() => {
        const combined = mocks.write.mock.calls.map(([, data]) => inputText(data)).join("");
        expect(combined).toBe("\x1bb\x1bf\x1bd\x01\x05\x15");
      });

      press("=", { metaKey: true, code: "Equal" });
      expect(liveOptions.fontSize).toBe(14);
      press("-", { metaKey: true, code: "Minus" });
      expect(liveOptions.fontSize).toBe(13);
      press("-", { metaKey: true, code: "Minus" });
      expect(liveOptions.fontSize).toBe(12);
      press("0", { metaKey: true });
      expect(liveOptions.fontSize).toBe(13);

      rerender(<Harness api={api} settings={{ ...defaultAppSettings().terminal!, optionAsMeta: true }} />);
      expect(liveOptions.macOptionIsMeta).toBe(true);
    } finally {
      platform.mockRestore();
    }
  });

  it("reads the selected local shell's current directory when details are opened", async () => {
    const { api, mocks } = createMockTerminalApi();
    const { rerender } = render(<Harness api={api} />);
    await screen.findByRole("tab");
    expect(mocks.getCwd).not.toHaveBeenCalled();
    rerender(<Harness api={api} detailsOpen />);
    const details = screen.getByRole("complementary", { name: "Session details" });
    await waitFor(() => expect(details).toHaveTextContent("/Users/tester/NodalStudio/apps"));
    expect(mocks.getCwd).toHaveBeenCalledExactlyOnceWith("session-1");
  });

  it("discards a pending clipboard read when the terminal session restarts", async () => {
    let resolveClipboard!: (text: string) => void;
    const readText = vi.fn(() => new Promise<string>((resolve) => { resolveClipboard = resolve; }));
    const clipboard = Object.getOwnPropertyDescriptor(window.navigator, "clipboard");
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { readText } });
    try {
      const { api, listeners, mocks } = createMockTerminalApi();
      const { container } = render(<Harness api={api} detailsOpen />);
      await screen.findByText("Running");
      const paste = () => {
        fireEvent.contextMenu(container.querySelector(".terminal-xterm-host")!);
        fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
      };

      paste();
      expect(readText).toHaveBeenCalledOnce();
      act(() => { listeners.get("session-1")?.({ kind: "exit", exitCode: 1 }); });
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
      await screen.findByText("Running");
      await act(() => {
        resolveClipboard("stale clipboard text");
        return Promise.resolve();
      });
      expect(mocks.write).not.toHaveBeenCalled();

      paste();
      await act(() => {
        resolveClipboard("current clipboard text");
        return Promise.resolve();
      });
      expect(mocks.write.mock.calls.map(([id, data]) => [id, inputText(data)]))
        .toEqual([["session-2", "current clipboard text"]]);
    } finally {
      if (clipboard) Object.defineProperty(window.navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(window.navigator, "clipboard");
    }
  });

  it("browses the active SSH terminal's reported directory without writing to its prompt", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({
      sessionId: "ssh-1", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/Users/tester",
    });
    let finishRead!: (node: TerminalRemotePath) => void;
    const readPath = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>()
      .mockResolvedValueOnce({
        kind: "directory", path: "/srv/project", truncated: false,
        entries: [{ name: "docs", kind: "directory" }],
      })
      .mockResolvedValueOnce({
        kind: "directory", path: "/srv/project/docs", truncated: false,
        entries: [{ name: "project notes.md", kind: "file" }, { name: "deploy.md", kind: "file" }],
      })
      .mockResolvedValueOnce({ kind: "file", text: "# Project overview\n\n![Cover](https://example.test/cover.png)", truncated: false })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }))
      .mockRejectedValueOnce("unavailable");
    api.readRemotePath = readPath;
    const client = new QueryClient();
    render(<QueryClientProvider client={client}><Harness api={api} /></QueryClientProvider>);

    const trigger = await screen.findByRole("button", { name: "Remote files" });
    act(() => { directoryReports.at(-1)?.("file://home-mini/srv/project"); });
    act(() => trigger.focus());
    fireEvent.click(trigger);
    expect(await screen.findByRole("textbox", { name: "Remote path" })).toHaveFocus();
    const tree = await screen.findByRole("tree", { name: "Files" });
    const panel = screen.getByRole("complementary", { name: "Remote files" });
    fireEvent.click(within(tree).getByRole("button", { name: "docs" }));
    const file = await within(tree).findByRole("button", { name: "project notes.md" });
    fireEvent.click(file);
    const preview = await within(panel).findByRole("article", { name: "Preview" });
    expect(within(preview).getByRole("heading", { level: 1, name: "Project overview" })).toBeVisible();
    expect(within(preview).queryByRole("img")).toBeNull();
    const fileView = () => within(within(panel).getByRole("group", { name: "File view" }));
    expect(fileView().getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(fileView().getByRole("button", { name: "Source" }));
    const source = await within(panel).findByRole("textbox", { name: "/srv/project/docs/project notes.md" });
    expect(source).toHaveTextContent("# Project overview");
    expect(source).toHaveAttribute("aria-readonly", "true");
    fireEvent.click(fileView().getByRole("button", { name: "Preview" }));
    expect(await within(panel).findByRole("heading", { name: "Project overview" })).toBeVisible();
    expect(within(tree).getByRole("button", { name: "docs" })).toHaveAttribute("aria-expanded", "true");
    expect(file).toHaveAttribute("aria-current", "true");

    const splitter = screen.getByRole("separator", { name: "Resize Remote files" });
    const treeSplitter = within(panel).getByRole("separator", { name: "Resize Files" });
    const width = Number(splitter.getAttribute("aria-valuenow"));
    const treeWidth = Number(treeSplitter.getAttribute("aria-valuenow"));
    try {
      fireEvent.keyDown(splitter, { key: "ArrowLeft" });
      fireEvent.keyDown(treeSplitter, { key: "ArrowRight" });
      expect(splitter).toHaveAttribute("aria-valuenow", String(width + 16));
      expect(treeSplitter).toHaveAttribute("aria-valuenow", String(treeWidth + 16));
      expect(within(tree).getByRole("button", { name: "project notes.md" })).toBeVisible();
    } finally {
      localStorage.removeItem("nodalstudio:terminal:remote-files-width");
      localStorage.removeItem("nodalstudio:terminal:remote-files-tree-width");
    }
    const document = within(panel).getByRole("region", { name: "Remote file preview" });
    const nextFile = within(tree).getByRole("button", { name: "deploy.md" });
    fireEvent.click(nextFile);
    expect(within(panel).queryByText("Reading remote path…")).toBeNull();
    expect(await within(document).findByText("Reading remote path…")).toHaveAttribute("role", "status");
    expect(within(document).getByText("Project overview")).toBeVisible();
    expect(within(panel).getByRole("tree", { name: "Files" })).toBe(tree);
    expect(nextFile).toHaveFocus();
    expect(file).toHaveAttribute("aria-current", "true");
    act(() => { finishRead({ kind: "file", text: "Deployment notes", truncated: false }); });
    expect(await within(document).findByText("Deployment notes")).toBeVisible();
    expect(within(document).queryByText("Reading remote path…")).toBeNull();
    expect(nextFile).toHaveAttribute("aria-current", "true");

    fireEvent.change(within(panel).getByRole("textbox", { name: "Remote path" }), { target: { value: "missing.md" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Go" }));
    expect(await within(document).findByRole("alert")).toHaveTextContent("Could not read this path");
    expect(within(document).getByText("Deployment notes")).toBeVisible();
    expect(within(panel).getByRole("tree", { name: "Files" })).toBe(tree);
    expect(readPath.mock.calls).toEqual([
      ["ssh-1", "/srv/project", "directory"],
      ["ssh-1", "/srv/project/docs", "directory"],
      ["ssh-1", "/srv/project/docs/project notes.md", "file"],
      ["ssh-1", "/srv/project/docs/deploy.md", "file"],
      ["ssh-1", "/srv/project/docs/missing.md", undefined],
    ]);
    expect(mocks.write).not.toHaveBeenCalled();

    const directoryKey = codeReviewKeys.directory("ssh:ssh-1:/srv/project", "");
    expect(client.getQueryData(directoryKey)).toBeDefined();
    const sshTab = screen.getByRole("tab", { selected: true });
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "Remote files" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Remote files" })).toBeNull();
    expect(client.getQueryData(directoryKey)).toBeDefined();

    fireEvent.click(sshTab);
    expect(screen.getByRole("complementary", { name: "Remote files" })).toBe(panel);
    expect(within(panel).getByRole("tree", { name: "Files" })).toBe(tree);
    expect(within(document).getByText("Deployment notes")).toBeVisible();
    expect(nextFile).toHaveAttribute("aria-current", "true");
    expect(readPath).toHaveBeenCalledTimes(5);

    fireEvent.keyDown(within(panel).getByRole("textbox", { name: "Remote path" }), { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "Remote files" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remote files" })).toHaveFocus();
    expect(client.getQueryData(directoryKey)).toBeUndefined();
  });

  it("fits the visible terminal during the remote files layout change", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({ sessionId: "ssh-fit", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "SSH", initialCwd: "/work" });
    api.readRemotePath = vi.fn().mockResolvedValue({ kind: "directory", path: "/work", entries: [], truncated: false });
    render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);

    const trigger = await screen.findByRole("button", { name: "Remote files" });
    const terminal = screen.getByRole("tabpanel").querySelector(".terminal-xterm-host")!;
    Object.defineProperties(terminal, { offsetWidth: { value: 500 }, offsetHeight: { value: 360 } });

    terminalFit.mockClear();
    fireEvent.click(trigger);
    expect(terminalFit).toHaveBeenCalledTimes(1);
    await screen.findByText("This directory is empty.");

    terminalFit.mockClear();
    fireEvent.click(trigger);
    expect(terminalFit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("complementary", { name: "Remote files" })).toBeNull();
  });

  it("selects a folder and its transfer target after opening a file that cannot be previewed", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({ sessionId: "ssh-folder-selection", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/workspace" });
    const folder = "/workspace/temp/Harness";
    const image = `${folder}/mermaid-diagram.png`;
    const readPath = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>()
      .mockResolvedValueOnce({ kind: "directory", path: "/workspace", truncated: false, entries: [{ name: "temp", kind: "directory" }] })
      .mockResolvedValueOnce({ kind: "directory", path: "/workspace/temp", truncated: false, entries: [{ name: "Harness", kind: "directory" }] })
      .mockResolvedValueOnce({ kind: "directory", path: folder, truncated: false, entries: [{ name: "mermaid-diagram.png", kind: "file" }] })
      .mockRejectedValueOnce("notText");
    api.readRemotePath = readPath;
    const start = vi.fn<NonNullable<TerminalPlatform["remoteTransfers"]>["start"]>().mockResolvedValue(null);
    api.remoteTransfers = { start, cancel: vi.fn(), listenForDrop: vi.fn().mockResolvedValue(() => {}) };
    render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "Remote files" }));
    const panel = within(screen.getByRole("complementary", { name: "Remote files" }));
    const address = panel.getByRole("textbox", { name: "Remote path" });
    const preview = within(panel.getByRole("region", { name: "Remote file preview" }));
    const temp = await panel.findByRole("button", { name: "temp" });
    fireEvent.click(temp);
    const harness = await panel.findByRole("button", { name: "Harness" });
    fireEvent.click(harness);
    expect(address).toHaveValue(folder);
    fireEvent.click(await panel.findByRole("button", { name: "mermaid-diagram.png" }));
    expect(address).toHaveValue(image);
    expect(await preview.findByRole("alert")).toHaveTextContent("Preview is available for UTF-8 text files.");

    fireEvent.click(harness);
    expect(address).toHaveValue(folder);
    expect(preview.queryByRole("alert")).toBeNull();
    expect(harness).toHaveAttribute("aria-current", "true");
    expect(temp).toHaveAttribute("aria-expanded", "true");
    expect(readPath.mock.calls.map(([, path]) => path)).toEqual([null, "/workspace/temp", folder, image]);
    expect(panel.getByRole("button", { name: "Upload" })).toHaveAttribute("title", `Upload to ${folder}`);
    const download = panel.getByRole("button", { name: "Download folder to…" });
    expect(download).toHaveAttribute("title", folder);
    fireEvent.click(download);
    expect(start).toHaveBeenCalledWith("ssh-folder-selection", expect.any(String),
      { kind: "download", path: folder, expected: "directory" }, expect.any(Function));
    await waitFor(() => expect(download).toBeEnabled());
  });

  it("opens remote files at the live terminal directory even when the shell has not reported it", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({
      sessionId: "ssh-cwd", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/Users/tester",
    });
    const read = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>()
      .mockResolvedValueOnce({ kind: "directory", path: "/work/project", entries: [{ name: "src", kind: "directory" }], truncated: false })
      .mockResolvedValueOnce({ kind: "directory", path: "/work/another-project", entries: [{ name: "docs", kind: "directory" }], truncated: false })
      .mockRejectedValueOnce("workingDirectoryUnavailable")
      .mockResolvedValueOnce({ kind: "directory", path: "/Users/tester", entries: [], truncated: false });
    api.readRemotePath = read;
    render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);

    const trigger = await screen.findByRole("button", { name: "Remote files" });
    fireEvent.click(trigger);
    const panel = within(screen.getByRole("complementary", { name: "Remote files" }));
    expect(await panel.findByRole("treeitem", { name: "src" })).toBeVisible();
    expect(panel.getByRole("textbox", { name: "Remote path" })).toHaveValue("/work/project");
    expect(read).toHaveBeenCalledExactlyOnceWith("ssh-cwd", null, "directory");

    fireEvent.click(panel.getByRole("button", { name: "Open terminal’s working directory" }));
    expect(await panel.findByRole("treeitem", { name: "docs" })).toBeVisible();
    expect(panel.getByRole("textbox", { name: "Remote path" })).toHaveValue("/work/another-project");
    expect(read).toHaveBeenNthCalledWith(2, "ssh-cwd", null, "directory");

    fireEvent.click(panel.getByRole("button", { name: "Close remote files" }));
    fireEvent.click(trigger);
    const reopened = within(screen.getByRole("complementary", { name: "Remote files" }));
    expect(await reopened.findByRole("alert")).toHaveTextContent("Could not determine the terminal’s current directory");
    expect(reopened.getByRole("textbox", { name: "Remote path" })).toHaveValue("");
    expect(read).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenLastCalledWith("ssh-cwd", null, "directory");

    fireEvent.click(reopened.getByRole("button", { name: "Open home directory" }));
    expect(await reopened.findByText("This directory is empty.")).toBeVisible();
    expect(read).toHaveBeenLastCalledWith("ssh-cwd", "~", "directory");
    expect(mocks.write).not.toHaveBeenCalled();
  });

  function createSshFixture(tunnels: PortForwardRule[] = []) {
    const { api, mocks, listeners } = createMockTerminalApi();
    const launchLocal = mocks.spawn.getMockImplementation()!;
    let sshSessions = 0;
    mocks.spawn.mockImplementation((input, onEvent) => {
      if (!input.sshHostId) return launchLocal(input, onEvent);
      const sessionId = `ssh-home-${++sshSessions}`;
      listeners.set(sessionId, onEvent);
      return Promise.resolve({ sessionId, sessionKind: "ssh", shellName: "HomeMini", initialCwd: "",
        sshChannelAvailable: true, sshReconnectKey: "original-ssh-route" });
    });
    const onTunnelStatus = vi.fn<OpsPlatform["onTunnelStatus"]>().mockResolvedValue(() => {});
    const saveHost = vi.fn<OpsPlatform["saveHost"]>(({ profile }) => Promise.resolve(profile));
    const connectTunnel = vi.fn<OpsPlatform["connectTunnel"]>();
    const disconnectTunnel = vi.fn<OpsPlatform["disconnectTunnel"]>();
    const opsApi: OpsPlatform = {
      getCatalog: vi.fn().mockResolvedValue({
        tags: [], runtimes: [], hosts: [{
          id: "home-mini", name: "HomeMini", host: "home-mini.local", port: 22, username: "tester", auth: "agent",
          tagIds: [], pinned: false, autoConnectTunnels: false, autoReconnect: false, notifyOnStatusChange: false, tunnels,
        }],
      }),
      onTunnelStatus,
      saveHost, deleteHost: vi.fn(), duplicateHost: vi.fn(), saveTag: vi.fn(), deleteTag: vi.fn(),
      scanSshConfig: vi.fn(), pickPrivateKey: vi.fn(), connectTunnel, disconnectTunnel,
      disconnectAllTunnels: vi.fn(), getTunnelStatuses: vi.fn(), buildSshCommand: vi.fn(), testHost: vi.fn(),
    };
    const live = new Map<string, PortForwardRule[]>();
    const update = vi.fn<SessionForwardPlatform["update"]>((sessionId, action) => {
      let rules = live.get(sessionId) ?? [];
      if (action.kind === "start") {
        rules = [...rules, { ...action, kind: "local", bindHost: "127.0.0.1", enabled: true, id: "temporary" }];
      } else if (action.kind === "stop") {
        rules = rules.filter((rule) => rule.id !== action.id);
      }
      live.set(sessionId, rules);
      return Promise.resolve(rules);
    });
    const onChanged = vi.fn<SessionForwardPlatform["onChanged"]>().mockResolvedValue(() => {});
    api.sessionForwards = { update, onChanged, command: vi.fn().mockResolvedValue("ssh -N -L fixture") };
    return { api, mocks, opsApi, listeners, onTunnelStatus, saveHost, connectTunnel, disconnectTunnel, update, live, onChanged };
  }

  it("recovers background authentication from remote ports without changing the terminal session or its search", async () => {
    const { api, opsApi, onTunnelStatus, saveHost, connectTunnel, update } = createSshFixture([{
      id: "web", kind: "local", enabled: true, name: "Saved API", bindHost: "127.0.0.1",
      bindPort: 18080, targetHost: "127.0.0.1", targetPort: 8080,
    }]);
    api.discoverRemotePorts = vi.fn().mockResolvedValue([{ port: 8080, bindAddress: "127.0.0.1", process: "node" }]);
    render(<Harness api={api} opsApi={opsApi} />);
    fireEvent.click(await screen.findByRole("button", { name: "New SSH session for HomeMini" }));
    const [[publish]] = onTunnelStatus.mock.calls;
    act(() => publish({
      hostId: "home-mini", revision: 7, activeRuleIds: [], state: "error", recentLogs: [],
      agentFailures: { web: "emptyWithRejectedKeys" },
      lastError: "tester@fixture: Permission denied (publickey,password,keyboard-interactive).",
    }));
    fireEvent.click(await screen.findByRole("button", { name: "Remote Listening Ports" }));
    const ports = within(await screen.findByRole("dialog", { name: "Remote Listening Ports" }));
    expect(await ports.findByText(/SSH Agent has no keys/)).toBeVisible();
    expect(ports.queryByText(/Permission denied/)).toBeNull();
    fireEvent.change(ports.getByRole("searchbox"), { target: { value: "8080" } });
    expect(await ports.findByRole("button", { name: "Forward Web / API port 8080" })).toBeEnabled();
    const useKey = ports.getByRole("button", { name: "Use Private Key" });
    expect(fireEvent.keyDown(useKey, { key: "Enter" })).toBe(true);
    fireEvent.click(useKey);
    const editor = () => screen.getByRole("dialog", { name: "Edit SSH Host" });
    expect(within(editor()).getByLabelText("Authentication")).toHaveValue("privateKey");
    fireEvent.keyDown(editor(), { key: "Escape" });
    expect(saveHost).not.toHaveBeenCalled();
    expect(ports.getByRole("searchbox")).toHaveValue("8080");
    saveHost.mockImplementationOnce(({ profile }) => {
      publish({ hostId: "home-mini", revision: 8, state: "connected", activeRuleIds: ["web"],
        connectedRuleIds: ["web"], recentLogs: [] });
      return Promise.resolve({ ...profile, hasSavedSecret: true });
    });
    fireEvent.click(ports.getByRole("button", { name: "Use Password" }));
    const password = within(editor()).getByLabelText("Password");
    expect(password).toHaveFocus();
    fireEvent.change(password, { target: { value: "fixture-only" } });
    fireEvent.click(within(editor()).getByRole("button", { name: "Save and Retry" }));
    expect(await screen.findByText(/1 of 1 retried tunnels/)).toBeVisible();
    expect(saveHost).toHaveBeenCalledOnce();
    expect(saveHost.mock.calls[0][0]).toMatchObject({
      profile: { id: "home-mini", auth: "password" }, retryAgentRevision: 7,
    });
    fireEvent.keyDown(editor(), { key: "Escape" });
    expect(ports.queryByText(/SSH Agent has no keys/)).toBeNull();
    expect(ports.getByRole("searchbox")).toHaveValue("8080");
    expect(await ports.findByText("127.0.0.1:18080")).toBeVisible();
    expect(update.mock.calls.every(([, action]) => action.kind === "list")).toBe(true);
    expect(connectTunnel).not.toHaveBeenCalled();
  });

  it("restores session presets on reopen, isolates a second terminal and never saves a host tunnel", async () => {
    const { api, opsApi, onTunnelStatus, connectTunnel, saveHost, update, live, onChanged } = createSshFixture([{
      id: "previous", kind: "local", enabled: true, name: "Saved API", bindHost: "127.0.0.1",
      bindPort: 18080, targetHost: "127.0.0.1", targetPort: 8080,
    }]);
    api.discoverRemotePorts = vi.fn().mockResolvedValue([]);
    render(<Harness api={api} opsApi={opsApi} />);
    const launch = async () => fireEvent.click(await screen.findByRole("button", { name: "New SSH session for HomeMini" }));
    const ports = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Remote Listening Ports" }));
      return within(await screen.findByRole("dialog", { name: "Remote Listening Ports" }));
    };
    await launch();
    const [[publish]] = onTunnelStatus.mock.calls;
    act(() => publish({ hostId: "home-mini", state: "error", activeRuleIds: [], recentLogs: [],
      lastError: "tester@fixture: Permission denied (publickey,password,keyboard-interactive)." }));
    expect(await screen.findByText(/Background tunnel authentication failed/)).toBeVisible();
    const dialog = await ports();
    expect(dialog.queryByRole("alert")).toBeNull();
    fireEvent.click(await dialog.findByRole("button", { name: /Web \/ API/ }));
    expect(await dialog.findByText("127.0.0.1:18080")).toBeVisible();
    expect(update).toHaveBeenCalledWith("ssh-home-1", { kind: "start", name: "Web / API",
      bindPort: 18080, targetHost: "127.0.0.1", targetPort: 8080 });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    const reopened = await ports();
    expect(await reopened.findByText("127.0.0.1:18080")).toBeVisible();
    expect(reopened.getByText("This session")).toBeVisible();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await launch();
    await screen.findByRole("tab", { name: "HomeMini 2" });
    const second = await ports();
    await waitFor(() => expect(update).toHaveBeenCalledWith("ssh-home-2", { kind: "list" }));
    expect(second.queryByText("127.0.0.1:18080")).toBeNull();
    expect(live.get("ssh-home-1")).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(screen.getByRole("tab", { name: "HomeMini" }));
    const first = await ports();
    expect(await first.findByText("127.0.0.1:18080")).toBeVisible();
    live.set("ssh-home-1", []);
    act(() => onChanged.mock.calls.at(-1)![0]("ssh-home-1"));
    await waitFor(() => expect(first.queryByText("127.0.0.1:18080")).toBeNull());
    expect(saveHost).not.toHaveBeenCalled();
    expect(connectTunnel).not.toHaveBeenCalled();
  });

  it("retries discovery and session forwarding without touching saved rules or other listeners", async () => {
    const other: PortForwardRule = {
      id: "other", kind: "local", enabled: true, name: "Other",
      bindHost: "127.0.0.1", bindPort: 8080, targetHost: "other.internal", targetPort: 8080,
    };
    const { api, opsApi, update, connectTunnel, disconnectTunnel, saveHost } = createSshFixture([other]);
    const copy = vi.fn().mockResolvedValue(undefined);
    const open = vi.fn().mockResolvedValue(undefined);
    api.writeClipboardText = copy;
    api.openUrl = open;
    api.discoverRemotePorts = vi.fn().mockRejectedValueOnce(new Error("SSH timeout"))
      .mockResolvedValue([{ port: 8080, bindAddress: "127.0.0.1", process: "node", pid: 123 }]);
    render(<Harness api={api} opsApi={opsApi} />);
    fireEvent.click(await screen.findByRole("button", { name: "New SSH session for HomeMini" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remote Listening Ports" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Remote Listening Ports" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("SSH timeout");
    fireEvent.click(dialog.getByRole("button", { name: "Refresh" }));
    expect(await dialog.findByText(/node.*123/)).toBeVisible();
    const forward = () => dialog.getByRole("button", { name: "Forward Web / API port 8080" });
    update.mockRejectedValueOnce("localPortBusy");
    fireEvent.click(forward());
    expect(await dialog.findByRole("alert")).toHaveTextContent("Cannot listen on local port 8081");
    update.mockRejectedValueOnce("sessionUnavailable");
    fireEvent.click(forward());
    await waitFor(() => expect(dialog.getByRole("alert")).toHaveTextContent("Cannot reuse this SSH connection"));
    fireEvent.click(forward());
    fireEvent.click(await dialog.findByRole("button", { name: "Copy 127.0.0.1:8081" }));
    expect(saveHost).not.toHaveBeenCalled();
    expect(connectTunnel).not.toHaveBeenCalled();
    expect(await dialog.findByText("Copied 127.0.0.1:8081")).toBeVisible();
    expect(copy).toHaveBeenCalledWith("127.0.0.1:8081");
    fireEvent.contextMenu(dialog.getByText("127.0.0.1:8081"));
    fireEvent.click(await screen.findByText("Copy Tunnel Command"));
    await waitFor(() => expect(copy).toHaveBeenCalledWith("ssh -N -L fixture"));
    fireEvent.click(dialog.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("http://127.0.0.1:8081"));
    const stop = () => dialog.getByRole("button", { name: "Stop forwarding Web / API port 8080" });
    update.mockRejectedValueOnce("cancelFailed");
    fireEvent.click(stop());
    expect(await dialog.findByRole("alert")).toHaveTextContent("Could not confirm");
    fireEvent.click(stop());
    await waitFor(() => expect(forward()).toBeEnabled());
    expect(update).toHaveBeenLastCalledWith("ssh-home-1", { kind: "stop", id: "temporary" });
    expect(disconnectTunnel).not.toHaveBeenCalled();
    expect(dialog.queryByRole("button", { name: "Open" })).toBeNull();
  });

  it("pins active tunnels first, filters by search and scope, supports custom local ports and per-rule stop", async () => {
    window.localStorage.removeItem("nodalstudio:terminal:remote-ports:local-only");
    const rule5174: PortForwardRule = {
      id: "rule-5174", kind: "local", enabled: true, name: "Vite",
      bindHost: "127.0.0.1", bindPort: 5174, targetHost: "::1", targetPort: 5174,
    };
    const { api, opsApi, onTunnelStatus, update, saveHost } = createSshFixture([rule5174]);
    const disconnectTunnelRule = vi.fn<NonNullable<OpsPlatform["disconnectTunnelRule"]>>(() =>
      Promise.resolve({ hostId: "home-mini", state: "disconnected", activeRuleIds: [], connectedRuleIds: [], recentLogs: [] }));
    opsApi.disconnectTunnelRule = disconnectTunnelRule;
    api.discoverRemotePorts = vi.fn().mockResolvedValue([
      { port: 5000, bindAddress: "0.0.0.0", process: "Control Center", pid: 512 },
      { port: 5174, bindAddress: "::1", process: "node", pid: 5104, serviceHint: "Vite" },
      { port: 7890, bindAddress: "127.0.0.1", process: "mihomo", pid: 1120, serviceHint: "Proxy" },
    ]);
    render(<Harness api={api} opsApi={opsApi} />);
    fireEvent.click(await screen.findByRole("button", { name: "New SSH session for HomeMini" }));
    const [[publish]] = onTunnelStatus.mock.calls;
    act(() => publish({ hostId: "home-mini", state: "connected", activeRuleIds: ["rule-5174"], connectedRuleIds: ["rule-5174"], recentLogs: [] }));

    fireEvent.click(await screen.findByRole("button", { name: "Remote Listening Ports" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Remote Listening Ports" }));

    // Active tunnel :5174 is pinned in Active Tunnels ahead of listening :5000, and exposes Open + Stop.
    const activeSection = within(await dialog.findByRole("region", { name: "Active Tunnels" }));
    expect(activeSection.getByText(":5174")).toBeVisible();
    expect(activeSection.getByRole("button", { name: "Open" })).toBeEnabled();
    const listeningSection = within(dialog.getByRole("region", { name: "Listening on Server" }));
    expect(listeningSection.getByText(":5000")).toBeVisible();
    expect(listeningSection.getByText(":7890")).toBeVisible();

    // Local only hides 0.0.0.0 listeners while retaining 127.0.0.1 listeners.
    fireEvent.click(dialog.getByRole("button", { name: "Local only" }));
    expect(listeningSection.queryByText(":5000")).toBeNull();
    expect(listeningSection.getByText(":7890")).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "Local only" }));
    expect(listeningSection.getByText(":5000")).toBeVisible();

    // Search filters by process name, then clears cleanly.
    const search = dialog.getByRole("searchbox", { name: "Search port, process, or service…" });
    fireEvent.change(search, { target: { value: "mihomo" } });
    expect(listeningSection.getByText(":7890")).toBeVisible();
    expect(listeningSection.queryByText(":5000")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Clear search" }));
    expect(listeningSection.getByText(":5000")).toBeVisible();

    // Stop forwards only that single rule via disconnectTunnelRule.
    const liveActiveSection = within(dialog.getByRole("region", { name: "Active Tunnels" }));
    fireEvent.click(liveActiveSection.getByRole("button", { name: "Stop forwarding Vite port 5174" }));
    await waitFor(() => expect(disconnectTunnelRule).toHaveBeenCalledWith("home-mini", "rule-5174"));

    // Custom forward form binds remote 9001 to explicit local port 19001.
    fireEvent.click(dialog.getByRole("button", { name: "Forward Port" }));
    fireEvent.change(dialog.getByLabelText("Remote Port"), { target: { value: "9001" } });
    fireEvent.change(dialog.getByLabelText("Local Port"), { target: { value: "19001" } });
    fireEvent.change(dialog.getByLabelText("Label"), { target: { value: "Metrics" } });
    fireEvent.submit(dialog.getByLabelText("Remote Port").closest("form")!);
    expect(await dialog.findByText("127.0.0.1:19001")).toBeVisible();
    expect(update).toHaveBeenCalledWith("ssh-home-1", {
      kind: "start", name: "Metrics", bindPort: 19001, targetPort: 9001, targetHost: "127.0.0.1",
    });
    expect(saveHost).not.toHaveBeenCalled();
  });

  it("keeps a forwarded port in place from connecting to connected before promoting it to Active Tunnels", async () => {
    const { api, opsApi, update } = createSshFixture();
    api.discoverRemotePorts = vi.fn().mockResolvedValue([
      { port: 6379, bindAddress: "127.0.0.1", process: "redis-server", pid: 777, serviceHint: "Redis" },
    ]);
    render(<Harness api={api} opsApi={opsApi} />);
    fireEvent.click(await screen.findByRole("button", { name: "New SSH session for HomeMini" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remote Listening Ports" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Remote Listening Ports" }));

    const forward = await dialog.findByRole("button", { name: "Forward Redis port 6379" });
    let ready!: (rules: PortForwardRule[]) => void;
    update.mockImplementationOnce(() => new Promise((resolve) => { ready = resolve; }));
    fireEvent.click(forward);
    // Phase 1: stays inside Listening on Server in amber connecting state (does not vanish immediately).
    const listening = within(dialog.getByRole("region", { name: "Listening on Server" }));
    expect(listening.getByText("Connecting…")).toBeVisible();
    expect(listening.getByText(":6379").closest("li")).toHaveAttribute("data-stage", "connecting");
    expect(dialog.queryByRole("region", { name: "Active Tunnels" })).toBeNull();

    // Phase 2: transitions to green connected state IN PLACE before sliding up.
    act(() => ready([{ id: "redis", kind: "local", enabled: true, name: "Redis",
      bindHost: "127.0.0.1", bindPort: 6379, targetHost: "127.0.0.1", targetPort: 6379 }]));
    expect(await listening.findByRole("button", { name: "Copy 127.0.0.1:6379" })).toBeVisible();
    expect(listening.getByText(":6379").closest("li")).toHaveAttribute("data-stage", "connected");
    expect(dialog.queryByRole("region", { name: "Active Tunnels" })).toBeNull();

    // Phase 3: after the green confirmation beat, promotes smoothly into Active Tunnels.
    const active = within(await dialog.findByRole("region", { name: "Active Tunnels" }));
    expect(active.getByText(":6379")).toBeVisible();
    expect(active.getByRole("button", { name: "Copy 127.0.0.1:6379" })).toBeVisible();
  });

  it("filters with inline host groups and numbers only the visible sessions", async () => {
    const { api, opsApi, mocks, listeners } = createSshFixture();
    const switchWorkspace = vi.fn();
    render(<ShortcutHarness api={api} opsApi={opsApi} switchWorkspace={switchWorkspace} />);
    await screen.findByRole("tab");
    expect(screen.queryByRole("group", { name: "Terminal tab groups" })).toBeNull();
    const sidebar = within(screen.getByRole("complementary", { name: "SSH Hosts and Tunnels" }));
    fireEvent.click(await sidebar.findByRole("button", { name: "New SSH session for HomeMini" }));
    const groups = within(await screen.findByRole("group", { name: "Terminal tab groups" }));
    expect(groups.queryByRole("combobox")).toBeNull();
    const local = groups.getByRole("button", { name: "Local" });
    const remote = groups.getByRole("button", { name: "SSH · HomeMini" });
    expect(groups.getAllByRole("button")).toHaveLength(2);
    await waitFor(() => expect(listeners.has("ssh-home-1")).toBe(true));
    act(() => listeners.get("ssh-home-1")?.({ kind: "connectionState", state: "active" }));
    const connected = within(await sidebar.findByRole("region", { name: "Connected" }));
    fireEvent.click(connected.getByRole("button", { name: "New SSH session for HomeMini" }));
    await screen.findByRole("tab", { name: "HomeMini 2" });
    fireEvent.click(remote);
    expect(remote).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(remote).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "1", metaKey: true });
    expect(screen.getByRole("tab", { name: "HomeMini" })).toHaveAttribute("aria-selected", "true");
    expect(switchWorkspace).not.toHaveBeenCalled();
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      fireEvent.keyDown(remote, { key: "[", metaKey: true });
      expect(screen.getByRole("tab", { name: "HomeMini 2" })).toHaveAttribute("aria-selected", "true");
      expect(remote).toHaveAttribute("aria-pressed", "true");
    } finally {
      platform.mockRestore();
    }
    fireEvent.click(local);
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(local).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(local);
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    fireEvent.click(remote);
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    expect(screen.getAllByRole("tab")).toHaveLength(4);
    expect(remote).toHaveAttribute("aria-pressed", "false");
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("keeps SSH login interactive but outside broadcast until confirmed, including after state loss", async () => {
    const { mocks, emit } = await launchSshForReconnect(true);
    act(() => emit({ kind: "connectionState", state: "unverified" }));
    fireEvent.click(screen.getByRole("button", { name: "Tile Open Terminals into Grid" }));
    const toggle = () => screen.getByRole("button", { name: /Toggle Broadcast Sync/ });
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    await act(() => { terminalInput[1]("q"); return Promise.resolve(); });
    expect(mocks.write.mock.calls.map(([id]) => id)).toEqual(["ssh-home-1"]);
    act(() => emit({ kind: "connectionState", state: "active" }));
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    act(() => emit({ kind: "connectionState", state: "unverified" }));
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    act(() => emit({ kind: "connectionState", state: "active" }));
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps an unverified SSH login out of the connected host count", async () => {
    const { emit } = await launchSshForReconnect(true);
    const sidebar = within(screen.getByRole("complementary", { name: "SSH Hosts and Tunnels" }));
    const host = sidebar.getByRole("button", { name: "New SSH session for HomeMini" }).closest(".ops-host-card");
    expect(host).toHaveAttribute("data-state", "connecting");
    act(() => emit({ kind: "connectionState", state: "unverified" }));
    expect(sidebar.queryByRole("region", { name: "Connected" })).toBeNull();
    expect(sidebar.getByRole("region", { name: "Open sessions" })).toBeVisible();
    expect(host).toHaveAttribute("data-state", "connecting");
    expect(host?.querySelector(".ops-host-status-dot")).toHaveAttribute("aria-label", "Login unconfirmed");
    act(() => emit({ kind: "connectionState", state: "active" }));
    expect(host).toHaveAttribute("data-state", "connected");
    expect(sidebar.getByRole("region", { name: "Connected" })).toBeVisible();
  });

  it("moves a host into Connected and manages independent SSH sessions from its card", async () => {
    const { api, mocks, opsApi, listeners } = createSshFixture();
    render(<Harness api={api} opsApi={opsApi} />);

    const sidebar = within(screen.getByRole("complementary", { name: "SSH Hosts and Tunnels" }));
    const newSession = await sidebar.findByRole("button", { name: "New SSH session for HomeMini" });
    expect(sidebar.queryByRole("region", { name: "Connected" })).toBeNull();
    fireEvent.click(newSession);

    await waitFor(() => expect(listeners.has("ssh-home-1")).toBe(true));
    act(() => listeners.get("ssh-home-1")?.({ kind: "connectionState", state: "active" }));
    const connected = within(await sidebar.findByRole("region", { name: "Connected" }));
    fireEvent.click(connected.getByRole("button", { name: "1 session" }));
    expect(connected.queryByRole("list", { name: "SSH sessions for HomeMini" })).toBeNull();
    fireEvent.click(connected.getByRole("button", { name: "New SSH session for HomeMini" }));

    const sessions = within(connected.getByRole("list", { name: "SSH sessions for HomeMini" }));
    expect(connected.getByRole("button", { name: "2 sessions" })).toHaveAttribute("aria-expanded", "true");
    expect(sidebar.getByRole("button", { name: "New SSH session for HomeMini" })).toBeVisible();
    expect(await screen.findByRole("tab", { name: "HomeMini 2" })).toHaveAttribute("aria-selected", "true");

    const firstSession = sessions.getByRole("button", { name: "HomeMini" });
    const secondSession = sessions.getByRole("button", { name: "HomeMini 2" });
    firstSession.focus();
    fireEvent.keyDown(firstSession, { key: "ArrowDown" });
    expect(secondSession).toHaveFocus();
    fireEvent.keyDown(secondSession, { key: "ArrowUp" });
    expect(firstSession).toHaveFocus();
    expect(secondSession).toHaveAttribute("aria-current", "true");

    fireEvent.click(firstSession);
    const firstTab = screen.getByRole("tab", { name: "HomeMini" });
    expect(firstTab).toHaveAttribute("aria-selected", "true");
    fireEvent.click(sessions.getByRole("button", { name: "Close SSH session HomeMini 2" }));
    expect(connected.getByRole("button", { name: "1 session" })).toBeVisible();
    expect(mocks.kill).toHaveBeenCalledWith("ssh-home-2");
    expect(mocks.kill).not.toHaveBeenCalledWith("ssh-home-1");

    fireEvent.click(connected.getByRole("button", { name: "Actions for HomeMini" }));
    const split = screen.getByRole("menuitem", { name: "New Session in Split Pane" });
    fireEvent.click(split);
    expect(connected.getByRole("button", { name: "2 sessions" })).toBeVisible();
    expect(sessions.getAllByText("Split")).toHaveLength(2);
    expect(screen.getByRole("tab", { selected: true })).toBe(firstTab);
    expect(sessions.getByRole("button", { name: "HomeMini 2" })).toHaveAttribute("aria-current", "true");
    fireEvent.click(sessions.getByRole("button", { name: "HomeMini" }));
    expect(screen.getByRole("tab", { selected: true })).toBe(firstTab);
    expect(sessions.getByRole("button", { name: "HomeMini" })).toHaveAttribute("aria-current", "true");

    await waitFor(() => expect(listeners.has("ssh-home-3")).toBe(true));
    act(() => listeners.get("ssh-home-3")?.({ kind: "exit", exitCode: 255 }));
    fireEvent.click(await sessions.findByRole("button", { name: "Retry SSH session HomeMini 2" }));
    await waitFor(() => expect(listeners.has("ssh-home-4")).toBe(true));
    expect(connected.getByRole("button", { name: "2 sessions" })).toBeVisible();
    expect(sessions.getByRole("button", { name: "HomeMini 2" })).toHaveAttribute("aria-current", "true");

    fireEvent.click(sessions.getByRole("button", { name: "Close SSH session HomeMini 2" }));
    fireEvent.click(sessions.getByRole("button", { name: "Close SSH session HomeMini" }));
    expect(sidebar.queryByRole("region", { name: "Connected" })).toBeNull();
    expect(sidebar.getByRole("button", { name: "New SSH session for HomeMini" })).toBeVisible();
  });

  it("uploads files from the SSH pane menu into the current remote directory", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({ sessionId: "ssh-menu-upload", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/Users/tester" });
    const directory = "/work/current";
    let uploaded = false;
    const read = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>().mockImplementation(() => Promise.resolve({
      kind: "directory", path: directory, truncated: false,
      entries: uploaded ? [{ name: "report.pdf", kind: "file" }] : [],
    }));
    api.readRemotePath = read;
    let finish!: (outcome: TerminalRemoteTransferOutcome) => void;
    const start = vi.fn<NonNullable<TerminalPlatform["remoteTransfers"]>["start"]>()
      .mockImplementation((_session, _id, _request, progress) => {
        progress({ bytes: 1024, items: 0 });
        return new Promise((resolve) => { finish = resolve; });
      });
    api.remoteTransfers = { start, cancel: vi.fn(), listenForDrop: vi.fn().mockResolvedValue(() => {}) };
    const { container } = render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);

    await screen.findByRole("button", { name: "Remote files" });
    const terminal = container.querySelector(".terminal-xterm-host")!;
    fireEvent.contextMenu(terminal);
    expect(screen.getByRole("menuitem", { name: "Paste" })).toBeEnabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Upload files…" }));

    const panel = within(screen.getByRole("complementary", { name: "Remote files" }));
    expect(await panel.findByRole("button", { name: "Cancel transfer" })).toBeEnabled();
    expect(read).toHaveBeenNthCalledWith(1, "ssh-menu-upload", null, "directory");
    expect(start).toHaveBeenCalledExactlyOnceWith("ssh-menu-upload", expect.any(String),
      { kind: "uploadFiles", directory }, expect.any(Function));

    uploaded = true;
    act(() => { finish({ completed: 1, issue: null, item: "report.pdf", residue: null }); });
    expect(await panel.findByRole("button", { name: "report.pdf" })).toBeVisible();
    expect(start).toHaveBeenCalledTimes(1);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("discards an SSH menu upload when its remote files panel is closed before the directory loads", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({ sessionId: "ssh-menu-dismiss", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/Users/tester" });
    let resolveDirectory!: (result: TerminalRemotePath) => void;
    const pendingPath = new Promise<TerminalRemotePath>((resolve) => { resolveDirectory = resolve; });
    const read = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>().mockReturnValue(pendingPath);
    api.readRemotePath = read;
    const start = vi.fn<NonNullable<TerminalPlatform["remoteTransfers"]>["start"]>().mockResolvedValue(null);
    api.remoteTransfers = { start, cancel: vi.fn(), listenForDrop: vi.fn().mockResolvedValue(() => {}) };
    const { container } = render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);

    await screen.findByRole("button", { name: "Remote files" });
    fireEvent.contextMenu(container.querySelector(".terminal-xterm-host")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Upload files…" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Close remote files" }));
    await act(async () => {
      resolveDirectory({ kind: "directory", path: "/work/current", truncated: false, entries: [] });
      await pendingPath;
    });
    expect(start).not.toHaveBeenCalled();
  });

  it("uploads a native drop to its folder and offers download without opening a preview", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({ sessionId: "ssh-transfer", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/Users/tester" });
    let uploaded = false;
    const read = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>((_session, path) => Promise.resolve(path === "/work/project/docs" ? {
      kind: "directory", path, truncated: false,
      entries: uploaded ? [{ name: "diagram.bin", kind: "file" }] : [],
    } : { kind: "directory", path: "/work/project", truncated: false,
      entries: [{ name: "docs", kind: "directory" }, { name: "data.bin", kind: "file" }] }));
    api.readRemotePath = read;
    let onDrop: ((event: TerminalRemoteDrop) => void) | undefined;
    let finish!: (outcome: TerminalRemoteTransferOutcome) => void;
    const start = vi.fn<NonNullable<TerminalPlatform["remoteTransfers"]>["start"]>()
      .mockImplementationOnce((_session, _id, _request, progress) => {
        progress({ bytes: 1024, items: 1 });
        return new Promise((resolve) => { finish = resolve; });
      })
      .mockResolvedValueOnce({ completed: 0, issue: "exists", item: "data.bin", residue: null });
    api.remoteTransfers = { start, cancel: vi.fn(), listenForDrop: (callback) => {
      onDrop = callback;
      return Promise.resolve(() => { if (onDrop === callback) onDrop = undefined; });
    } };
    render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "Remote files" }));
    const panel = within(screen.getByRole("complementary", { name: "Remote files" }));
    const folder = await panel.findByRole("button", { name: "docs" });
    const file = panel.getByRole("button", { name: "data.bin" });
    fireEvent.click(folder);
    await panel.findByText("This directory is empty.");
    await waitFor(() => expect(onDrop).toBeDefined());

    const hitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    const elementFromPoint = vi.fn().mockReturnValue(file);
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: elementFromPoint });
    try {
      act(() => { onDrop?.({ type: "drop", x: 200, y: 200, token: "test-token" }); });
      expect(start).not.toHaveBeenCalled();
      elementFromPoint.mockReturnValue(folder);
      act(() => { onDrop?.({ type: "over", x: 200, y: 200 }); });
      expect(folder).toHaveAttribute("data-remote-drop-active");
      expect(panel.getByText("/work/project/docs")).toBeVisible();
      act(() => { onDrop?.({ type: "drop", x: 200, y: 200, token: "test-token" }); });
      expect(start).toHaveBeenCalledWith("ssh-transfer", expect.any(String),
        { kind: "uploadDrop", directory: "/work/project/docs", token: "test-token" }, expect.any(Function));
      expect(folder).not.toHaveAttribute("data-remote-drop-active");
      expect(panel.getByRole("button", { name: "Cancel transfer" })).toBeEnabled();
      uploaded = true;
      act(() => { finish({ completed: 1, issue: null, item: "diagram.bin", residue: null }); });
      expect(await panel.findByRole("button", { name: "diagram.bin" })).toBeVisible();
      expect(panel.getByRole("button", { name: "docs" })).toBe(folder);
      expect(folder).toHaveAttribute("aria-expanded", "true");
      expect(read.mock.calls.map(([, path]) => path)).toEqual([null, "/work/project/docs", "/work/project/docs"]);

      fireEvent.keyDown(file, { key: "F10", shiftKey: true });
      fireEvent.click(screen.getByRole("menuitem", { name: "Download file to…" }));
      expect(start).toHaveBeenLastCalledWith("ssh-transfer", expect.any(String),
        { kind: "download", path: "/work/project/data.bin", expected: "file" }, expect.any(Function));
      expect(await panel.findByRole("alert")).toHaveTextContent("An item with the same name already exists");
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      if (hitTest) Object.defineProperty(document, "elementFromPoint", hitTest);
      else Reflect.deleteProperty(document, "elementFromPoint");
    }
  });

  it("accepts drops on the empty preview for the current or selected directory only", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({ sessionId: "ssh-drop", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/Users/tester" });
    api.readRemotePath = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>()
      .mockResolvedValueOnce({ kind: "directory", path: "/work", truncated: false, entries: [
        { name: "docs", kind: "directory" }, { name: "notes.txt", kind: "file" },
      ] })
      .mockResolvedValueOnce({ kind: "directory", path: "/work/docs", truncated: false, entries: [] })
      .mockResolvedValueOnce({ kind: "file", text: "Deployment notes", truncated: false });
    let onDrop: ((event: TerminalRemoteDrop) => void) | undefined;
    const start = vi.fn<NonNullable<TerminalPlatform["remoteTransfers"]>["start"]>().mockResolvedValue(null);
    api.remoteTransfers = { start, cancel: vi.fn(), listenForDrop: (callback) => {
      onDrop = callback;
      return Promise.resolve(() => { if (onDrop === callback) onDrop = undefined; });
    } };
    render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Remote files" }));
    const panel = within(screen.getByRole("complementary", { name: "Remote files" }));
    const preview = await panel.findByRole("region", { name: "Remote file preview" });
    const prompt = await within(preview).findByText("Select a file to preview.");
    const hitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    const elementFromPoint = vi.fn().mockReturnValue(prompt);
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: elementFromPoint });
    try {
      act(() => { onDrop?.({ type: "over", x: 400, y: 100 }); });
      expect(preview).toHaveAttribute("data-remote-drop-active");
      expect(panel.getByText("/work")).toBeVisible();
      act(() => { onDrop?.({ type: "leave" }); });
      expect(preview).not.toHaveAttribute("data-remote-drop-active");
      expect(panel.queryByText("/work")).toBeNull();
      act(() => { onDrop?.({ type: "drop", x: 400, y: 100, token: "file" }); });
      await waitFor(() => expect(onDrop).toBeDefined());
      expect(start).toHaveBeenCalledWith("ssh-drop", expect.any(String),
        { kind: "uploadDrop", directory: "/work", token: "file" }, expect.any(Function));

      fireEvent.click(panel.getByRole("button", { name: "docs" }));
      await panel.findByText("This directory is empty.");
      elementFromPoint.mockReturnValue(preview);
      act(() => { onDrop?.({ type: "over", x: 400, y: 300 }); });
      expect(panel.getByText("/work/docs")).toBeVisible();
      act(() => { onDrop?.({ type: "drop", x: 400, y: 300, token: "folder" }); });
      await waitFor(() => expect(onDrop).toBeDefined());
      expect(start).toHaveBeenLastCalledWith("ssh-drop", expect.any(String),
        { kind: "uploadDrop", directory: "/work/docs", token: "folder" }, expect.any(Function));
      expect(preview).not.toHaveAttribute("data-remote-drop-active");

      fireEvent.click(panel.getByRole("button", { name: "notes.txt" }));
      await within(preview).findByText("Deployment notes");
      act(() => { onDrop?.({ type: "drop", x: 400, y: 300, token: "ignored" }); });
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      if (hitTest) Object.defineProperty(document, "elementFromPoint", hitTest);
      else Reflect.deleteProperty(document, "elementFromPoint");
    }
  });

  it("refreshes the upload folder on a conflict even when its first listing is still in flight", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({ sessionId: "ssh-upload-conflict", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/work" });
    const emptyFolder = { kind: "directory", path: "/work/docs", truncated: false, entries: [] } satisfies TerminalRemotePath;
    const updatedFolder = { ...emptyFolder, entries: [{ name: "report.pdf", kind: "file" as const }] };
    let finishFirstListing!: (result: TerminalRemotePath) => void;
    const firstListing = new Promise<TerminalRemotePath>((resolve) => { finishFirstListing = resolve; });
    let listingCount = 0;
    const read = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>((_session, path) => {
      if (path === "/work/docs") return ++listingCount === 1 ? firstListing : Promise.resolve(updatedFolder);
      return Promise.resolve({ kind: "directory", path: "/work", truncated: false, entries: [{ name: "docs", kind: "directory" }] });
    });
    api.readRemotePath = read;
    const start = vi.fn<NonNullable<TerminalPlatform["remoteTransfers"]>["start"]>()
      .mockResolvedValue({ completed: 0, issue: "exists", item: "report.pdf", residue: null });
    api.remoteTransfers = { start, cancel: vi.fn(), listenForDrop: vi.fn().mockResolvedValue(() => {}) };
    render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "Remote files" }));
    const panel = within(screen.getByRole("complementary", { name: "Remote files" }));
    const docs = await panel.findByRole("button", { name: "docs" });
    fireEvent.click(docs);
    await waitFor(() => expect(listingCount).toBe(1));
    fireEvent.contextMenu(docs);
    fireEvent.click(screen.getByRole("menuitem", { name: "Upload files…" }));

    expect(await panel.findByRole("alert")).toHaveTextContent("An item with the same name already exists");
    const report = await panel.findByRole("button", { name: "report.pdf" });
    await act(async () => {
      finishFirstListing(emptyFolder);
      await firstListing;
    });
    expect(report).toBeVisible();
    expect(docs).toHaveAttribute("aria-expanded", "true");
    expect(start).toHaveBeenCalledWith("ssh-upload-conflict", expect.any(String),
      { kind: "uploadFiles", directory: "/work/docs" }, expect.any(Function));
    expect(read.mock.calls.map(([, path]) => path)).toEqual([null, "/work/docs", "/work/docs"]);

    fireEvent.click(panel.getByRole("button", { name: "Show remote folder" }));
    await waitFor(() => expect(panel.getByRole("button", { name: "report.pdf" })).toHaveFocus());
    expect(panel.getByRole("textbox", { name: "Remote path" })).toHaveValue("/work/docs");
  });

  it("shows the local download location, retries a conflict and copies the actual saved path", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({ sessionId: "ssh-download", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/srv" });
    let finishPreview!: (result: TerminalRemotePath) => void;
    const pendingPreview = new Promise<TerminalRemotePath>((resolve) => { finishPreview = resolve; });
    api.readRemotePath = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>((_session, path) => {
      if (path === "/srv/docs/guide.md") return pendingPreview;
      return Promise.resolve(path === "/srv/docs"
        ? { kind: "directory", path, truncated: false, entries: [{ name: "guide.md", kind: "file" }] }
        : { kind: "directory", path: "/srv", truncated: false, entries: [{ name: "docs", kind: "directory" }] });
    });
    const copy = vi.fn().mockResolvedValue(undefined);
    api.writeClipboardText = copy;
    let finish!: (outcome: TerminalRemoteTransferOutcome) => void;
    const start = vi.fn<NonNullable<TerminalPlatform["remoteTransfers"]>["start"]>()
      .mockResolvedValueOnce({ completed: 0, issue: "exists", item: "guide.md", residue: null, localDirectory: "/Users/tester/Downloads" })
      .mockResolvedValueOnce(null)
      .mockImplementationOnce((_session, _id, _request, progress) => {
        progress({ bytes: 0, items: 0, localDirectory: "/Users/tester/Documents" });
        progress({ bytes: 1024, items: 1 });
        return new Promise((resolve) => { finish = resolve; });
      });
    api.remoteTransfers = { start, cancel: vi.fn(), listenForDrop: vi.fn().mockResolvedValue(() => {}) };
    render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "Remote files" }));
    const panel = within(screen.getByRole("complementary", { name: "Remote files" }));
    fireEvent.click(await panel.findByRole("button", { name: "docs" }));
    fireEvent.click(await panel.findByRole("button", { name: "guide.md" }));
    expect(panel.getByRole("button", { name: "Upload" })).toHaveAttribute("title", "Upload to /srv/docs");
    fireEvent.click(panel.getByRole("button", { name: "Download file to…" }));
    act(() => { finishPreview({ kind: "file", text: "# Guide", truncated: false }); });
    expect(await panel.findByText("/Users/tester/Downloads")).toBeVisible();
    fireEvent.click(panel.getByRole("button", { name: "Choose another folder…" }));
    fireEvent.click(await panel.findByRole("button", { name: "Choose another folder…" }));
    expect(start).toHaveBeenCalledTimes(3);
    expect(start).toHaveBeenLastCalledWith("ssh-download", expect.any(String),
      { kind: "download", path: "/srv/docs/guide.md", expected: "file" }, expect.any(Function));
    expect(panel.getByText("/Users/tester/Documents")).toBeVisible();
    expect(panel.getByText("1.0 KiB transferred · 1 entries processed")).toBeVisible();

    act(() => { finish({ completed: 1, issue: null, item: "guide.md", residue: null }); });
    expect(await panel.findByText("Saved to")).toBeVisible();
    fireEvent.click(panel.getByRole("button", { name: "Copy saved path" }));
    expect(copy).toHaveBeenCalledWith("/Users/tester/Documents/guide.md");
    expect(await screen.findByText("Saved path copied")).toBeVisible();
  });

  it("keeps directory rows in place during expansion and when a refresh fails", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({
      sessionId: "ssh-refresh", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/Users/tester",
    });
    const root = { kind: "directory", path: "/srv", truncated: false,
      entries: [{ name: "docs", kind: "directory" }] } satisfies TerminalRemotePath;
    let finishFolder!: (result: TerminalRemotePath) => void;
    const folder = new Promise<TerminalRemotePath>((resolve) => { finishFolder = resolve; });
    let readFailed = false;
    api.readRemotePath = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>((_session, path) => {
      if (readFailed) return Promise.reject(new Error("Folder temporarily unavailable"));
      return path === "/srv/docs" ? folder : Promise.resolve(root);
    });
    render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "Remote files" }));
    const panel = within(screen.getByRole("complementary", { name: "Remote files" }));
    const tree = await panel.findByRole("tree", { name: "Files" });
    const preview = within(panel.getByRole("region", { name: "Remote file preview" }));
    const docs = within(tree).getByRole("button", { name: "docs" });
    fireEvent.click(docs);
    expect(await preview.findByText("Reading remote path…")).toBeVisible();
    expect(within(tree).queryByRole("status")).toBeNull();
    act(() => {
      finishFolder({ kind: "directory", path: "/srv/docs", truncated: false, entries: [{ name: "guide.md", kind: "file" }] });
    });
    const guide = await within(tree).findByRole("button", { name: "guide.md" });
    const refresh = panel.getByRole("button", { name: "Refresh remote files" });

    readFailed = true;
    fireEvent.click(refresh);
    expect(await preview.findByRole("alert")).toHaveTextContent("Showing the last listing");
    expect(panel.getByRole("tree", { name: "Files" })).toBe(tree);
    expect(docs).toHaveAttribute("aria-expanded", "true");
    expect(within(tree).getByRole("button", { name: "guide.md" })).toBe(guide);
    expect(within(tree).queryByRole("alert")).toBeNull();

    readFailed = false;
    fireEvent.click(refresh);
    await waitFor(() => expect(refresh).not.toHaveAttribute("aria-disabled", "true"));
    expect(preview.queryByRole("alert")).toBeNull();
    expect(within(tree).getByRole("button", { name: "guide.md" })).toBe(guide);
  });

  it("uses shared OpenAPI and SVG previews and shows partial remote documents as source", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({
      sessionId: "ssh-docs", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/Users/tester",
    });
    const openApi = `openapi: 3.0.3
info:
  title: Sample API
  version: 1.0.0
  description: |
    ![Workspace diagram](docs/diagram.png)

    ![External diagram](https://example.test/diagram.png)
paths:
  /health:
    get:
      responses:
        '200':
          description: OK
`;
    api.readRemotePath = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>()
      .mockResolvedValueOnce({ kind: "directory", path: "/srv", truncated: false,
        entries: ["api.yaml", "logo.svg", "large.md"].map((name) => ({ name, kind: "file" as const })) })
      .mockResolvedValueOnce({ kind: "file", text: openApi, truncated: false })
      .mockResolvedValueOnce({ kind: "file", text: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>', truncated: false })
      .mockResolvedValueOnce({ kind: "file", text: "# Partial document", truncated: true });
    const localImage = vi.spyOn(agentDriver, "readAgentPreviewImage").mockResolvedValue("");
    try {
      render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);
      fireEvent.click(await screen.findByRole("button", { name: "Remote files" }));
      const tree = within(await screen.findByRole("tree", { name: "Files" }));
      const panel = within(screen.getByRole("complementary", { name: "Remote files" }));

      fireEvent.click(tree.getByRole("button", { name: "api.yaml" }));
      const article = await panel.findByRole("article", { name: "Preview" });
      expect(within(article).getByRole("heading", { level: 1, name: "Sample API" })).toBeVisible();
      expect(panel.getByRole("button", { name: "API Docs" })).toHaveAttribute("aria-pressed", "true");
      expect(within(article).getByText("Workspace diagram")).toBeVisible();
      expect(within(article).queryByRole("img")).toBeNull();
      expect(localImage).not.toHaveBeenCalled();

      fireEvent.click(tree.getByRole("button", { name: "logo.svg" }));
      expect(await panel.findByRole("img", { name: "logo.svg" })).toHaveAttribute("src", expect.stringMatching(/^blob:/));
      expect(panel.getByRole("button", { name: "Zoom in" })).toBeVisible();

      fireEvent.click(tree.getByRole("button", { name: "large.md" }));
      expect(await panel.findByRole("textbox", { name: "/srv/large.md" })).toHaveTextContent("# Partial document");
      expect(panel.getByText("Showing the first 512 KiB of the file.")).toBeVisible();
      expect(panel.queryByRole("button", { name: "Preview" })).toBeNull();
    } finally {
      localImage.mockRestore();
    }
  });

  it("stacks Files above a readable preview in a narrow SSH panel", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValueOnce({
      sessionId: "ssh-narrow", sessionKind: "ssh", sshChannelAvailable: true,
      shellName: "HomeMini", initialCwd: "/Users/tester",
    });
    api.readRemotePath = vi.fn<NonNullable<TerminalPlatform["readRemotePath"]>>()
      .mockResolvedValueOnce({ kind: "directory", path: "/srv", entries: [{ name: "README.md", kind: "file" }], truncated: false })
      .mockResolvedValueOnce({ kind: "file", text: "Narrow preview", truncated: false });
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(340);
    try {
      render(<QueryClientProvider client={new QueryClient()}><Harness api={api} /></QueryClientProvider>);
      fireEvent.click(await screen.findByRole("button", { name: "Remote files" }));
      const tree = await screen.findByRole("tree", { name: "Files" });
      expect(screen.getByRole("separator", { name: "Resize Files" })).toHaveAttribute("aria-orientation", "horizontal");
      fireEvent.click(within(tree).getByRole("button", { name: "README.md" }));
      expect(await screen.findByText("Narrow preview")).toBeVisible();
    } finally {
      width.mockRestore();
    }
  });

  it("queues native text behind pending screenshots and separates the screenshot paths", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValue({ sessionId: "ssh-1", sessionKind: "ssh", sshChannelAvailable: true, shellName: "dev", initialCwd: "" });
    let finish!: (path: string) => void;
    const upload = vi.fn<NonNullable<TerminalPlatform["uploadScreenshot"]>>()
      .mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce("/tmp/second.jpg");
    api.uploadScreenshot = upload;
    const { container } = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const host = container.querySelector(".terminal-xterm-host")!;
    for (const byte of [1, 2]) {
      const file = { type: "image/png", size: 1, arrayBuffer: () => Promise.resolve(new Uint8Array([byte]).buffer) };
      expect(fireEvent.paste(host, { clipboardData: { files: [file], items: [] } })).toBe(false);
    }
    await waitFor(() => expect(upload).toHaveBeenCalledExactlyOnceWith("ssh-1", new Uint8Array([1]), expect.any(AbortSignal)));
    expect(fireEvent.paste(host, { clipboardData: { files: [], items: [], getData: () => " note" } })).toBe(false);
    expect(mocks.write).not.toHaveBeenCalled();
    await act(() => { finish("/tmp/first.png"); return Promise.resolve(); });
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(3));
    expect(upload.mock.calls[1]).toEqual(["ssh-1", new Uint8Array([2]), expect.any(AbortSignal)]);
    expect(mocks.write.mock.calls.map(([id, data]) => [id, inputText(data)]))
      .toEqual([["ssh-1", "/tmp/first.png"], ["ssh-1", " /tmp/second.jpg"], ["ssh-1", " note"]]);
  });

  it("reviews multiline terminal paste before sending and lets the user cancel", async () => {
    const { api, mocks } = createMockTerminalApi();
    const { container } = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const host = container.querySelector(".terminal-xterm-host")!;
    const text = "line one\r\nline two\r\n";
    const paste = () => fireEvent.paste(host, { clipboardData: { getData: () => text, items: [], files: [] } });
    expect(paste()).toBe(false);
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Review terminal paste" })).getByRole("button", { name: "Cancel" }));
    expect(mocks.write).not.toHaveBeenCalled();
    expect(paste()).toBe(false);
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Review terminal paste" })).getByRole("button", { name: "Paste text" }));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    expect(inputText(mocks.write.mock.calls[0][1])).toBe(text);
  });

  it("offers plain text when an SSH paste contains both text and an image", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValue({ sessionId: "ssh-1", sessionKind: "ssh", sshChannelAvailable: true, shellName: "dev", initialCwd: "" });
    const upload = vi.fn().mockResolvedValue("/tmp/image.png");
    api.uploadScreenshot = upload;
    const { container } = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    fireEvent.paste(container.querySelector(".terminal-xterm-host")!, {
      clipboardData: { getData: () => "text", items: [], files: [{ type: "image/png", size: 1 }] },
    });
    const review = await screen.findByRole("dialog", { name: "Review terminal paste" });
    expect(within(review).getByRole("button", { name: "Upload image to dev" })).toBeVisible();
    expect(upload).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole("button", { name: "Paste text" }));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    expect(inputText(mocks.write.mock.calls[0][1])).toBe("text");
    expect(upload).not.toHaveBeenCalled();
  });

  it("cancels a screenshot upload without submitting its path and continues with queued text", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValue({ sessionId: "ssh-1", sessionKind: "ssh", sshChannelAvailable: true, shellName: "dev", initialCwd: "" });
    const upload = vi.fn<NonNullable<TerminalPlatform["uploadScreenshot"]>>((_id, _bytes, signal) =>
      new Promise<string>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })));
    api.uploadScreenshot = upload;
    const { container } = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const host = container.querySelector(".terminal-xterm-host")!;
    fireEvent.paste(host, { clipboardData: { items: [], files: [{
      type: "image/png", size: 1, arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)),
    }] } });
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    fireEvent.paste(host, { clipboardData: { getData: () => "after cancel", items: [], files: [] } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel screenshot upload" }));
    expect(await screen.findByText("Screenshot upload cancelled.")).toBeVisible();
    expect(upload.mock.calls[0][2]?.aborted).toBe(true);
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    expect(inputText(mocks.write.mock.calls[0][1])).toBe("after cancel");
  });

  it("never sends a late upload result into a changed prompt or replacement SSH session", async () => {
    const { api, listeners, mocks } = createMockTerminalApi();
    mocks.spawn.mockImplementation((_input, handler) => {
      const sessionId = `ssh-${listeners.size}`;
      listeners.set(sessionId, handler);
      return Promise.resolve({ sessionId, sessionKind: "ssh", sshChannelAvailable: true, shellName: "dev", initialCwd: "" });
    });
    let finish!: (path: string) => void;
    const upload = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    api.uploadScreenshot = upload;
    const { container } = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const host = container.querySelector(".terminal-xterm-host")!;
    const file = { type: "image/jpeg", size: 1, arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)) };
    const paste = () => fireEvent.paste(host, { clipboardData: { files: [file], items: [] } });
    paste();
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    act(() => {
      terminalKey[0]({ key: "\r", domEvent: new KeyboardEvent("keydown", { key: "Enter" }) });
      terminalInput[0]("\r");
    });
    await act(() => { finish("/tmp/first.jpg"); return Promise.resolve(); });
    expect(screen.getByText(/Image ready/)).toHaveTextContent("/tmp/first.jpg");
    expect(mocks.write.mock.calls.map(([, data]) => inputText(data))).toEqual(["\r"]);
    fireEvent.click(screen.getByRole("button", { name: "Insert path" }));
    paste();
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    act(() => listeners.get("ssh-0")?.({ kind: "exit", exitCode: 1 }));
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
    await screen.findByText("Running");
    await act(() => { finish("/tmp/stale.jpg"); return Promise.resolve(); });
    expect(mocks.write.mock.calls.map(([id, data]) => [id, inputText(data)]))
      .toEqual([["ssh-0", "\r"], ["ssh-0", "/tmp/first.jpg"]]);
  });

  it("uses one clipboard snapshot for menu paste and never re-reads a native image paste without a File", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValue({ sessionId: "ssh-1", sessionKind: "ssh", sshChannelAvailable: true, shellName: "dev", initialCwd: "" });
    const path = "/tmp/nodalstudio-test/screenshot.png";
    const upload = vi.fn().mockResolvedValue(path);
    api.uploadScreenshot = upload;
    const image = { type: "image/png", size: 2, arrayBuffer: () => Promise.resolve(new Uint8Array([2, 5]).buffer) };
    const read = vi.fn().mockResolvedValue([{ types: ["image/png"], getType: () => Promise.resolve(image) }]);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const readText = vi.fn().mockResolvedValue("new clipboard text");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { read, readText } });
    try {
      const { container } = render(<Harness api={api} detailsOpen />);
      await screen.findByText("Running");
      const host = container.querySelector(".terminal-xterm-host")!;
      expect(read).not.toHaveBeenCalled();
      fireEvent.contextMenu(host);
      fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
      await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
      fireEvent.paste(host, { clipboardData: { files: [], items: [], types: ["image/png"] } });
      expect(await screen.findByText(/This paste contained no readable image/)).toBeVisible();
      fireEvent.paste(host, { clipboardData: { files: [], types: ["Files", "text/plain"],
        items: [{ kind: "file", type: "image/png", getAsFile: () => null }] } });
      expect(read).toHaveBeenCalledTimes(1);
      read.mockRejectedValueOnce(new Error("Permission denied"));
      fireEvent.contextMenu(host);
      fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
      expect(await screen.findByText(/No readable text or image/)).toBeVisible();
      expect(readText).not.toHaveBeenCalled();
      expect(upload).toHaveBeenCalledTimes(1);
      expect(mocks.write.mock.calls.map(([, data]) => inputText(data))).toEqual([path]);
      let grantRead!: (items: unknown[]) => void;
      read.mockImplementationOnce(() => new Promise((resolve) => { grantRead = resolve; }));
      fireEvent.contextMenu(host);
      fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
      act(() => {
        terminalKey[0]({ key: "\r", domEvent: new KeyboardEvent("keydown", { key: "Enter" }) });
        terminalInput[0]("\r");
        grantRead([{ types: ["text/plain"], getType: () => Promise.resolve({ text: () => Promise.resolve("delayed text") }) }]);
      });
      expect(await screen.findByText(/Terminal input changed before the text was ready/)).toBeVisible();
      expect(mocks.write.mock.calls.map(([, data]) => inputText(data))).toEqual([path, "\r"]);
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("cancels queued pastes on an offline transition and accepts a new explicit paste afterward", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValue({ sessionId: "ssh-1", sessionKind: "ssh", sshChannelAvailable: true, shellName: "dev", initialCwd: "" });
    let stop!: (error: Error) => void;
    const upload = vi.fn<NonNullable<TerminalPlatform["uploadScreenshot"]>>()
      .mockImplementationOnce(() => new Promise<string>((_resolve, reject) => { stop = reject; }))
      .mockResolvedValueOnce("/tmp/new.png");
    api.uploadScreenshot = upload;
    const { container } = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const host = container.querySelector(".terminal-xterm-host")!;
    const paste = (byte: number) => fireEvent.paste(host, { clipboardData: { items: [], files: [{
      type: "image/png", size: 1, arrayBuffer: () => Promise.resolve(new Uint8Array([byte]).buffer),
    }] } });
    paste(1);
    paste(2);
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    await act(() => { stop(new Error("[NODAL_TERM_ERR:OFFLINE] Offline mode stopped the screenshot upload.")); return Promise.resolve(); });
    expect(await screen.findByText(/canceled the remaining queued pastes/)).toBeVisible();
    expect(mocks.write).not.toHaveBeenCalled();
    paste(3);
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls.map(([, bytes]) => Array.from(bytes))).toEqual([[1], [3]]);
    expect(inputText(mocks.write.mock.calls[0][1])).toBe("/tmp/new.png");
  });

  it("distinguishes an xterm protocol reply from a Mac editing shortcut during uploads", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { api, listeners, mocks } = createMockTerminalApi();
      mocks.spawn.mockImplementation((_input, handler) => {
        listeners.set("ssh-1", handler);
        return Promise.resolve({ sessionId: "ssh-1", sessionKind: "ssh", sshChannelAvailable: true, shellName: "dev", initialCwd: "" });
      });
      let finish!: (path: string) => void;
      const upload = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
      api.uploadScreenshot = upload;
      const { container } = render(<Harness api={api} detailsOpen />);
      await screen.findByText("Running");
      const host = container.querySelector(".terminal-xterm-host")!;
      const file = { type: "image/png", size: 1, arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)) };
      const paste = () => fireEvent.paste(host, { clipboardData: { files: [file], items: [] } });
      paste();
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
      act(() => listeners.get("ssh-1")?.({ kind: "data", bytes: new TextEncoder().encode("\x1b]11;?\x07") }));
      await act(() => { finish("/tmp/auto.png"); return Promise.resolve(); });
      expect(mocks.write.mock.calls.map(([, data]) => inputText(data))).toEqual(["\x1b]11;rgb:ffff/ffff/ffff\x1b\\", "/tmp/auto.png"]);
      paste();
      paste();
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
      act(() => { keyboardHandlers[0](new KeyboardEvent("keydown", { key: "Backspace", metaKey: true })); });
      await act(() => { finish("/tmp/manual1.png"); return Promise.resolve(); });
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(3));
      await act(() => { finish("/tmp/manual2.png"); return Promise.resolve(); });
      expect(mocks.write.mock.calls.map(([, data]) => inputText(data)).at(-1)).toBe("\x15");
      expect(screen.getByText(/Image ready/)).toHaveTextContent("/tmp/manual1.png /tmp/manual2.png");
      fireEvent.click(screen.getByRole("button", { name: "Insert path" }));
      expect(mocks.write.mock.calls.map(([, data]) => inputText(data)).at(-1)).toBe("/tmp/manual1.png /tmp/manual2.png");
    } finally {
      platform.mockRestore();
    }
  });

  it("leaves images in local terminals alone and rejects oversized or failed SSH uploads without writing input", async () => {
    const { api, mocks } = createMockTerminalApi();
    const upload = vi.fn().mockRejectedValue(new Error("Connection closed"));
    api.uploadScreenshot = upload;
    const local = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const image = { type: "image/png", size: 5, arrayBuffer: () => Promise.resolve(new ArrayBuffer(5)) };
    const paste = (host: Element, size: number) => fireEvent.paste(host, {
      clipboardData: { files: [{ ...image, size }], items: [] },
    });
    expect(paste(local.container.querySelector(".terminal-xterm-host")!, 5)).toBe(true);
    local.unmount();
    mocks.spawn.mockResolvedValue({ sessionId: "ssh-1", sessionKind: "ssh", sshChannelAvailable: true, shellName: "dev", initialCwd: "" });
    const { container } = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const host = container.querySelector(".terminal-xterm-host")!;
    paste(host, 16 * 1024 * 1024 + 1);
    expect(await screen.findByText(/16 MiB/)).toBeVisible();
    expect(upload).not.toHaveBeenCalled();
    paste(host, 5);
    expect(await screen.findByText(/Connection closed/)).toBeVisible();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("keeps text paste available when an SSH session has no upload channel", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValue({ sessionId: "ssh-1", sessionKind: "ssh", sshChannelAvailable: false, shellName: "dev", initialCwd: "" });
    const upload = vi.fn();
    api.uploadScreenshot = upload;
    api.readRemotePath = vi.fn();
    api.remoteTransfers = { start: vi.fn(), cancel: vi.fn(), listenForDrop: vi.fn() };
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const read = vi.fn();
    const readText = vi.fn().mockResolvedValue("text for SSH");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { read, readText } });
    try {
      const { container } = render(<Harness api={api} detailsOpen />);
      await screen.findByText("Running");
      const host = container.querySelector(".terminal-xterm-host")!;
      const image = { type: "image/png", size: 1, arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)) };
      expect(fireEvent.paste(host, { clipboardData: { files: [image], items: [] } })).toBe(true);
      fireEvent.contextMenu(host);
      expect(screen.queryByRole("menuitem", { name: "Upload files…" })).toBeNull();
      fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
      await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
      expect(inputText(mocks.write.mock.calls[0][1])).toBe("text for SSH");
      expect(read).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("discards a pending clipboard read from before an input failure even after resuming the same session", async () => {
    let resolveClipboard!: (text: string) => void;
    const pendingClipboard = new Promise<string>((resolve) => { resolveClipboard = resolve; });
    const readText = vi.fn(() => pendingClipboard);
    const clipboard = Object.getOwnPropertyDescriptor(window.navigator, "clipboard");
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { readText } });
    try {
      const { api, mocks } = createMockTerminalApi();
      const { container } = render(<Harness api={api} detailsOpen />);
      await screen.findByText("Running");
      fireEvent.contextMenu(container.querySelector(".terminal-xterm-host")!);
      fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
      expect(readText).toHaveBeenCalledOnce();

      mocks.write.mockRejectedValueOnce(new Error("partial write"));
      terminalInput[0]("a");
      fireEvent.click(await screen.findByRole("button", { name: "Resume Input" }));
      await act(async () => {
        resolveClipboard("stale clipboard text");
        await pendingClipboard;
      });
      expect(mocks.write.mock.calls.map(([, data]) => inputText(data))).toEqual(["a"]);
    } finally {
      if (clipboard) Object.defineProperty(window.navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(window.navigator, "clipboard");
    }
  });

  it("pins tab and keeps it alive when closing others", async () => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);

    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);

    // Pin first tab
    fireEvent.contextMenu(tabs[0]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Pin Tab/i }));
    expect(screen.getAllByRole("tab")[0].getAttribute("data-pinned")).toBe("true");

    // Add a third tab, then Close Others on third -> keeps pinned first + third
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(3));

    const allTabs = screen.getAllByRole("tab");
    fireEvent.contextMenu(allTabs[2]);
    const closeOthers = screen.getByRole("menuitem", { name: /Close Others/i });
    expect(closeOthers).not.toBeDisabled();
    fireEvent.click(closeOthers);

    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(mocks.kill).toHaveBeenCalledWith("session-2");
  });

  it("confirms closing other tabs when an SSH session would be ended", async () => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    mocks.spawn.mockResolvedValueOnce({ sessionId: "ssh-active", sessionKind: "ssh", shellName: "review host", initialCwd: "" });
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    await screen.findByText("SSH · review host");
    const closeOthers = () => {
      fireEvent.contextMenu(screen.getAllByRole("tab")[0]);
      fireEvent.click(screen.getByRole("menuitem", { name: "Close Others" }));
    };
    closeOthers();
    const dialog = screen.getByRole("dialog", { name: "Close other terminal tabs?" });
    expect(mocks.kill).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    closeOthers();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close Others" }));
    await waitFor(() => expect(mocks.kill).toHaveBeenCalledWith("ssh-active"));
    expect(screen.getAllByRole("tab")).toHaveLength(1);
  });

  it("shows a text-only clipboard message on local terminals when menu paste cannot read text", async () => {
    const { api } = createMockTerminalApi();
    const readText = vi.fn().mockRejectedValueOnce(new Error("Permission denied"));
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
    try {
      const { container } = render(<Harness api={api} detailsOpen />);
      await screen.findByText("Running");
      fireEvent.contextMenu(container.querySelector(".terminal-xterm-host")!);
      fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
      expect(await screen.findByText(/No readable text on the clipboard/)).toBeVisible();
      expect(screen.queryByText(/screenshot/i)).not.toBeInTheDocument();
    } finally {
      if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("closes clean or late local exits and retains diagnostics on a late SSH disconnect", async () => {
    const { api, listeners, mocks } = createMockTerminalApi();
    const nowSpy = vi.spyOn(Date, "now");
    const base = 1_700_000_000_000;
    nowSpy.mockReturnValue(base);
    try {
      render(<Harness api={api} />);

      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
      expect(screen.getAllByRole("tab")).toHaveLength(2);

      // Clean exit (code 0) closes immediately
      listeners.get("session-2")?.({ kind: "exit", exitCode: 0 });
      await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));

      // Immediate local crash (< 1.5s) stays open with Restart banner
      listeners.get("session-1")?.({ kind: "exit", exitCode: 1 });
      expect(await screen.findByText(/exited with code 1/i)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Restart" })).toBeTruthy();

      // Interactive local shell exiting after > 1.5s with non-zero `$?` closes automatically
      fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(3));
      expect(screen.getAllByRole("tab")).toHaveLength(2);
      nowSpy.mockReturnValue(base + 3000);
      listeners.get("session-3")?.({ kind: "exit", exitCode: 130 });
      await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));

      // Late SSH disconnect (> 1.5s) still retains diagnostics, Reconnect, and Copy recent output
      mocks.spawn.mockImplementationOnce((_input, handle) => {
        listeners.set("ssh-disconnect", handle);
        return Promise.resolve({ sessionId: "ssh-disconnect", shellName: "example", initialCwd: "", sessionKind: "ssh" });
      });
      fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(4));
      expect(screen.getAllByRole("tab")).toHaveLength(2);
      nowSpy.mockReturnValue(base + 6000);
      listeners.get("ssh-disconnect")?.({ kind: "exit", exitCode: 255 });
      expect(await screen.findByText(/exited with code 255/i)).toBeVisible();
      expect(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Copy recent output" })).toBeVisible();
      expect(screen.getAllByRole("tab")).toHaveLength(2);
      act(() => terminalInput[3]("discard after exit"));
      expect(mocks.write).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("reorders tabs by dragging horizontally with pointer events", async () => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);

    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));

    const tabsBefore = screen.getAllByRole("tab");
    const firstId = tabsBefore[0].getAttribute("data-terminal-tab-id");
    const secondId = tabsBefore[1].getAttribute("data-terminal-tab-id");
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();

    vi.spyOn(tabsBefore[0], "getBoundingClientRect").mockReturnValue({
      left: 0, right: 120, top: 0, bottom: 28, width: 120, height: 28, x: 0, y: 0, toJSON: () => ({}),
    });
    vi.spyOn(tabsBefore[1], "getBoundingClientRect").mockReturnValue({
      left: 128, right: 248, top: 0, bottom: 28, width: 120, height: 28, x: 128, y: 0, toJSON: () => ({}),
    });

    fireEvent.pointerDown(tabsBefore[0], { button: 0, pointerId: 1, clientX: 60, clientY: 14, isPrimary: true });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 210, clientY: 14 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 210, clientY: 14 });

    const tabsAfter = screen.getAllByRole("tab");
    expect(tabsAfter[0].getAttribute("data-terminal-tab-id")).toBe(secondId);
    expect(tabsAfter[1].getAttribute("data-terminal-tab-id")).toBe(firstId);
  });

  it("exposes out-of-band SIGINT control only for sandbox outOfBand sessions and recovers from missing folder permissions", async () => {
    const interrupt = vi.fn(() => Promise.resolve());
    const pickFolder = vi.fn(() => Promise.resolve("/Users/tester/AuthorizedProject"));
    let attempt = 0;
    const { api } = createMockTerminalApi();
    const spawn = vi.fn<TerminalPlatform["spawn"]>((input) => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.reject(
          new Error("[NODAL_TERM_ERR:FOLDER_PERMISSION_REQUIRED] Folder permission is required."),
        );
      }
      return Promise.resolve({
        sessionId: `sandbox-${attempt}`,
        shellName: "zsh",
        initialCwd: input.fallbackToContainer ? "/container/terminal" : (input.cwd ?? "/container/terminal"),
        pid: 2000 + attempt,
        sessionKind: "sandboxLocal",
        cwdSource: input.fallbackToContainer ? "containerFallback" : "authorizedFolder",
        interruptMode: "outOfBand",
        jobControl: false,
      });
    });
    const sandboxApi: TerminalPlatform = { ...api, interrupt, pickFolder, spawn };

    render(<Harness api={sandboxApi} />);

    // First spawn fails with FOLDER_PERMISSION_REQUIRED -> shows recovery buttons
    const fallbackBtn = await screen.findByRole("button", { name: "Start in App Container" });
    expect(screen.getByRole("button", { name: "Choose Folder Again…" })).toBeTruthy();

    // Clicking "Start in App Container" respawns with fallbackToContainer: true
    fireEvent.click(fallbackBtn);
    const interruptBtn = await screen.findByRole("button", { name: "Interrupt (SIGINT)" });
    expect(spawn).toHaveBeenLastCalledWith(
      expect.objectContaining({ fallbackToContainer: true }),
      expect.any(Function),
    );

    // Clicking out-of-band interrupt calls api.interrupt(sessionId)
    fireEvent.click(interruptBtn);
    expect(interrupt).toHaveBeenCalledWith("sandbox-2");
  });

  it("preserves SSH text selection through the context click and can copy a line without program clipboard access", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValue({ sessionId: "ssh-copy", sessionKind: "ssh", shellName: "dev", initialCwd: "" });
    const writeClipboardText = vi.fn<NonNullable<TerminalPlatform["writeClipboardText"]>>().mockResolvedValue(undefined);
    api.writeClipboardText = writeClipboardText;
    Object.assign(terminalMenuFixture, { screen: true, selection: "Compute Broker", line: "检查 Compute Broker 状态" });
    const { container } = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const target = container.querySelector(".xterm-screen")!;

    fireEvent.mouseDown(target, { button: 2, clientX: 48, clientY: 6 });
    fireEvent.contextMenu(target, { button: 2, clientX: 48, clientY: 6 });
    const copy = screen.getByRole("menuitem", { name: "Copy" });
    const allow = screen.getByRole("menuitemcheckbox", { name: "Allow this session to write to the clipboard" });
    const paste = screen.getByRole("menuitem", { name: /^Paste/ });
    expect(copy).toBeEnabled();
    expect(allow).toHaveAttribute("aria-checked", "false");
    expect(allow.querySelector(".schema-menu-leading svg")).not.toBeNull();
    expect(allow.querySelector(".schema-menu-leading svg")?.innerHTML)
      .not.toBe(paste.querySelector(".schema-menu-leading svg")?.innerHTML);
    fireEvent.click(copy);
    expect(writeClipboardText).toHaveBeenCalledWith("Compute Broker");

    terminalMenuFixture.selection = "";
    fireEvent.contextMenu(target, { button: 2, clientX: 48, clientY: 6 });
    expect(screen.getByRole("menuitem", { name: "Copy" })).toBeDisabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy This Line" }));
    expect(writeClipboardText).toHaveBeenLastCalledWith("检查 Compute Broker 状态");

    fireEvent.contextMenu(target, { button: 2, clientX: 48, clientY: 6 });
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Allow this session to write to the clipboard" }));
    fireEvent.contextMenu(target, { button: 2, clientX: 48, clientY: 6 });
    expect(screen.getByRole("menuitemcheckbox", { name: "Allow this session to write to the clipboard" }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("offers a foreground SSH program selection as a one-time copy when program writes are off", async () => {
    const { api, mocks } = createMockTerminalApi();
    mocks.spawn.mockResolvedValue({ sessionId: "ssh-osc-copy", sessionKind: "ssh", shellName: "dev", initialCwd: "" });
    const writeClipboardText = vi.fn<NonNullable<TerminalPlatform["writeClipboardText"]>>().mockResolvedValue(undefined);
    api.writeClipboardText = writeClipboardText;
    Object.assign(terminalMenuFixture, { screen: true, selection: "", line: "remote program output" });
    const { container } = render(<Harness api={api} detailsOpen />);
    await screen.findByText("Running");
    const terminalScreen = container.querySelector<HTMLElement>(".xterm-screen")!;
    const emitCopy = () => programClipboardWrites[0](`c;${btoa("remote selection")}`);

    emitCopy();
    fireEvent.contextMenu(terminalScreen, { button: 2, clientX: 48, clientY: 6 });
    expect(screen.queryByRole("menuitem", { name: "Copy Program Selection" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    terminalScreen.focus();
    act(() => { emitCopy(); });
    expect(writeClipboardText).not.toHaveBeenCalled();
    fireEvent.contextMenu(terminalScreen, { button: 2, clientX: 48, clientY: 6 });
    expect(screen.getByRole("menuitemcheckbox", { name: "Allow this session to write to the clipboard" }))
      .toHaveAttribute("aria-checked", "false");
    const copyProgramSelection = screen.getByRole("menuitem", { name: "Copy Program Selection" });
    const copyLine = screen.getByRole("menuitem", { name: "Copy This Line" });
    const programGlyph = copyProgramSelection.querySelector(".schema-menu-leading svg");
    const lineGlyph = copyLine.querySelector(".schema-menu-leading svg");
    expect(programGlyph).not.toBeNull();
    expect(lineGlyph).not.toBeNull();
    expect(programGlyph?.innerHTML).not.toBe(lineGlyph?.innerHTML);
    fireEvent.click(copyProgramSelection);
    await waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith("remote selection"));

    fireEvent.contextMenu(terminalScreen, { button: 2, clientX: 48, clientY: 6 });
    expect(screen.queryByRole("menuitem", { name: "Copy Program Selection" })).toBeNull();
  });

  it("renders icons, platform-aware shortcuts, danger styling, and reset/rename actions in the terminal pane context menu", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { api, mocks } = createMockTerminalApi();
      const { container } = render(<Harness api={api} />);
      await screen.findByRole("tab");

      fireEvent.contextMenu(container.querySelector(".terminal-pane")!, { clientX: 120, clientY: 120 });
      const menu = screen.getByRole("menu");
      expect(menu).toHaveClass("terminal-pane-menu");

      const items = screen.getAllByRole("menuitem");
      expect(items.length).toBeGreaterThanOrEqual(10);
      for (const item of items) {
        expect(item.querySelector(".schema-menu-leading svg")).not.toBeNull();
      }

      const shortcutOf = (name: string) =>
        screen.getByRole("menuitem", { name }).querySelector(".schema-menu-shortcut")?.textContent;
      expect(shortcutOf("Copy")).toBe("⌘C");
      expect(shortcutOf("Paste")).toBe("⌘V");
      expect(shortcutOf("Select All")).toBe("⌘A");
      expect(shortcutOf("Find in terminal")).toBe("⌘F");
      expect(shortcutOf("Split Right")).toBe("⌘D");
      expect(shortcutOf("Split Down")).toBe("⇧⌘D");
      expect(shortcutOf("Change Title")).toBe("⌘R");
      expect(shortcutOf("Clear Terminal")).toBe("⌘K");
      expect(shortcutOf("Close Pane")).toBe("⌘W");
      expect(screen.getByRole("menuitem", { name: "Close Pane" })).toHaveAttribute("data-danger", "true");

      // Reset Terminal invokes xterm reset()
      fireEvent.click(screen.getByRole("menuitem", { name: "Reset Terminal" }));
      expect(terminalResets).toHaveBeenCalledOnce();

      // Change Title opens the tab rename input
      fireEvent.contextMenu(container.querySelector(".terminal-pane")!, { clientX: 120, clientY: 120 });
      fireEvent.click(screen.getByRole("menuitem", { name: "Change Title" }));
      const renameInput = screen.getByRole("textbox", { name: "Change Title" });
      fireEvent.change(renameInput, { target: { value: "API Server" } });
      fireEvent.keyDown(renameInput, { key: "Enter" });
      expect(screen.getByRole("tab").textContent).toContain("API Server");

      // Split Right -> Maximize Pane works via menu and shows Ctrl+Shift+Enter on non-Apple platforms
      fireEvent.contextMenu(container.querySelector(".terminal-pane")!, { clientX: 120, clientY: 120 });
      fireEvent.click(screen.getByRole("menuitem", { name: "Split Right" }));
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));

      const activePane = container.querySelector('.terminal-pane[data-active="true"]')!;
      fireEvent.contextMenu(activePane, { clientX: 120, clientY: 120 });
      expect(shortcutOf("Maximize Pane")).toBe("⇧⌘Z");
      fireEvent.click(screen.getByRole("menuitem", { name: "Maximize Pane" }));

      // Non-Apple platforms render Ctrl+Shift+* hints including Ctrl+Shift+Enter for zoom
      platform.mockReturnValue("Win32");
      fireEvent.contextMenu(container.querySelector('.terminal-pane[data-active="true"]')!, { clientX: 120, clientY: 120 });
      expect(shortcutOf("Copy")).toBe("Ctrl+Shift+C");
      expect(shortcutOf("Split Down")).toBe("Ctrl+Shift+E");
      expect(shortcutOf("Restore Split Layout")).toBe("Ctrl+Shift+Enter");
      expect(shortcutOf("Close Pane")).toBe("Ctrl+Shift+W");
    } finally {
      platform.mockRestore();
    }
  });

  it("requires pressing Cmd+W twice within the confirmation window to close a pinned tab", async () => {
    const platform = vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { api, mocks } = createMockTerminalApi();
      render(<Harness api={api} />);

      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));

      // Pin the active (second) tab
      const secondTab = screen.getAllByRole("tab")[1];
      fireEvent.contextMenu(secondTab);
      fireEvent.click(screen.getByRole("menuitem", { name: /Pin Tab/i }));
      expect(screen.getAllByRole("tab")[0].getAttribute("data-pinned")).toBe("true");

      // First Cmd+W shows the confirmation HUD and keeps the pinned tab open
      act(() => {
        window.dispatchEvent(new Event("nodalstudio:terminal-close"));
      });
      expect(screen.getByRole("status")).toHaveTextContent("Press ⌘W again to close pinned tab");
      expect(screen.getAllByRole("tab")).toHaveLength(2);
      expect(mocks.kill).not.toHaveBeenCalled();

      // Pressing another key cancels the pending confirmation
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByText("Press ⌘W again to close pinned tab")).toBeNull();

      // Re-arm and press a second time immediately to confirm closing the pinned tab
      act(() => {
        window.dispatchEvent(new Event("nodalstudio:terminal-close"));
      });
      expect(screen.getByRole("status")).toHaveTextContent("Press ⌘W again to close pinned tab");
      act(() => {
        window.dispatchEvent(new Event("nodalstudio:terminal-close"));
      });

      expect(screen.queryByText("Press ⌘W again to close pinned tab")).toBeNull();
      expect(screen.getAllByRole("tab")).toHaveLength(1);
      expect(mocks.kill).toHaveBeenCalledWith("session-2");
    } finally {
      platform.mockRestore();
    }
  });

  it("clears the pinned-tab close confirmation when visibility changes or the tab is unpinned", async () => {
    const platform = vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { api, mocks } = createMockTerminalApi();
      const view = render(<Harness api={api} visible={true} />);

      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
      const tab = screen.getByRole("tab");
      fireEvent.contextMenu(tab);
      fireEvent.click(screen.getByRole("menuitem", { name: /Pin Tab/i }));
      expect(screen.getByRole("tab").getAttribute("data-pinned")).toBe("true");

      // Arm close confirmation, then hide and re-show the terminal workspace
      act(() => {
        window.dispatchEvent(new Event("nodalstudio:terminal-close"));
      });
      expect(screen.getByRole("status")).toHaveTextContent("Press ⌘W again to close pinned tab");

      view.rerender(<Harness api={api} visible={false} />);
      expect(screen.queryByText("Press ⌘W again to close pinned tab")).toBeNull();

      view.rerender(<Harness api={api} visible={true} />);
      expect(screen.queryByText("Press ⌘W again to close pinned tab")).toBeNull();

      // Re-arming after returning still requires a fresh two-step press
      act(() => {
        window.dispatchEvent(new Event("nodalstudio:terminal-close"));
      });
      expect(screen.getByRole("status")).toHaveTextContent("Press ⌘W again to close pinned tab");
      expect(mocks.kill).not.toHaveBeenCalled();

      // Unpinning the tab clears the confirmation HUD immediately
      fireEvent.contextMenu(screen.getByRole("tab"));
      fireEvent.click(screen.getByRole("menuitem", { name: /Unpin Tab/i }));
      expect(screen.queryByText("Press ⌘W again to close pinned tab")).toBeNull();
    } finally {
      platform.mockRestore();
    }
  });

  it("saves interactive SSH reconnect separately from tunnel retries", async () => {
    const { api, opsApi, saveHost } = createSshFixture();
    const catalog = await opsApi.getCatalog();
    catalog.hosts[0].autoReconnect = true;
    opsApi.getCatalog = vi.fn().mockResolvedValue(catalog);
    render(<Harness api={api} opsApi={opsApi} />);
    fireEvent.click(await screen.findByRole("button", { name: "Actions for HomeMini" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Edit Host & Tunnels/ }));
    const editor = within(screen.getByRole("dialog", { name: "Edit SSH Host" }));
    fireEvent.click(editor.getByRole("tab", { name: "Behavior" }));
    const tunnel = editor.getByRole("checkbox", { name: /Auto-reconnect tunnels/ });
    const shell = editor.getByRole("checkbox", { name: /Reconnect interactive SSH/ });
    expect(tunnel).toBeChecked();
    expect(shell).not.toBeChecked();
    fireEvent.click(shell);
    expect(tunnel).toBeChecked();
    fireEvent.click(editor.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveHost).toHaveBeenCalledOnce());
    expect(saveHost.mock.calls[0][0].profile).toMatchObject({ autoReconnect: true, autoReconnectShell: true });
  });

  async function launchSshForReconnect(autoReconnectShell?: boolean) {
    const fixture = createSshFixture();
    const { api, opsApi, listeners } = fixture;
    const catalog = await opsApi.getCatalog();
    catalog.hosts[0].autoReconnect = true;
    catalog.hosts[0].autoReconnectShell = autoReconnectShell;
    opsApi.getCatalog = vi.fn().mockResolvedValue(catalog);
    const copy = vi.fn().mockResolvedValue(undefined);
    api.writeClipboardText = copy;
    render(<Harness api={api} opsApi={opsApi} />);
    fireEvent.click(await screen.findByRole("button", { name: "New SSH session for HomeMini" }));
    await waitFor(() => expect(listeners.has("ssh-home-1")).toBe(true));
    return { ...fixture, copy, emit: listeners.get("ssh-home-1")! };
  }

  it.each([
    [undefined, true, "network", 255],
    [false, true, "network", 255],
    [true, false, "network", 255],
    [true, true, "exitCode", 255],
    [true, true, "exitCode", 42],
    [true, true, "auth", 255],
    [true, true, "hostKey", 255],
    [true, true, "offline", 255],
    [true, true, "signal", 255],
  ] as const)("requires SSH shell opt-in, prior login and a confirmed drop (%s, %s, %s, %s)", async (optIn, active, reason, exitCode) => {
    const { emit, listeners } = await launchSshForReconnect(optIn);
    act(() => {
      if (active) emit({ kind: "connectionState", state: "active" });
      else emit({ kind: "data", bytes: [65] });
      emit({ kind: "connectionState", state: "linkDown", reason });
      emit({ kind: "exit", exitCode });
    });
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Cancel reconnect" })).toBeNull();
    act(() => { window.dispatchEvent(new Event("online")); });
    expect(listeners.has("ssh-home-2")).toBe(false);
  });

  it("opens one fresh SSH shell after going back online and keeps a read-only tail without replaying input", async () => {
    Object.assign(terminalMenuFixture, { screen: true, line: "last line before loss" });
    const { copy, emit, listeners, mocks } = await launchSshForReconnect(true);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    vi.useFakeTimers();
    try {
      const oldInput = terminalInput.at(-1)!;
      let finish!: () => void;
      mocks.write.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
      act(() => {
        emit({ kind: "connectionState", state: "active" });
        oldInput("pending");
        oldInput("\r");
        online.mockReturnValue(false);
        window.dispatchEvent(new Event("offline"));
        emit({ kind: "connectionState", state: "linkDown", reason: "exitCode" });
        emit({ kind: "exit", exitCode: 255 });
      });
      expect(screen.getByText(/Waiting up to 30 seconds/)).toBeVisible();
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(listeners.has("ssh-home-2")).toBe(false);
      online.mockReturnValue(true);
      act(() => { window.dispatchEvent(new Event("online")); });
      expect(screen.getByText(/Opening a new SSH shell in 3s/)).toBeVisible();
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(listeners.has("ssh-home-2")).toBe(true);
      expect(mocks.spawn.mock.calls.at(-1)?.[0].sshReconnectKey).toBe("original-ssh-route");
      await act(() => { finish(); oldInput("discard"); return Promise.resolve(); });
      expect(mocks.write).toHaveBeenCalledOnce();
      expect(mocks.write.mock.calls[0][0]).toBe("ssh-home-1");
      const summary = screen.getByText(/Previous SSH session/);
      fireEvent.click(summary);
      expect(screen.getByText("last line before loss")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Copy previous output" }));
      expect(copy).toHaveBeenCalledWith("last line before loss");
      terminalMenuFixture.line = "login failed";
      act(() => {
        listeners.get("ssh-home-2")!({ kind: "connectionState", state: "linkDown", reason: "auth" });
        listeners.get("ssh-home-2")!({ kind: "exit", exitCode: 255 });
      });
      await act(() => vi.advanceTimersByTimeAsync(35_000));
      expect(listeners.has("ssh-home-3")).toBe(false);
      expect(screen.getByText("last line before loss")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Discard previous output" }));
      expect(screen.queryByText("last line before loss")).toBeNull();
    } finally {
      online.mockRestore();
      vi.useRealTimers();
    }
  });

  it("expires the one-shot SSH reconnect if the device stays offline", async () => {
    const { emit, listeners } = await launchSshForReconnect(true);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    vi.useFakeTimers();
    try {
      act(() => {
        emit({ kind: "connectionState", state: "active" });
        online.mockReturnValue(false);
        emit({ kind: "connectionState", state: "linkDown", reason: "exitCode" });
        emit({ kind: "exit", exitCode: 255 });
      });
      expect(screen.getByRole("button", { name: "Cancel reconnect" })).toBeVisible();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(screen.queryByRole("button", { name: "Cancel reconnect" })).toBeNull();
      online.mockReturnValue(true);
      act(() => { window.dispatchEvent(new Event("online")); });
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(listeners.has("ssh-home-2")).toBe(false);
    } finally {
      online.mockRestore();
      vi.useRealTimers();
    }
  });

  it("cancels a confirmed SSH reconnect without arming it again on an online event", async () => {
    const { emit, listeners } = await launchSshForReconnect(true);
    vi.useFakeTimers();
    try {
      act(() => {
        emit({ kind: "connectionState", state: "active" });
        emit({ kind: "connectionState", state: "linkDown", reason: "network" });
        emit({ kind: "exit", exitCode: 255 });
      });
      fireEvent.click(screen.getByRole("button", { name: "Cancel reconnect" }));
      act(() => { window.dispatchEvent(new Event("online")); });
      await act(() => vi.advanceTimersByTimeAsync(35_000));
      expect(listeners.has("ssh-home-2")).toBe(false);
      expect(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });
});
