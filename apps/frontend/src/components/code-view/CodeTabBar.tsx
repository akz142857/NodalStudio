import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type WheelEvent } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { CodeFileIcon } from "./CodeReviewReader";
import { isCodeContextMenuKey } from "./use-code-context-menu";
import {
  TAB_GROUP_COLORS,
  buildTabBarLayout,
  disambiguateTabLabels,
  normalizePath,
  type CodeTabGroup,
  type CodeTabState,
  type TabGroupColor,
  type TabReviewStatusInfo,
} from "./code-review-tabs";

export type GroupEditorTarget =
  | { mode: "create"; targetPath: string }
  | { mode: "edit"; group: CodeTabGroup };

interface CodeTabBarProps {
  tabState: CodeTabState;
  active: string | undefined;
  displayPathFor: (key: string) => string;
  statusFor: (key: string) => TabReviewStatusInfo | undefined;
  onSelectTab: (key: string) => void;
  onPromoteTab: (key: string) => void;
  onCloseTabs: (keys: readonly string[], options?: { includePinned?: boolean }) => void;
  onTogglePin: (key: string) => void;
  onTogglePreviewMode: (enabled: boolean) => void;
  onToggleGroupCollapsed: (groupId: string) => void;
  onGroupContextMenu: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, group: CodeTabGroup) => void;
  onTabContextMenu: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, key: string) => void;
  onNavigateTabBar: (event: KeyboardEvent<HTMLElement>) => void;
  onAutoGroupByFolder: () => void;
  onAutoGroupByRole: () => void;
  onUngroupAll: () => void;
  onCloseReviewedAndStaged: () => void;
  hasReviewedOrStagedTabs: boolean;
  groupEditor?: GroupEditorTarget;
  onCloseGroupEditor: () => void;
  onSubmitGroupEditor: (name: string, color: TabGroupColor) => void;
}

function statusTone(info?: TabReviewStatusInfo): "danger" | "warning" | "positive" | "accent" | undefined {
  if (!info) return undefined;
  if (info.hasErrors || info.reviewStatus === "needsChanges") return "danger";
  if (info.hasWarnings || info.reviewStatus === "recheck") return "warning";
  if (info.reviewStatus === "reviewed" || info.staged) return "positive";
  if (info.hasNote) return "accent";
  return undefined;
}

function folderHint(displayPath: string): string {
  const clean = normalizePath(displayPath);
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
}

