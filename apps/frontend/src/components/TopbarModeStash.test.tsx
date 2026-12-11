import { fireEvent, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NAVIGATION_STASH_KEY,
  normalizeNavigationStash,
  readNavigationStash,
  restoreAllNavigationModes,
  restoreNavigationMode,
  stashNavigationMode,
  undoNavigationStash,
} from "../platform/navigation-stash";
import {
  NAVIGATION_STASH_CHANGED,
  rehydrateWorkspaceRecordsFromSqlite,
  type WorkspaceRecord,
} from "../platform/workspace-records";
import { TopbarModeContextMenu, TopbarModeStash, type TopbarStashItem } from "./TopbarModeStash";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../platform/desktop-invoke", () => ({ invoke }));

const allModes = ["code", "agents", "terminal", "explore", "database"] as const;

const stashedItems: TopbarStashItem[] = [
  { value: "explore", label: "Model", icon: "canvas" },
  { value: "database", label: "Database", icon: "database" },
];

describe("navigation-stash persistence", () => {
  beforeEach(() => {
    localStorage.clear();
    invoke.mockReset();
  });

  afterEach(() => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  });

  it("stashes, restores, and undoes modes while always keeping at least one pinned mode", () => {
    const first = stashNavigationMode("database", allModes);
    expect(first.changed).toBe(true);
    expect(normalizeNavigationStash(readNavigationStash(), allModes)).toEqual(["database"]);

    const second = stashNavigationMode("explore", allModes);
    expect(second.changed).toBe(true);
    expect(normalizeNavigationStash(readNavigationStash(), allModes)).toEqual(["database", "explore"]);

    // Undo second stash
    expect(undoNavigationStash(second.previous, second.applied)).toBe(true);
    expect(normalizeNavigationStash(readNavigationStash(), allModes)).toEqual(["database"]);

    // Stash until only one remains; the last mode cannot be stashed
    expect(stashNavigationMode("explore", allModes).changed).toBe(true);
    expect(stashNavigationMode("terminal", allModes).changed).toBe(true);
    expect(stashNavigationMode("agents", allModes).changed).toBe(true);
    expect(stashNavigationMode("code", allModes).changed).toBe(false);
    expect(normalizeNavigationStash(readNavigationStash(), allModes)).toHaveLength(4);

    // Restore single mode and restore all
    expect(restoreNavigationMode("explore", allModes).changed).toBe(true);
    expect(normalizeNavigationStash(readNavigationStash(), allModes)).not.toContain("explore");
    expect(restoreAllNavigationModes(allModes).changed).toBe(true);
    expect(normalizeNavigationStash(readNavigationStash(), allModes)).toEqual([]);
  });

  it("recovers safely if storage lists every available mode as stashed", () => {
    localStorage.setItem(NAVIGATION_STASH_KEY, JSON.stringify({ items: [...allModes], savedAt: 10 }));
    const normalized = normalizeNavigationStash(readNavigationStash(), allModes);
    expect(normalized).not.toContain("code");
    expect(normalized).toHaveLength(4);
  });

  it("syncs user_preference payload in { value } format and rehydrates from SQLite", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    invoke.mockResolvedValueOnce(null);

    const stashed = stashNavigationMode("database", allModes);
    expect(stashed.changed).toBe(true);
    expect(invoke.mock.calls[0]?.[0]).toBe("upsert_workspace_record");
    expect(invoke.mock.calls[0]?.[1]).toMatchObject({
      input: {
        entityType: "user_preference",
        scopeKey: "global",
        recordKey: NAVIGATION_STASH_KEY,
        payloadJson: JSON.stringify({ value: stashed.applied }),
      },
    });

    const syncedValue = JSON.stringify({ items: ["explore", "database"], savedAt: 999 });
    const record: WorkspaceRecord = {
      id: "pref-stash",
      entityType: "user_preference",
      scopeKey: "global",
      recordKey: NAVIGATION_STASH_KEY,
      workspaceId: "personal",
      ownerId: "local",
      visibility: "personal",
      status: "open",
      version: 1,
      payloadJson: JSON.stringify({ value: syncedValue }),
      externalRefJson: null,
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
      deletedAt: null,
    };
    invoke.mockResolvedValueOnce([record]);
    const onChanged = vi.fn();
    window.addEventListener(NAVIGATION_STASH_CHANGED, onChanged);
    try {
      await rehydrateWorkspaceRecordsFromSqlite();
      expect(readNavigationStash()).toBe(syncedValue);
      expect(onChanged).toHaveBeenCalled();
    } finally {
      window.removeEventListener(NAVIGATION_STASH_CHANGED, onChanged);
    }
  });
});

