import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CodeTabBar } from "./CodeTabBar";
import {
  assignTabToGroup,
  autoGroupTabsByFolder,
  autoGroupTabsByRole,
  buildTabBarLayout,
  closeTabsInState,
  createInitialTabState,
  createTabGroup,
  disambiguateTabLabels,
  moveTabInState,
  openTabInState,
  promotePreviewTab,
  toggleGroupCollapsed,
  togglePinTab,
  ungroupAllTabs,
  updateTabGroup,
  visualTabOrder,
} from "./code-review-tabs";

describe("code-review-tabs model", () => {
  it("treats prototype names as real file names through grouping, pinning and drag", () => {
    const paths = ["__proto__", "constructor", "toString"];
    const { nextState, group } = createTabGroup(createInitialTabState(paths), "special", "green", paths);
    expect(buildTabBarLayout(nextState).segments).toEqual([{ kind: "group", group, paths }]);
    const moved = moveTabInState(nextState, "__proto__", { kind: "rail-end" });
    expect(moved.tabGroupByPath["__proto__"]).toBeUndefined();
    expect(visualTabOrder(togglePinTab(moved, "__proto__"))).toEqual(paths);
  });

  it("matches the direct suffix definition on every subset of colliding paths", () => {
    const paths = ["x", "a/x", "b/x", "p/a/x", "q/a/x", "q\\a\\x", "q/a/y"];
    for (let mask = 1; mask < 1 << paths.length; mask++) {
      const entries = paths.filter((_, i) => mask & (1 << i)).map((displayPath, i) => ({ displayPath, key: String(i) }));
      const labels = disambiguateTabLabels(entries);
      const parts = entries.map(({ displayPath }) => displayPath.split(/[\\/]/));
      for (const [i, entry] of entries.entries()) {
        const others = parts.filter((other, j) => i !== j && other.at(-1) === parts[i].at(-1));
        let expected;
        for (let depth = 1; others.length && depth < parts[i].length; depth++) {
          const suffix = parts[i].slice(-depth - 1, -1).join("/");
          expected = suffix;
          if (others.every((other) => other.slice(-depth - 1, -1).join("/") !== suffix)) break;
        }
        expect(labels.get(entry.key)?.disambiguator).toBe(expected);
      }
    }
  });

  it("partitions every three-tab state, preserving pin, first-group and member order", () => {
    const tabs = ["a", "b", "c"];
    for (let mask = 0; mask < 64; mask++) {
      let state = createInitialTabState(tabs);
      const kind = (i: number) => (mask >> (2 * i)) & 3;
      for (const [i, path] of tabs.entries()) if (kind(i) === 1) state = togglePinTab(state, path);
      for (const group of [2, 3]) {
        state = createTabGroup(state, String(group), "blue", tabs.filter((_, i) => kind(i) === group)).nextState;
      }
      const order = visualTabOrder(state);
      expect([...order].sort()).toEqual(tabs);
      expect(order.slice(0, state.pinned.length)).toEqual(state.pinned);
      for (const group of [2, 3]) {
        const members = tabs.filter((_, i) => kind(i) === group);
        if (members.length) {
          const start = order.indexOf(members[0]);
          expect(order.slice(start, start + members.length)).toEqual(members);
        }
      }
    }
  });

  it("disambiguates colliding basenames with minimal parent folder suffixes", () => {
    const labels = disambiguateTabLabels([
      { key: "crates/ai-context/src/discovery.rs", displayPath: "crates/ai-context/src/discovery.rs" },
      { key: "apps/desktop/src-tauri/src/discovery.rs", displayPath: "apps/desktop/src-tauri/src/discovery.rs" },
      { key: "apps/frontend/src/App.tsx", displayPath: "apps/frontend/src/App.tsx" },
    ]);
    expect(labels.get("apps/frontend/src/App.tsx")).toEqual({ basename: "App.tsx" });
    expect(labels.get("crates/ai-context/src/discovery.rs")).toEqual({
      basename: "discovery.rs",
      disambiguator: "ai-context/src",
    });
    expect(labels.get("apps/desktop/src-tauri/src/discovery.rs")).toEqual({
      basename: "discovery.rs",
      disambiguator: "src-tauri/src",
    });
  });

  it("reuses a single preview tab on single click until promoted or preview mode is disabled", () => {
    let state = createInitialTabState(["a.ts"], true);
    state = openTabInState(state, "b.ts", { preview: true });
    expect(state.tabs).toEqual(["a.ts", "b.ts"]);
    expect(state.previewTab).toBe("b.ts");

    // Opening another preview replaces b.ts in-place instead of piling up tabs.
    state = openTabInState(state, "c.ts", { preview: true });
    expect(state.tabs).toEqual(["a.ts", "c.ts"]);
    expect(state.previewTab).toBe("c.ts");

    // Promoting c.ts keeps it permanent so the next preview opens alongside it.
    state = promotePreviewTab(state, "c.ts");
    expect(state.previewTab).toBeUndefined();
    state = openTabInState(state, "d.ts", { preview: true });
    expect(state.tabs).toEqual(["a.ts", "c.ts", "d.ts"]);
    expect(state.previewTab).toBe("d.ts");

    // With previewMode disabled, single clicks never replace tabs.
    let noPreview = createInitialTabState(["a.ts"], false);
    noPreview = openTabInState(noPreview, "b.ts", { preview: true });
    noPreview = openTabInState(noPreview, "c.ts", { preview: true });
    expect(noPreview.tabs).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(noPreview.previewTab).toBeUndefined();
  });

  it("pins tabs to the left rail and protects them from bulk close actions", () => {
    let state = createInitialTabState(["a.ts", "b.ts", "c.ts"], true);
    state = togglePinTab(state, "b.ts");
    expect(visualTabOrder(state)).toEqual(["b.ts", "a.ts", "c.ts"]);

    // Bulk close (includePinned: false) preserves pinned tabs.
    const bulk = closeTabsInState(state, ["b.ts", "c.ts"], { includePinned: false });
    expect(bulk.closedPaths).toEqual(["c.ts"]);
    expect(bulk.nextState.tabs).toEqual(["a.ts", "b.ts"]);
    expect(bulk.nextState.pinned).toEqual(["b.ts"]);

    // Direct close (includePinned: true) closes pinned tabs as requested.
    const direct = closeTabsInState(bulk.nextState, ["b.ts"], { includePinned: true });
    expect(direct.nextState.tabs).toEqual(["a.ts"]);
    expect(direct.nextState.pinned).toEqual([]);
  });

  it("manages Chrome-style colored tab groups, collapse/expand, and auto-expands on activation", () => {
    let state = createInitialTabState(["a.ts", "b.ts", "c.ts"], true);
    const created = createTabGroup(state, "Query", "purple", ["a.ts"]);
    state = created.nextState;
    const groupId = created.group!.id;
    state = assignTabToGroup(state, "c.ts", groupId);
    state = updateTabGroup(state, groupId, { name: "Query UI", color: "green" });

    // Contiguous group layout places a.ts and c.ts together inside the group.
    const layout = buildTabBarLayout(state);
    expect(layout.segments).toHaveLength(2);
    expect(layout.segments[0]).toMatchObject({ kind: "group", group: { name: "Query UI", color: "green" }, paths: ["a.ts", "c.ts"] });
    expect(layout.segments[1]).toEqual({ kind: "tab", path: "b.ts" });

    // Collapsing and re-opening a member tab auto-expands the group.
    state = toggleGroupCollapsed(state, groupId);
    expect(state.groups[0].collapsed).toBe(true);
    state = openTabInState(state, "c.ts");
    expect(state.groups[0].collapsed).toBe(false);

    // Closing all members prunes the empty group automatically.
    state = closeTabsInState(state, ["a.ts", "c.ts"]).nextState;
    expect(state.groups).toHaveLength(0);
  });

  it("auto-groups unpinned tabs by folder and by code review role", () => {
    const base = createInitialTabState([
      "apps/frontend/src/components/query/QueryPage.tsx",
      "apps/frontend/src/components/query/QueryDraftPanel.tsx",
      "apps/frontend/src/components/query/QueryDraftPanel.test.tsx",
      "apps/frontend/src/components/query/query-draft.css",
      "docs/plans/QUERY_AGENT_DESIGN.md",
      "crates/ai-context/src/discovery.rs",
      "crates/ai-context/src/sql_draft.rs",
    ], true);

    const byFolder = autoGroupTabsByFolder(base, "Root");
    expect(byFolder.groups.map((g) => g.name)).toEqual(["query", "ai-context"]);

    const byRole = autoGroupTabsByRole(base, {
      source: "Source",
      tests: "Tests",
      styles: "Styles & i18n",
      docs: "Docs & config",
    });
    expect(byRole.groups.map((g) => [g.name, g.color])).toEqual([
      ["Source", "blue"],
      ["Tests", "green"],
      ["Styles & i18n", "purple"],
      ["Docs & config", "amber"],
    ]);
    expect(ungroupAllTabs(byRole).groups).toHaveLength(0);
  });

  it("reorders tabs horizontally and drags tabs into and out of groups", () => {
    let state = createInitialTabState(["a.ts", "b.ts", "c.ts", "d.ts"], true);

    // Reorder ungrouped tabs left/right.
    state = moveTabInState(state, "c.ts", { kind: "tab", targetPath: "a.ts", position: "before" });
    expect(visualTabOrder(state)).toEqual(["c.ts", "a.ts", "b.ts", "d.ts"]);

    // Create a group containing a.ts and b.ts, collapse it, then drag d.ts onto the group pill.
    const created = createTabGroup(state, "Core", "blue", ["a.ts", "b.ts"]);
    state = toggleGroupCollapsed(created.nextState, created.group!.id);
    const groupId = created.group!.id;

    state = moveTabInState(state, "d.ts", { kind: "group-pill", groupId });
    expect(state.groups[0].collapsed).toBe(false);
    expect(state.tabGroupByPath["d.ts"]).toBe(groupId);
    const afterPillDrop = buildTabBarLayout(state).segments;
    expect(afterPillDrop).toHaveLength(2);
    expect(afterPillDrop[0]).toEqual({ kind: "tab", path: "c.ts" });
    expect(afterPillDrop[1]).toMatchObject({ kind: "group", group: { id: groupId }, paths: ["d.ts", "a.ts", "b.ts"] });

    // Reorder inside the group without shifting the group's position in the bar.
    state = moveTabInState(state, "d.ts", { kind: "tab", targetPath: "b.ts", position: "after", groupId });
    const afterInnerReorder = buildTabBarLayout(state).segments;
    expect(afterInnerReorder).toHaveLength(2);
    expect(afterInnerReorder[0]).toEqual({ kind: "tab", path: "c.ts" });
    expect(afterInnerReorder[1]).toMatchObject({ kind: "group", group: { id: groupId }, paths: ["a.ts", "b.ts", "d.ts"] });

    // Drag a tab out of the group onto an ungrouped tab.
    state = moveTabInState(state, "b.ts", { kind: "tab", targetPath: "c.ts", position: "before" });
    expect(state.tabGroupByPath["b.ts"]).toBeUndefined();
    expect(visualTabOrder(state)).toEqual(["b.ts", "c.ts", "a.ts", "d.ts"]);

    // Drag remaining tabs out of the group to rail-end and group-edge; empty group is pruned.
    state = moveTabInState(state, "a.ts", { kind: "rail-end" });
    expect(state.tabGroupByPath["a.ts"]).toBeUndefined();
    expect(visualTabOrder(state)).toEqual(["b.ts", "c.ts", "d.ts", "a.ts"]);

    state = moveTabInState(state, "d.ts", { kind: "group-edge", groupId, position: "before" });
    expect(state.groups).toHaveLength(0);
    expect(visualTabOrder(state)).toEqual(["b.ts", "c.ts", "d.ts", "a.ts"]);

    // Drag into pinned rail pins the tab; dragging pinned tab out unpins it.
    state = togglePinTab(state, "b.ts");
    state = moveTabInState(state, "a.ts", { kind: "pinned", targetPath: "b.ts", position: "before" });
    expect(state.pinned).toEqual(["a.ts", "b.ts"]);
    state = moveTabInState(state, "a.ts", { kind: "rail-end" });
    expect(state.pinned).toEqual(["b.ts"]);
    expect(visualTabOrder(state)).toEqual(["b.ts", "c.ts", "d.ts", "a.ts"]);
  });
});