export function CodeTabBar({
  tabState,
  active,
  displayPathFor,
  statusFor,
  onSelectTab,
  onPromoteTab,
  onCloseTabs,
  onTogglePin,
  onTogglePreviewMode,
  onToggleGroupCollapsed,
  onGroupContextMenu,
  onTabContextMenu,
  onNavigateTabBar,
  onAutoGroupByFolder,
  onAutoGroupByRole,
  onUngroupAll,
  onCloseReviewedAndStaged,
  hasReviewedOrStagedTabs,
  groupEditor,
  onCloseGroupEditor,
  onSubmitGroupEditor,
}: CodeTabBarProps) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const overviewWrapRef = useRef<HTMLDivElement>(null);
  const groupWrapRef = useRef<HTMLDivElement>(null);
  const overviewId = useId();
  const [overflow, setOverflow] = useState({ left: false, right: false });
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [overviewFilter, setOverviewFilter] = useState("");

  const layout = useMemo(() => buildTabBarLayout(tabState), [tabState]);
  const labels = useMemo(
    () => disambiguateTabLabels(tabState.tabs.map((key) => ({ key, displayPath: displayPathFor(key) }))),
    [tabState.tabs, displayPathFor],
  );
  const pinnedSet = useMemo(() => new Set(tabState.pinned), [tabState.pinned]);

  // Keep left/right overflow state synced with container size & scroll position.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const measure = () => {
      const left = node.scrollLeft > 2;
      const right = node.scrollWidth - node.clientWidth - node.scrollLeft > 2;
      setOverflow((current) => current.left === left && current.right === right ? current : { left, right });
    };
    const raf = window.requestAnimationFrame(measure);
    node.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(node);
    return () => {
      window.cancelAnimationFrame(raf);
      node.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [tabState.tabs, tabState.groups, tabState.pinned]);

  // Smoothly scroll the newly active tab into view when switching via keyboard, sidebar, or "Next unreviewed".
  useEffect(() => {
    if (!active) return;
    const node = scrollRef.current;
    if (!node) return;
    const target = node.querySelector<HTMLElement>(".code-review-tab[data-active='true']");
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
    }
  }, [active]);

  // Dismiss popovers on outside pointer-down or Escape.
  useEffect(() => {
    if (!overviewOpen && !groupEditor) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (overviewOpen && overviewWrapRef.current && target && !overviewWrapRef.current.contains(target)) {
        setOverviewOpen(false);
      }
      if (groupEditor && groupWrapRef.current && target && !groupWrapRef.current.contains(target)) {
        onCloseGroupEditor();
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (groupEditor) {
        event.stopPropagation();
        onCloseGroupEditor();
      } else if (overviewOpen) {
        event.stopPropagation();
        setOverviewOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [overviewOpen, groupEditor, onCloseGroupEditor]);

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    const node = scrollRef.current;
    if (!node || node.scrollWidth <= node.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      node.scrollLeft += event.deltaY;
    }
  };

  const scrollByStep = (direction: -1 | 1) => {
    const node = scrollRef.current;
    if (!node) return;
    const step = Math.max(160, Math.round(node.clientWidth * 0.65));
    if (typeof node.scrollBy === "function") {
      node.scrollBy({ left: direction * step, behavior: "smooth" });
    } else {
      node.scrollLeft += direction * step;
    }
  };

  const renderTabItem = (key: string, pinned: boolean, groupColor?: TabGroupColor) => {
    const path = displayPathFor(key);
    const label = labels.get(key) ?? { basename: path };
    const isActive = key === active;
    const isPreview = !pinned && tabState.previewTab === key;
    const tone = statusTone(statusFor(key));
    const tooltip = isPreview ? `${path} · ${t("codeReview.tabs.previewHint")}` : path;

    return (
      <div
        className="code-review-tab"
        key={key}
        data-active={isActive ? "true" : undefined}
        data-pinned={pinned ? "true" : undefined}
        data-preview={isPreview ? "true" : undefined}
        data-group-color={groupColor}
        onContextMenu={(event) => onTabContextMenu(event, key)}
        onKeyDown={(event) => { if (isCodeContextMenuKey(event)) onTabContextMenu(event, key); }}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault();
            onCloseTabs([key], { includePinned: true });
          }
        }}
      >
        <Button
          variant="ghost"
          size="small"
          title={tooltip}
          aria-current={isActive ? "true" : undefined}
          aria-haspopup="menu"
          aria-keyshortcuts="Shift+F10"
          onClick={() => onSelectTab(key)}
          onDoubleClick={() => { if (isPreview) onPromoteTab(key); }}
        >
          <CodeFileIcon path={path} />
          <span className="code-review-tab-name">{label.basename}</span>
          {label.disambiguator ? (
            <span className="code-review-tab-dir" aria-hidden="true">{label.disambiguator}</span>
          ) : null}
          {tone ? <span className="code-review-tab-status" data-tone={tone} aria-hidden="true" /> : null}
        </Button>
        {pinned ? (
          <button
            type="button"
            className="code-review-tab-pin-badge"
            title={t("codeReview.tabs.unpin")}
            aria-label={t("codeReview.tabs.unpin")}
            onClick={() => onTogglePin(key)}
          >
            <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5.5 3h5l-1 4 2 2H4.5l2-2-1-4ZM8 9v4.5" />
            </svg>
          </button>
        ) : (
          <IconButton
            icon="close"
            className="code-review-tab-close"
            label={t("codeReview.close", { path })}
            onClick={() => onCloseTabs([key], { includePinned: true })}
          />
        )}
      </div>
    );
  };

  const filterNeedle = overviewFilter.trim().toLocaleLowerCase();
  const matchesFilter = (key: string) => {
    if (!filterNeedle) return true;
    return displayPathFor(key).toLocaleLowerCase().includes(filterNeedle);
  };

  const filteredPinned = layout.pinnedPaths.filter(matchesFilter);
  const filteredGroups = layout.segments
    .filter((seg): seg is Extract<typeof seg, { kind: "group" }> => seg.kind === "group")
    .map((seg) => ({ group: seg.group, paths: seg.paths.filter(matchesFilter) }))
    .filter((entry) => entry.paths.length > 0);
  const filteredUngrouped = layout.segments
    .filter((seg): seg is Extract<typeof seg, { kind: "tab" }> => seg.kind === "tab")
    .map((seg) => seg.path)
    .filter(matchesFilter);
  const totalMatches = filteredPinned.length + filteredUngrouped.length + filteredGroups.reduce((n, g) => n + g.paths.length, 0);

  const renderOverviewRow = (key: string) => {
    const path = displayPathFor(key);
    const label = labels.get(key) ?? { basename: path };
    const folder = folderHint(path);
    const isPinned = pinnedSet.has(key);
    const isPreview = !isPinned && tabState.previewTab === key;
    const tone = statusTone(statusFor(key));
    return (
      <li key={key} className="code-tab-overview-item" data-active={key === active ? "true" : undefined}>
        <button
          type="button"
          className="code-tab-overview-open"
          data-preview={isPreview ? "true" : undefined}
          onClick={() => {
            onSelectTab(key);
            setOverviewOpen(false);
          }}
        >
          <CodeFileIcon path={path} />
          <span className="code-tab-overview-text">
            <strong>{label.basename}</strong>
            {folder ? <small>{folder}</small> : null}
          </span>
          {tone ? <span className="code-review-tab-status" data-tone={tone} aria-hidden="true" /> : null}
        </button>
        <div className="code-tab-overview-row-actions">
          <button
            type="button"
            className="code-tab-overview-pin"
            aria-pressed={isPinned}
            title={t(isPinned ? "codeReview.tabs.unpin" : "codeReview.tabs.pin")}
            onClick={() => onTogglePin(key)}
          >
            {t(isPinned ? "codeReview.tabs.unpin" : "codeReview.tabs.pin")}
          </button>
          <IconButton
            icon="close"
            className="code-review-tab-close"
            label={t("codeReview.close", { path })}
            onClick={() => onCloseTabs([key], { includePinned: true })}
          />
        </div>
      </li>
    );
  };

  return (
    <>
      <nav className="code-review-tabs" aria-label={t("codeReview.openFiles")} onKeyDown={onNavigateTabBar}>
        {layout.pinnedPaths.length > 0 ? (
          <div className="code-review-tabs-pinned" aria-label={t("codeReview.tabs.pinnedSection")}>
            {layout.pinnedPaths.map((key) => renderTabItem(key, true))}
          </div>
        ) : null}

        {overflow.left ? (
          <IconButton
            icon="chevronLeft"
            className="code-review-tool code-review-tabs-step"
            label={t("codeReview.tabs.scrollLeft")}
            onClick={() => scrollByStep(-1)}
          />
        ) : null}

        <div
          ref={scrollRef}
          className="code-review-tabs-scroll"
          data-overflow-left={overflow.left ? "true" : undefined}
          data-overflow-right={overflow.right ? "true" : undefined}
          onWheel={handleWheel}
        >
          {layout.segments.map((segment) => {
            if (segment.kind === "tab") {
              return renderTabItem(segment.path, false);
            }
            const { group, paths } = segment;
            return (
              <div
                key={group.id}
                className="code-review-tab-group"
                data-group-color={group.color}
                data-collapsed={group.collapsed ? "true" : undefined}
              >
                <button
                  type="button"
                  className="code-review-tab-group-pill"
                  aria-expanded={!group.collapsed}
                  aria-label={t(group.collapsed ? "codeReview.tabs.expandGroup" : "codeReview.tabs.collapseGroup", { name: group.name })}
                  onClick={() => onToggleGroupCollapsed(group.id)}
                  onContextMenu={(event) => onGroupContextMenu(event, group)}
                  onKeyDown={(event) => { if (isCodeContextMenuKey(event)) onGroupContextMenu(event, group); }}
                >
                  <span className="code-review-tab-group-dot" aria-hidden="true" />
                  <span className="code-review-tab-group-name">{group.name}</span>
                  <span className="code-review-tab-group-count" aria-hidden="true">{paths.length}</span>
                  <span className="code-review-tab-group-chevron" aria-hidden="true">
                    <ActionIcon name={group.collapsed ? "chevronRight" : "chevronDown"} />
                  </span>
                </button>
                {!group.collapsed ? paths.map((key) => renderTabItem(key, false, group.color)) : null}
              </div>
            );
          })}
        </div>

        {overflow.right ? (
          <IconButton
            icon="chevronRight"
            className="code-review-tool code-review-tabs-step"
            label={t("codeReview.tabs.scrollRight")}
            onClick={() => scrollByStep(1)}
          />
        ) : null}
      </nav>

      <div className="code-tab-overview-anchor" ref={overviewWrapRef}>
        <button
          type="button"
          className="code-tab-overview-trigger"
          aria-label={t("codeReview.tabs.overview", { count: tabState.tabs.length })}
          aria-expanded={overviewOpen}
          aria-controls={overviewOpen ? overviewId : undefined}
          disabled={tabState.tabs.length === 0}
          onClick={() => {
            setOverviewOpen((open) => !open);
            setOverviewFilter("");
          }}
        >
          <span>{tabState.tabs.length}</span>
          <ActionIcon name="chevronDown" />
        </button>

        {overviewOpen ? (
          <section
            id={overviewId}
            role="dialog"
            aria-label={t("codeReview.tabs.overviewTitle")}
            className="code-tab-overview-popover ds-surface"
          >
            <div className="code-tab-overview-search">
              <input
                type="search"
                autoFocus
                value={overviewFilter}
                placeholder={t("codeReview.tabs.filterPlaceholder")}
                aria-label={t("codeReview.tabs.filterPlaceholder")}
                onChange={(e) => setOverviewFilter(e.target.value)}
              />
            </div>

            <div className="code-tab-overview-controls">
              <label className="code-tab-preview-toggle">
                <input
                  type="checkbox"
                  checked={tabState.previewMode}
                  onChange={(e) => onTogglePreviewMode(e.target.checked)}
                />
                <span>{t("codeReview.tabs.previewMode")}</span>
              </label>
              <div className="code-tab-overview-batch">
                <button type="button" onClick={() => { onAutoGroupByFolder(); setOverviewOpen(false); }}>
                  {t("codeReview.tabs.groupByFolder")}
                </button>
                <button type="button" onClick={() => { onAutoGroupByRole(); setOverviewOpen(false); }}>
                  {t("codeReview.tabs.groupByRole")}
                </button>
                {tabState.groups.length > 0 ? (
                  <button type="button" onClick={() => { onUngroupAll(); setOverviewOpen(false); }}>
                    {t("codeReview.tabs.ungroupAll")}
                  </button>
                ) : null}
                {hasReviewedOrStagedTabs ? (
                  <button type="button" onClick={() => { onCloseReviewedAndStaged(); setOverviewOpen(false); }}>
                    {t("codeReview.tabs.closeReviewedAndStaged")}
                  </button>
                ) : null}
                {active && tabState.tabs.length > 1 ? (
                  <button
                    type="button"
                    onClick={() => {
                      onCloseTabs(tabState.tabs.filter((item) => item !== active), { includePinned: false });
                      setOverviewOpen(false);
                    }}
                  >
                    {t("codeReview.menu.closeOthers")}
                  </button>
                ) : null}
              </div>
            </div>

            <div className="code-tab-overview-list">
              {totalMatches === 0 ? (
                <p className="code-tab-overview-empty">{t("codeReview.tabs.noMatches")}</p>
              ) : (
                <>
                  {filteredPinned.length > 0 ? (
                    <div className="code-tab-overview-section">
                      <h4>{t("codeReview.tabs.pinnedSection")}</h4>
                      <ul>{filteredPinned.map(renderOverviewRow)}</ul>
                    </div>
                  ) : null}
                  {filteredGroups.map(({ group, paths }) => (
                    <div key={group.id} className="code-tab-overview-section" data-group-color={group.color}>
                      <h4>
                        <span className="code-review-tab-group-dot" aria-hidden="true" />
                        <span>{group.name}</span>
                      </h4>
                      <ul>{paths.map(renderOverviewRow)}</ul>
                    </div>
                  ))}
                  {filteredUngrouped.length > 0 ? (
                    <div className="code-tab-overview-section">
                      {(filteredPinned.length > 0 || filteredGroups.length > 0) ? (
                        <h4>{t("codeReview.tabs.ungroupedSection")}</h4>
                      ) : null}
                      <ul>{filteredUngrouped.map(renderOverviewRow)}</ul>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </section>
        ) : null}
      </div>

      {groupEditor ? (
        <div className="code-tab-group-editor-anchor" ref={groupWrapRef}>
          <GroupEditorPopover
            key={groupEditor.mode === "edit" ? groupEditor.group.id : `create:${groupEditor.targetPath}`}
            editor={groupEditor}
            onCancel={onCloseGroupEditor}
            onSubmit={onSubmitGroupEditor}
          />
        </div>
      ) : null}
    </>
  );
}

function GroupEditorPopover({
  editor,
  onCancel,
  onSubmit,
}: {
  editor: GroupEditorTarget;
  onCancel: () => void;
  onSubmit: (name: string, color: TabGroupColor) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(editor.mode === "edit" ? editor.group.name : "");
  const [color, setColor] = useState<TabGroupColor>(editor.mode === "edit" ? editor.group.color : "blue");

  // Reclaim focus on the next frame in case the originating context menu restores focus to its trigger.
  useEffect(() => {
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(raf);
  }, []);

  return (
    <form
      role="dialog"
      aria-label={t(editor.mode === "edit" ? "codeReview.tabs.editGroupTitle" : "codeReview.tabs.newGroupTitle")}
      className="code-tab-group-editor ds-surface"
      onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim()) return;
        onSubmit(name.trim(), color);
      }}
    >
      <header className="code-tab-group-editor-header">
        <h4>{t(editor.mode === "edit" ? "codeReview.tabs.editGroupTitle" : "codeReview.tabs.newGroupTitle")}</h4>
      </header>
      <input
        ref={inputRef}
        type="text"
        className="code-tab-group-editor-input"
        autoFocus
        maxLength={40}
        value={name}
        placeholder={t("codeReview.tabs.groupNamePlaceholder")}
        aria-label={t("codeReview.tabs.groupNamePlaceholder")}
        onChange={(e) => setName(e.target.value)}
      />
      <div className="code-tab-group-colors-row">
        <span className="code-tab-group-colors-label">{t("codeReview.tabs.groupColor")}</span>
        <div className="code-tab-group-colors" role="radiogroup" aria-label={t("codeReview.tabs.groupColor")}>
          {TAB_GROUP_COLORS.map((swatch) => (
            <button
              key={swatch}
              type="button"
              role="radio"
              aria-checked={color === swatch}
              aria-label={t(`codeReview.tabs.color.${swatch}`)}
              className="code-tab-color-swatch"
              data-group-color={swatch}
              onClick={() => setColor(swatch)}
            />
          ))}
        </div>
      </div>
      <div className="code-tab-group-editor-actions">
        <Button variant="secondary" size="small" onClick={onCancel}>{t("codeReview.tabs.cancelGroup")}</Button>
        <Button type="submit" variant="primary" size="small" disabled={!name.trim()}>
          {t(editor.mode === "edit" ? "codeReview.tabs.saveGroup" : "codeReview.tabs.createGroup")}
        </Button>
      </div>
    </form>
  );
}