describe("TopbarModeStash", () => {
  it("stays hidden when empty and not dragging, and reveals a drop-zone pill during drag", () => {
    const ref = createRef<HTMLButtonElement>();
    const { rerender } = render(
      <TopbarModeStash
        items={[]}
        activeValue="code"
        dragState={{ dragging: false, overTarget: false }}
        dropTargetRef={ref}
        onSelect={vi.fn()}
        onRestore={vi.fn()}
        onRestoreAll={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();

    rerender(
      <TopbarModeStash
        items={[]}
        activeValue="code"
        dragState={{ dragging: true, sourceId: "database", overTarget: true }}
        dropTargetRef={ref}
        onSelect={vi.fn()}
        onRestore={vi.fn()}
        onRestoreAll={vi.fn()}
      />,
    );
    const dropPill = screen.getByRole("button", { name: "Drop here to move to App Drawer" });
    expect(dropPill).toHaveAttribute("data-drop-zone", "true");
    expect(dropPill).toHaveAttribute("data-drop-active", "true");
  });

  it("opens popover to temporarily switch or pin stashed modes back to the main bar", () => {
    const onSelect = vi.fn();
    const onRestore = vi.fn();
    const onRestoreAll = vi.fn();
    const ref = createRef<HTMLButtonElement>();

    render(
      <TopbarModeStash
        items={stashedItems}
        activeValue="code"
        dragState={{ dragging: false, overTarget: false }}
        dropTargetRef={ref}
        onSelect={onSelect}
        onRestore={onRestore}
        onRestoreAll={onRestoreAll}
      />,
    );

    const trigger = screen.getByRole("button", { name: "App Drawer (2 stashed)" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Stashed workspaces" });
    expect(within(dialog).getByRole("button", { name: "Model" })).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Database" })).toBeVisible();

    // Pin Model back to main bar
    fireEvent.click(within(dialog).getByRole("button", { name: "Move Model back to main bar" }));
    expect(onRestore).toHaveBeenCalledWith("explore", "Model");

    // Temporarily open Database
    fireEvent.click(within(dialog).getByRole("button", { name: "Database" }));
    expect(onSelect).toHaveBeenCalledWith("database");
    expect(screen.queryByRole("dialog", { name: "Stashed workspaces" })).not.toBeInTheDocument();

    // Reopen and restore all
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Restore all to main bar" }));
    expect(onRestoreAll).toHaveBeenCalledTimes(1);
  });

  it("resets open state when stash empties externally so it does not spontaneously reopen later", () => {
    const ref = createRef<HTMLButtonElement>();
    const { rerender } = render(
      <TopbarModeStash
        items={stashedItems}
        activeValue="code"
        dragState={{ dragging: false, overTarget: false }}
        dropTargetRef={ref}
        onSelect={vi.fn()}
        onRestore={vi.fn()}
        onRestoreAll={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "App Drawer (2 stashed)" }));
    expect(screen.getByRole("dialog", { name: "Stashed workspaces" })).toBeVisible();

    // External undo empties stash
    rerender(
      <TopbarModeStash
        items={[]}
        activeValue="code"
        dragState={{ dragging: false, overTarget: false }}
        dropTargetRef={ref}
        onSelect={vi.fn()}
        onRestore={vi.fn()}
        onRestoreAll={vi.fn()}
      />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Later stashing again must keep popover closed
    rerender(
      <TopbarModeStash
        items={[stashedItems[0]]}
        activeValue="code"
        dragState={{ dragging: false, overTarget: false }}
        dropTargetRef={ref}
        onSelect={vi.fn()}
        onRestore={vi.fn()}
        onRestoreAll={vi.fn()}
      />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("expands into an active pill when a stashed workspace is temporarily active and closes on Escape", () => {
    const ref = createRef<HTMLButtonElement>();
    render(
      <TopbarModeStash
        items={stashedItems}
        activeValue="database"
        dragState={{ dragging: false, overTarget: false }}
        dropTargetRef={ref}
        onSelect={vi.fn()}
        onRestore={vi.fn()}
        onRestoreAll={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Database (App Drawer, 2 stashed)" });
    expect(trigger).toHaveAttribute("data-active", "true");
    expect(trigger).toHaveTextContent("Database");

    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Stashed workspaces" })).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Stashed workspaces" })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("supports one-press press-drag-release selection while preserving normal click toggle", () => {
    const onSelect = vi.fn();
    const onRestore = vi.fn();
    const onRestoreAll = vi.fn();
    const ref = createRef<HTMLButtonElement>();

    render(
      <TopbarModeStash
        items={stashedItems}
        activeValue="code"
        dragState={{ dragging: false, overTarget: false }}
        dropTargetRef={ref}
        onSelect={onSelect}
        onRestore={onRestore}
        onRestoreAll={onRestoreAll}
      />,
    );

    const trigger = screen.getByRole("button", { name: "App Drawer (2 stashed)" });

    // 1) Press-down on trigger opens immediately -> drag to Database -> release selects & closes in one press.
    fireEvent.pointerDown(trigger, { button: 0, pointerId: 1, isPrimary: true });
    const dialog = screen.getByRole("dialog", { name: "Stashed workspaces" });
    const dbBtn = within(dialog).getByRole("button", { name: "Database" });
    fireEvent.pointerMove(dbBtn, { pointerId: 1 });
    expect(dbBtn).toHaveAttribute("data-drag-hover", "true");
    fireEvent.pointerUp(dbBtn, { pointerId: 1 });
    expect(onSelect).toHaveBeenCalledWith("database");
    expect(screen.queryByRole("dialog", { name: "Stashed workspaces" })).not.toBeInTheDocument();

    // 2) Normal full click (pointerDown -> pointerUp -> click on trigger) opens and stays open; next click closes.
    fireEvent.pointerDown(trigger, { button: 0, pointerId: 2, isPrimary: true });
    fireEvent.pointerUp(trigger, { pointerId: 2 });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Stashed workspaces" })).toBeVisible();

    fireEvent.pointerDown(trigger, { button: 0, pointerId: 3, isPrimary: true });
    fireEvent.pointerUp(trigger, { pointerId: 3 });
    fireEvent.click(trigger);
    expect(screen.queryByRole("dialog", { name: "Stashed workspaces" })).not.toBeInTheDocument();

    // 3) Press-down -> drag outside menu -> release cancels and closes without selecting.
    fireEvent.pointerDown(trigger, { button: 0, pointerId: 4, isPrimary: true });
    expect(screen.getByRole("dialog", { name: "Stashed workspaces" })).toBeVisible();
    fireEvent.pointerMove(document.body, { pointerId: 4 });
    fireEvent.pointerUp(document.body, { pointerId: 4 });
    expect(screen.queryByRole("dialog", { name: "Stashed workspaces" })).not.toBeInTheDocument();
    expect(onSelect).toHaveBeenCalledTimes(1);

    // 4) Press-down -> drag onto Pin / Restore all -> release runs action and closes.
    fireEvent.pointerDown(trigger, { button: 0, pointerId: 5, isPrimary: true });
    const pinBtn = within(screen.getByRole("dialog", { name: "Stashed workspaces" }))
      .getByRole("button", { name: "Move Model back to main bar" });
    fireEvent.pointerMove(pinBtn, { pointerId: 5 });
    expect(pinBtn).toHaveAttribute("data-drag-hover", "true");
    fireEvent.pointerUp(pinBtn, { pointerId: 5 });
    expect(onRestore).toHaveBeenCalledWith("explore", "Model");
    expect(screen.queryByRole("dialog", { name: "Stashed workspaces" })).not.toBeInTheDocument();

    // 5) Escape during press-drag cancels without selecting on pointerUp.
    fireEvent.pointerDown(trigger, { button: 0, pointerId: 6, isPrimary: true });
    const modelBtn = within(screen.getByRole("dialog", { name: "Stashed workspaces" }))
      .getByRole("button", { name: "Model" });
    fireEvent.pointerMove(modelBtn, { pointerId: 6 });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Stashed workspaces" })).not.toBeInTheDocument();
    fireEvent.pointerUp(modelBtn, { pointerId: 6 });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onRestoreAll).not.toHaveBeenCalled();
  });

  it("supports keyboard navigation in right-click context menu and disables stashing the last mode", () => {
    const onStash = vi.fn();
    const onRestoreAll = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(
      <TopbarModeContextMenu
        menu={{ value: "database", label: "Database", x: 120, y: 40 }}
        canStash={true}
        stashedCount={1}
        onStash={onStash}
        onRestoreAll={onRestoreAll}
        onClose={onClose}
      />,
    );

    const menu = screen.getByRole("menu", { name: "Database workspace options" });
    const moveItem = within(menu).getByRole("menuitem", { name: "Move to App Drawer" });
    const restoreItem = within(menu).getByRole("menuitem", { name: "Restore all to main bar" });
    expect(moveItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(restoreItem).toHaveFocus();

    fireEvent.click(moveItem);
    expect(onStash).toHaveBeenCalledWith("database", "Database");
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <TopbarModeContextMenu
        menu={{ value: "code", label: "Code", x: 120, y: 40 }}
        canStash={false}
        stashedCount={4}
        onStash={onStash}
        onRestoreAll={onRestoreAll}
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("menuitem", { name: "Move to App Drawer" })).toBeDisabled();
  });
});