describe("CodeTabBar interactions", () => {
  it("renders disambiguated filenames, collapses groups, filters overview popover, and converts vertical wheel to horizontal scroll", () => {
    let tabState = createInitialTabState([
      "crates/ai-context/src/discovery.rs",
      "apps/desktop/src-tauri/src/discovery.rs",
      "apps/frontend/src/App.tsx",
    ], true);
    tabState = togglePinTab(tabState, "apps/frontend/src/App.tsx");
    tabState = createTabGroup(tabState, "Rust", "amber", [
      "crates/ai-context/src/discovery.rs",
      "apps/desktop/src-tauri/src/discovery.rs",
    ]).nextState;

    const onSelectTab = vi.fn();
    const onToggleGroupCollapsed = vi.fn();
    const onCloseTabs = vi.fn();
    const onAutoGroupByFolder = vi.fn();
    const onAutoGroupByRole = vi.fn();
    const onCloseReviewedAndStaged = vi.fn();
    const onSubmitGroupEditor = vi.fn();

    const { container } = render(
      <CodeTabBar
        tabState={tabState}
        active="crates/ai-context/src/discovery.rs"
        displayPathFor={(key) => key}
        statusFor={(key) => key.endsWith("App.tsx") ? { staged: true } : { hasErrors: true }}
        onSelectTab={onSelectTab}
        onPromoteTab={vi.fn()}
        onCloseTabs={onCloseTabs}
        onTogglePin={vi.fn()}
        onMoveTab={vi.fn()}
        onTogglePreviewMode={vi.fn()}
        onToggleGroupCollapsed={onToggleGroupCollapsed}
        onGroupContextMenu={vi.fn()}
        onTabContextMenu={vi.fn()}
        onNavigateTabBar={vi.fn()}
        onAutoGroupByFolder={onAutoGroupByFolder}
        onAutoGroupByRole={onAutoGroupByRole}
        onUngroupAll={vi.fn()}
        onCloseReviewedAndStaged={onCloseReviewedAndStaged}
        hasReviewedOrStagedTabs
        groupEditor={{ mode: "create", targetPath: "apps/frontend/src/App.tsx" }}
        onCloseGroupEditor={vi.fn()}
        onSubmitGroupEditor={onSubmitGroupEditor}
      />,
    );

    const nav = within(screen.getByRole("navigation", { name: "Open files" }));
    expect(nav.getByRole("button", { name: "App.tsx" })).toBeVisible();
    expect(nav.getAllByRole("button", { name: "discovery.rs" })).toHaveLength(2);
    expect(container.textContent).toContain("ai-context/src");
    expect(container.textContent).toContain("src-tauri/src");

    // Clicking colored group pill toggles collapse.
    fireEvent.click(nav.getByRole("button", { name: "Collapse group Rust" }));
    expect(onToggleGroupCollapsed).toHaveBeenCalledWith(tabState.groups[0].id);

    // Vertical mouse wheel scrolls horizontally when overflowing.
    const scroller = container.querySelector<HTMLDivElement>(".code-review-tabs-scroll")!;
    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 1200 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 400 });
    scroller.scrollLeft = 0;
    fireEvent.wheel(scroller, { deltaY: 120, deltaX: 0 });
    expect(scroller.scrollLeft).toBe(120);

    // Open files overview popover filters and invokes batch actions.
    fireEvent.click(screen.getByRole("button", { name: "Open files (3)" }));
    const overview = within(screen.getByRole("dialog", { name: "Open files" }));
    fireEvent.change(overview.getByRole("searchbox", { name: "Filter open files…" }), { target: { value: "src-tauri" } });
    expect(overview.queryByText("App.tsx")).toBeNull();
    expect(overview.getByText("discovery.rs")).toBeVisible();
    fireEvent.click(overview.getByRole("button", { name: "Group by role" }));
    expect(onAutoGroupByRole).toHaveBeenCalledTimes(1);

    // Group editor popover submits name + color.
    const editor = within(screen.getByRole("dialog", { name: "New tab group" }));
    fireEvent.change(editor.getByRole("textbox"), { target: { value: "Core UI" } });
    fireEvent.click(editor.getByRole("radio", { name: "Purple" }));
    fireEvent.click(editor.getByRole("button", { name: "Create group" }));
    expect(onSubmitGroupEditor).toHaveBeenCalledWith("Core UI", "purple");
  });

  it("promotes a preview tab on double-click and closes a tab on middle-click", () => {
    const tabState = openTabInState(createInitialTabState(["a.ts"], true), "b.ts", { preview: true });
    const onPromoteTab = vi.fn();
    const onCloseTabs = vi.fn();
    render(
      <CodeTabBar
        tabState={tabState}
        active="b.ts"
        displayPathFor={(key) => key}
        statusFor={() => undefined}
        onSelectTab={vi.fn()}
        onPromoteTab={onPromoteTab}
        onCloseTabs={onCloseTabs}
        onTogglePin={vi.fn()}
        onMoveTab={vi.fn()}
        onTogglePreviewMode={vi.fn()}
        onToggleGroupCollapsed={vi.fn()}
        onGroupContextMenu={vi.fn()}
        onTabContextMenu={vi.fn()}
        onNavigateTabBar={vi.fn()}
        onAutoGroupByFolder={vi.fn()}
        onAutoGroupByRole={vi.fn()}
        onUngroupAll={vi.fn()}
        onCloseReviewedAndStaged={vi.fn()}
        hasReviewedOrStagedTabs={false}
        onCloseGroupEditor={vi.fn()}
        onSubmitGroupEditor={vi.fn()}
      />,
    );
    const nav = within(screen.getByRole("navigation", { name: "Open files" }));
    const previewButton = nav.getByRole("button", { name: "b.ts" });
    fireEvent.doubleClick(previewButton);
    expect(onPromoteTab).toHaveBeenCalledWith("b.ts");

    fireEvent(previewButton.closest(".code-review-tab")!, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(onCloseTabs).toHaveBeenCalledWith(["b.ts"], { includePinned: true });
  });

  it("supports Chrome-style attach/detach pointer drag with ui-scale alignment and preserved left/right drop indicators", () => {
    const created = createTabGroup(createInitialTabState(["a.ts", "b.ts", "c.ts"], true), "Core", "blue", ["a.ts"]);
    const groupId = created.group!.id;
    const onMoveTab = vi.fn();
    document.documentElement.style.setProperty("--ui-scale", "1.1");

    try {
      const { container } = render(
        <CodeTabBar
          tabState={created.nextState}
          active="b.ts"
          displayPathFor={(key) => key}
          statusFor={() => undefined}
          onSelectTab={vi.fn()}
          onPromoteTab={vi.fn()}
          onCloseTabs={vi.fn()}
          onTogglePin={vi.fn()}
          onMoveTab={onMoveTab}
          onTogglePreviewMode={vi.fn()}
          onToggleGroupCollapsed={vi.fn()}
          onGroupContextMenu={vi.fn()}
          onTabContextMenu={vi.fn()}
          onNavigateTabBar={vi.fn()}
          onAutoGroupByFolder={vi.fn()}
          onAutoGroupByRole={vi.fn()}
          onUngroupAll={vi.fn()}
          onCloseReviewedAndStaged={vi.fn()}
          hasReviewedOrStagedTabs={false}
          onCloseGroupEditor={vi.fn()}
          onSubmitGroupEditor={vi.fn()}
        />,
      );

      const rect = (left: number, right: number, top = 44, height = 28.6): DOMRect =>
        ({ left, right, top, bottom: top + height, width: right - left, height, x: left, y: top, toJSON: () => ({}) });

      const nav = container.querySelector<HTMLElement>(".code-review-tabs")!;
      const scroller = container.querySelector<HTMLElement>(".code-review-tabs-scroll")!;
      const groupEl = container.querySelector<HTMLElement>(`[data-group-id="${groupId}"]`)!;
      const pillEl = container.querySelector<HTMLElement>(`[data-group-pill-id="${groupId}"]`)!;
      const tabA = container.querySelector<HTMLElement>('[data-tab-key="a.ts"]')!;
      const tabB = container.querySelector<HTMLElement>('[data-tab-key="b.ts"]')!;
      const tabC = container.querySelector<HTMLElement>('[data-tab-key="c.ts"]')!;

      vi.spyOn(nav, "getBoundingClientRect").mockReturnValue(rect(220, 770, 44, 37.4));
      vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(220, 770, 44, 37.4));
      vi.spyOn(groupEl, "getBoundingClientRect").mockReturnValue(rect(220, 385, 44, 30.8));
      vi.spyOn(pillEl, "getBoundingClientRect").mockReturnValue(rect(224, 286, 46, 24.2));
      vi.spyOn(tabA, "getBoundingClientRect").mockReturnValue(rect(290, 380, 46, 26.4));
      vi.spyOn(tabB, "getBoundingClientRect").mockReturnValue(rect(396, 506, 44, 28.6));
      vi.spyOn(tabC, "getBoundingClientRect").mockReturnValue(rect(510, 620, 44, 28.6));

      // Drag b.ts to right half of c.ts -> preserves left/right drop indicator & compensates 1.1x UI scale.
      fireEvent.pointerDown(tabB, { button: 0, clientX: 440, clientY: 58 });
      fireEvent.pointerMove(window, { clientX: 594, clientY: 60 });
      expect(tabC.dataset.dropPosition).toBe("after");
      const ghost = document.body.querySelector<HTMLElement>(".code-review-tab-drag-ghost");
      expect(ghost).not.toBeNull();
      expect(ghost?.parentElement).toBe(document.body);
      expect(ghost?.dataset.detached).toBeUndefined();
      // 44 / 1.1 = 40px, (594 - 44) / 1.1 = 500px, 110 / 1.1 = 100px
      expect(Number.parseFloat(ghost!.style.top)).toBeCloseTo(40, 2);
      expect(Number.parseFloat(ghost!.style.left)).toBeCloseTo(500, 2);
      expect(Number.parseFloat(ghost!.style.width)).toBeCloseTo(100, 2);

      // Pull down past Chrome detach threshold (> 32 * 1.1 = 35.2px) -> detaches and tracks cursor in 2D.
      fireEvent.pointerMove(window, { clientX: 594, clientY: 120 });
      expect(ghost?.dataset.detached).toBe("true");
      expect(Number.parseFloat(ghost!.style.top)).toBeCloseTo((120 - 14) / 1.1, 2);

      // Bring back to tab rail and release -> commits reorder after c.ts.
      fireEvent.pointerMove(window, { clientX: 594, clientY: 58 });
      expect(ghost?.dataset.detached).toBeUndefined();
      fireEvent.pointerUp(window, { clientX: 594, clientY: 58 });
      expect(onMoveTab).toHaveBeenLastCalledWith("b.ts", { kind: "tab", targetPath: "c.ts", position: "after", groupId: undefined });

      // Drag b.ts onto group pill -> highlights group capsule and drops into group.
      fireEvent.pointerDown(tabB, { button: 0, clientX: 440, clientY: 58 });
      fireEvent.pointerMove(window, { clientX: 260, clientY: 58 });
      expect(groupEl.dataset.dropGroup).toBe("true");
      fireEvent.pointerUp(window, { clientX: 260, clientY: 58 });
      expect(onMoveTab).toHaveBeenLastCalledWith("b.ts", { kind: "group-pill", groupId });

      // Drag grouped a.ts onto empty rail right of c.ts -> moves out of group to rail-end.
      fireEvent.pointerDown(tabA, { button: 0, clientX: 330, clientY: 58 });
      fireEvent.pointerMove(window, { clientX: 680, clientY: 58 });
      fireEvent.pointerUp(window, { clientX: 680, clientY: 58 });
      expect(onMoveTab).toHaveBeenLastCalledWith("a.ts", { kind: "rail-end" });

      // Escape cancels drag without invoking onMoveTab.
      onMoveTab.mockClear();
      fireEvent.pointerDown(tabB, { button: 0, clientX: 440, clientY: 58 });
      fireEvent.pointerMove(window, { clientX: 594, clientY: 58 });
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.pointerUp(window, { clientX: 594, clientY: 58 });
      expect(onMoveTab).not.toHaveBeenCalled();
    } finally {
      document.documentElement.style.removeProperty("--ui-scale");
    }
  });
});
