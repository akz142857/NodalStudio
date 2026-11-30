import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import type { TerminalPlatform, TerminalStreamEvent } from "../../platform/terminal";
import { TerminalWorkspace } from "./TerminalWorkspace";

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    unicode = { activeVersion: "6" };
    parser = {
      registerOscHandler: () => ({ dispose: () => {} }),
    };
    loadAddon() {}
    open() {}
    focus() {}
    clear() {}
    selectAll() {}
    hasSelection() { return false; }
    getSelection() { return ""; }
    paste() {}
    write(_data: Uint8Array | string, cb?: () => void) { cb?.(); }
    onTitleChange() { return { dispose: () => {} }; }
    onData() { return { dispose: () => {} }; }
    onBinary() { return { dispose: () => {} }; }
    onSelectionChange() { return { dispose: () => {} }; }
    attachCustomKeyEventHandler() {}
    dispose() {}
  }
  return { Terminal: MockTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class { fit() {} },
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
  return { api, listeners, mocks: { spawn, kill, getCwd } };
}

function Harness({ api, visible = true }: { api: TerminalPlatform; visible?: boolean }) {
  const i18n = useI18n("en");
  return (
    <I18nProvider value={i18n}>
      <TerminalWorkspace api={api} visible={visible} activeProjectName="NodalStudio" />
    </I18nProvider>
  );
}

afterEach(() => {
  cleanup();
});

describe("TerminalWorkspace", () => {
  it("auto-spawns first tab and supports full tab context menu (split, pin, copy id, color, rename, close)", async () => {
    const { api, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);

    await waitFor(() => {
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
    });

    const tab = await screen.findByRole("tab");
    expect(tab.textContent).toContain("NodalStudio");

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

  it("closes pane automatically on interactive exit and keeps banner only on immediate startup crash", async () => {
    const { api, listeners, mocks } = createMockTerminalApi();
    render(<Harness api={api} />);

    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    // Clean exit (code 0) closes immediately
    listeners.get("session-2")?.({ kind: "exit", exitCode: 0 });
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));

    // Immediate non-zero exit right after spawn (< 1.5s) keeps the tab open with Restart/Close banner
    listeners.get("session-1")?.({ kind: "exit", exitCode: 1 });
    expect(await screen.findByText(/exited with code 1/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restart" })).toBeTruthy();

    // After running for > 1.5s, even a non-zero exit (e.g. zsh `exit` inheriting `$?=1`) closes automatically
    const nowSpy = vi.spyOn(Date, "now");
    const base = Date.now();
    nowSpy.mockReturnValue(base);
    fireEvent.click(screen.getByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(3));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    nowSpy.mockReturnValue(base + 3000);
    listeners.get("session-3")?.({ kind: "exit", exitCode: 1 });
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
    nowSpy.mockRestore();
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
    const sandboxApi: TerminalPlatform = {
      ...api,
      interrupt,
      pickFolder,
      spawn: vi.fn<TerminalPlatform["spawn"]>((input) => {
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
      }),
    };

    render(<Harness api={sandboxApi} />);

    // First spawn fails with FOLDER_PERMISSION_REQUIRED -> shows recovery buttons
    const fallbackBtn = await screen.findByRole("button", { name: "Start in App Container" });
    expect(screen.getByRole("button", { name: "Choose Folder Again…" })).toBeTruthy();

    // Clicking "Start in App Container" respawns with fallbackToContainer: true
    fireEvent.click(fallbackBtn);
    const interruptBtn = await screen.findByRole("button", { name: "Interrupt (SIGINT)" });
    expect(sandboxApi.spawn).toHaveBeenLastCalledWith(
      expect.objectContaining({ fallbackToContainer: true }),
      expect.any(Function),
    );

    // Clicking out-of-band interrupt calls api.interrupt(sessionId)
    fireEvent.click(interruptBtn);
    expect(interrupt).toHaveBeenCalledWith("sandbox-2");
  });
});
