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
  openTabInState,
  promotePreviewTab,
  toggleGroupCollapsed,
  togglePinTab,
  ungroupAllTabs,
  updateTabGroup,
  visualTabOrder,
} from "./code-review-tabs";

describe("code-review-tabs model", () => {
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
});
