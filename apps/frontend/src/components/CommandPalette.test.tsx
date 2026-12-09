import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalAdaptationEnabled, invalidateAdaptation } from "../platform/local-adaptation";
import { CommandPalette } from "./CommandPalette";
import { formatCommandShortcut } from "./command-shortcuts";
import { useState } from "react";

const tauriMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ isTauri: tauriMocks.isTauri }));
vi.mock("../platform/desktop-invoke", () => ({ invoke: tauriMocks.invoke }));

afterEach(() => {
  cleanup();
  tauriMocks.isTauri.mockReturnValue(false);
  tauriMocks.invoke.mockReset();
  invalidateAdaptation();
});

const settingsCommand = { group: "settings", icon: "settings" } as const;

describe("CommandPalette", () => {
  it("filters and executes a unique command with Enter", () => {
    const run = vi.fn();
    const onClose = vi.fn();
    render(<CommandPalette commands={[
      { ...settingsCommand, id: "ai", label: "Open AI Settings", keywords: "provider model" },
      { ...settingsCommand, id: "git", label: "Open Git Settings", keywords: "repository" },
    ]} onRun={run} onClose={onClose} />);
    const search = screen.getByRole("combobox", { name: "Find a command" });
    fireEvent.change(search, { target: { value: "MODEL   AI" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(run).toHaveBeenCalledExactlyOnceWith("ai");
    expect(onClose).toHaveBeenCalledOnce();
  });
  it("navigates suggestions with the keyboard and restores focus on Escape", () => {
    function Workspace() {
      const [open, setOpen] = useState(false);
      return <><button type="button" onClick={() => setOpen(true)}>Show commands</button>
        {open && <CommandPalette commands={[
          { ...settingsCommand, id: "first", label: "First command", keywords: "" },
          { id: "second", group: "structure", icon: "database", label: "Second command", keywords: "" },
        ]} onRun={vi.fn()} onClose={() => setOpen(false)} />}</>;
    }
    render(<Workspace />);
    const trigger = screen.getByRole("button", { name: "Show commands" });
    trigger.focus();
    fireEvent.click(trigger);
    const input = screen.getByRole("combobox");
    expect(input).toHaveFocus();
    expect(screen.getByRole("group", { name: "Structure" })).toBeVisible();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input).toHaveAttribute("aria-activedescendant", screen.getByRole("option", { name: "First command", selected: true }).id);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("reveals a keyboard selection inside the results without scrolling for pointer highlights", () => {
    render(<CommandPalette commands={[
      { ...settingsCommand, id: "first", label: "First command", keywords: "" },
      { ...settingsCommand, id: "second", label: "Second command", keywords: "" },
    ]} onRun={vi.fn()} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox");
    const list = screen.getByRole("listbox");
    const second = screen.getByRole("option", { name: "Second command" });
    Object.defineProperty(list, "clientHeight", { value: 40 });
    const rect = vi.spyOn(second, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 40, 100, 20));
    try {
      fireEvent.pointerMove(second);
      expect(input).toHaveAttribute("aria-activedescendant", second.id);
      expect(list.scrollTop).toBe(0);
      fireEvent.keyDown(input, { key: "Home" });
      fireEvent.keyDown(input, { key: "End" });
      expect(input).toHaveAttribute("aria-activedescendant", second.id);
      expect(list.scrollTop).toBe(20);
      fireEvent.pointerDown(list);
      act(() => screen.getByRole("dialog").focus());
      fireEvent.pointerUp(window);
      expect(input).toHaveFocus();
    } finally { rect.mockRestore(); }
  });

  it("formats shortcuts for the active operating system", () => {
    expect(formatCommandShortcut("Mod+Shift+R", true)).toBe("⇧⌘R");
    expect(formatCommandShortcut("Mod+,", true)).toBe("⌘,");
    expect(formatCommandShortcut("Mod+Alt+Enter", false)).toBe("Ctrl+Alt+Enter");
  });

  it("ranks visible label exact and prefix matches above hidden keyword matches even with higher frecency", async () => {
    tauriMocks.isTauri.mockReturnValue(true);
    tauriMocks.invoke.mockResolvedValue([
      { key: "hidden-hit", score: 100, lastUsedMs: 1000 },
      { key: "contains-hit", score: 80, lastUsedMs: 900 },
      { key: "prefix-hit", score: 10, lastUsedMs: 500 },
    ]);
    render(
      <LocalAdaptationEnabled.Provider value={true}>
        <CommandPalette commands={[
          { ...settingsCommand, id: "hidden-hit", label: "Workspace Preferences", keywords: "settings" },
          { ...settingsCommand, id: "contains-hit", label: "Edit All Settings Here", keywords: "" },
          { ...settingsCommand, id: "prefix-hit", label: "Settings Export", keywords: "" },
          { ...settingsCommand, id: "exact-hit", label: "Settings", keywords: "" },
        ]} onRun={vi.fn()} onClose={vi.fn()} />
      </LocalAdaptationEnabled.Provider>,
    );
    await waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalled());
    const search = screen.getByRole("combobox", { name: "Find a command" });
    fireEvent.change(search, { target: { value: "settings" } });
    const labels = screen.getAllByRole("option").map((option) => option.getAttribute("aria-label"));
    expect(labels).toEqual(["Settings", "Settings Export", "Workspace Preferences", "Edit All Settings Here"]);
  });

  it("keeps the active selection pinned by group and id when recent commands load asynchronously", async () => {
    tauriMocks.isTauri.mockReturnValue(true);
    let resolveSignals!: (value: { key: string; score: number; lastUsedMs: number }[]) => void;
    tauriMocks.invoke.mockReturnValue(new Promise((resolve) => { resolveSignals = resolve; }));
    render(
      <LocalAdaptationEnabled.Provider value={true}>
        <CommandPalette commands={[
          { id: "first", group: "view", icon: "search", label: "First view command", keywords: "" },
          { id: "second", group: "view", icon: "search", label: "Second view command", keywords: "" },
          { id: "third", group: "settings", icon: "settings", label: "Third settings command", keywords: "" },
        ]} onRun={vi.fn()} onClose={vi.fn()} />
      </LocalAdaptationEnabled.Provider>,
    );
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const secondBefore = screen.getByRole("option", { name: "Second view command", selected: true });
    expect(input).toHaveAttribute("aria-activedescendant", secondBefore.id);
    await act(async () => {
      resolveSignals([{ key: "third", score: 10, lastUsedMs: 5000 }]);
      await Promise.resolve();
    });
    expect(screen.getByRole("group", { name: "Recently used" })).toBeVisible();
    // Highlight remains on the exact same view:second item instead of jumping into Recent or another row.
    expect(screen.getByRole("option", { name: "Second view command", selected: true }).id).toBe(secondBefore.id);
    expect(input).toHaveAttribute("aria-activedescendant", secondBefore.id);
  });

  it("renders and searches agent conversations with branch detail in the Conversations group", () => {
    const run = vi.fn();
    render(<CommandPalette commands={[
      { ...settingsCommand, id: "settings", label: "Open Settings", keywords: "preferences" },
      { id: "agent-session:conv-1", group: "conversations", icon: "agent", label: "Fix billing migration", detail: "feat/billing · codex", keywords: "Fix billing migration feat/billing codex conversation" },
    ]} onRun={run} onClose={vi.fn()} />);
    expect(screen.getByRole("group", { name: "Conversations" })).toBeVisible();
    expect(screen.getByText("feat/billing · codex")).toBeVisible();
    const search = screen.getByRole("combobox", { name: "Find a command" });
    fireEvent.change(search, { target: { value: "billing" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(run).toHaveBeenCalledExactlyOnceWith("agent-session:conv-1");
  });
});
