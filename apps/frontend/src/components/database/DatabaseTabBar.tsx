import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from "react";
import { useI18n } from "../../i18n";
import type { ConnectionEnvironment } from "../../platform";
import { ActionIcon, type ActionIconName } from "../ActionIcon";
import { databaseNewSqlShortcut, databaseNewTabShortcut, formatCommandShortcut, usesAppleKeyboard } from "../command-shortcuts";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import { IconButton } from "../IconButton";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { formatDatabaseTabTitle, tabIsDirty, type DatabaseTabLabels, type DatabaseWorkbenchTab } from "./database-workbench-store";

export interface DatabaseTabBarProps {
  tabs: readonly DatabaseWorkbenchTab[];
  activeTabId: string | undefined;
  tabIdPrefix?: string;
  panelId?: string;
  canReopenClosed: boolean;
  canRunSql: boolean;
  canOpenAiCanvas: boolean;
  environment?: ConnectionEnvironment;
  readOnlyLock?: boolean;
  onActivateTab: (tabId: string) => void;
  onPinTab: (tabId: string) => void;
  onRequestCloseTab: (tabId: string) => void;
  onRequestCloseOtherTabs: (tabId: string) => void;
  onRequestCloseTabsToRight: (tabId: string) => void;
  onReopenClosedTab: () => void;
  onNewSqlTab: () => void;
  onOpenAiCanvas: () => void;
}

type TabContextMenuState = {
  tab: DatabaseWorkbenchTab;
  x: number;
  y: number;
  origin: HTMLElement;
};

function iconForTab(tab: DatabaseWorkbenchTab): ActionIconName {
  if (tab.kind === "table") return "table";
  if (tab.kind === "sql") return "codeDocument";
  if (tab.kind === "ai-canvas") return "ai";
  switch (tab.key.kind) {
    case "view":
      return "copy";
    case "function":
      return "function";
    case "procedure":
      return "procedure";
    case "trigger":
      return "trigger";
    case "event":
      return "history";
    case "enum":
      return "list";
    default:
      return "document";
  }
}

function tooltipForTab(tab: DatabaseWorkbenchTab, aiCanvasLabel: string, labels: DatabaseTabLabels): string {
  switch (tab.kind) {
    case "table":
      return `${tab.schema}.${tab.name}`;
    case "object": {
      const displayName = formatDatabaseTabTitle(tab, aiCanvasLabel, labels);
      return `${tab.key.schema}.${displayName}`;
    }
    case "sql":
      return tab.savedQuery?.name ?? tab.title;
    case "ai-canvas":
      return aiCanvasLabel;
  }
}

function subtitleForTab(tab: DatabaseWorkbenchTab, savedSqlLabel: string): string | undefined {
  switch (tab.kind) {
    case "table":
      return tab.schema;
    case "object":
      return `${tab.key.schema} · ${tab.key.kind}`;
    case "sql":
      return tab.savedQuery ? savedSqlLabel : "SQL";
    case "ai-canvas":
      return undefined;
  }
}

export function DatabaseTabBar({
  tabs,
  activeTabId,
  tabIdPrefix,
  panelId,
  canReopenClosed,
  canRunSql,
  canOpenAiCanvas,
  environment,
  readOnlyLock = false,
  onActivateTab,
  onPinTab,
  onRequestCloseTab,
  onRequestCloseOtherTabs,
  onRequestCloseTabsToRight,
  onReopenClosedTab,
  onNewSqlTab,
  onOpenAiCanvas,
}: DatabaseTabBarProps) {
  const { t } = useI18n();
  const fallbackPrefix = useId();
  const overviewId = useId();
  const resolvedTabIdPrefix = tabIdPrefix ?? fallbackPrefix;
  const tabListRef = useRef<HTMLDivElement>(null);
  const newSqlButtonRef = useRef<HTMLButtonElement>(null);
  const overviewWrapRef = useRef<HTMLDivElement>(null);
  const overviewTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusOnCloseRef = useRef(false);
  const prevTabIdsRef = useRef<string[]>(tabs.map((tab) => tab.id));
  const [menu, setMenu] = useState<TabContextMenuState>();
  const [overflow, setOverflow] = useState({ left: false, right: false });
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [overviewFilter, setOverviewFilter] = useState("");
  const aiCanvasLabel = t("databaseWorkbench.aiCanvas");
  const tabLabels = useMemo<DatabaseTabLabels>(() => ({
    newEvent: t("mysqlEvent.newEventTab"),
    newView: t("viewDesigner.newViewTab"),
    newMaterializedView: t("viewDesigner.newMaterializedView"),
    newFunction: t("routineDesigner.newFunctionTab"),
    newProcedure: t("routineDesigner.newProcedureTab"),
  }), [t]);
  const apple = usesAppleKeyboard();
  const newSqlTooltip = `${t("databaseWorkbench.newSqlHint")} (${formatCommandShortcut(databaseNewSqlShortcut(), apple)} / ${formatCommandShortcut(databaseNewTabShortcut(), apple)})`;
  const newSqlAriaShortcuts = apple ? "Meta+N Meta+T" : "Control+N Control+T";

  // Keep left/right overflow state synced with scroll container size, scroll position, and tab count.
  useEffect(() => {
    const node = tabListRef.current;
    if (!node) return;
    const measure = () => {
      const left = node.scrollLeft > 2;
      const right = node.scrollWidth - node.clientWidth - node.scrollLeft > 2;
      setOverflow((current) => (current.left === left && current.right === right ? current : { left, right }));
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
  }, [tabs]);

  // Smoothly scroll the newly activated tab into view inside the horizontal rail.
  useEffect(() => {
    if (!activeTabId) return;
    const activeButton = tabListRef.current?.querySelector<HTMLElement>(
      `[data-db-tab-id="${CSS.escape(activeTabId)}"]`,
    );
    const pill = activeButton?.closest<HTMLElement>(".db-workbench-tab") ?? activeButton;
    if (pill && typeof pill.scrollIntoView === "function") {
      pill.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeTabId, tabs.length]);

  // Close overview popover on outside pointerdown or Escape.
  useEffect(() => {
    if (!overviewOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (overviewWrapRef.current && !overviewWrapRef.current.contains(event.target as Node)) {
        setOverviewOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOverviewOpen(false);
        overviewTriggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [overviewOpen]);

  useEffect(() => {
    const currentIds = tabs.map((tab) => tab.id);
    const prevIds = prevTabIdsRef.current;
    prevTabIdsRef.current = currentIds;
    const removed = prevIds.some((id) => !currentIds.includes(id));
    if (!removed || !restoreFocusOnCloseRef.current) return;
    restoreFocusOnCloseRef.current = false;
    if (activeTabId) {
      const nextButton = tabListRef.current?.querySelector<HTMLButtonElement>(
        `[data-db-tab-id="${CSS.escape(activeTabId)}"]`,
      );
      nextButton?.focus({ preventScroll: true });
    } else {
      newSqlButtonRef.current?.focus({ preventScroll: true });
    }
  }, [activeTabId, tabs]);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setMenu((current) => {
      if (restoreFocus && current?.origin.isConnected) {
        current.origin.focus({ preventScroll: true });
      }
      return undefined;
    });
  }, []);

  function scrollByStep(direction: -1 | 1) {
    const node = tabListRef.current;
    if (!node) return;
    const step = Math.max(180, Math.round(node.clientWidth * 0.65));
    if (typeof node.scrollBy === "function") {
      node.scrollBy({ left: direction * step, behavior: "smooth" });
    } else {
      node.scrollLeft += direction * step;
    }
  }

  function handleWheel(event: WheelEvent<HTMLDivElement>) {
    const node = tabListRef.current;
    if (!node || node.scrollWidth <= node.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      node.scrollLeft += event.deltaY;
    }
  }

  function requestCloseFromBar(run: () => void) {
    const activeEl = document.activeElement;
    const focusInBar = Boolean(
      activeEl instanceof HTMLElement
      && (tabListRef.current?.contains(activeEl) || Boolean(menu)),
    );
    if (focusInBar) restoreFocusOnCloseRef.current = true;
    run();
  }

  function openContextMenu(event: MouseEvent<HTMLElement>, tab: DatabaseWorkbenchTab) {
    event.preventDefault();
    event.stopPropagation();
    const tabButton = event.currentTarget.querySelector<HTMLElement>('[role="tab"]') ?? event.currentTarget;
    setOverviewOpen(false);
    setMenu({
      tab,
      x: event.clientX,
      y: event.clientY,
      origin: tabButton,
    });
  }

  function handleTabListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (tabs.length === 0) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = Math.max(0, tabs.findIndex((tab) => tab.id === activeTabId));
    const nextIndex = event.key === "ArrowRight"
      ? (currentIndex + 1) % tabs.length
      : event.key === "ArrowLeft"
        ? (currentIndex - 1 + tabs.length) % tabs.length
        : event.key === "Home"
          ? 0
          : tabs.length - 1;
    const nextTab = tabs[nextIndex];
    if (nextTab) {
      onActivateTab(nextTab.id);
      const tabButton = event.currentTarget.querySelector<HTMLButtonElement>(`[data-db-tab-id="${CSS.escape(nextTab.id)}"]`);
      tabButton?.focus();
    }
  }

  const filteredOverviewTabs = useMemo(() => {
    const needle = overviewFilter.trim().toLocaleLowerCase();
    if (!needle) return tabs;
    return tabs.filter((tab) => {
      const title = formatDatabaseTabTitle(tab, aiCanvasLabel, tabLabels).toLocaleLowerCase();
      const tip = tooltipForTab(tab, aiCanvasLabel, tabLabels).toLocaleLowerCase();
      return title.includes(needle) || tip.includes(needle);
    });
  }, [aiCanvasLabel, overviewFilter, tabLabels, tabs]);

  const menuTab = menu && tabs.find((item) => item.id === menu.tab.id);
  const menuTabIndex = menuTab ? tabs.findIndex((item) => item.id === menuTab.id) : -1;
  const menuActions: SchemaObjectMenuAction[] = menuTab
    ? [
        ...(menuTab.preview
          ? [{ label: t("databaseWorkbench.menu.pin"), leading: <ActionIcon name="pin" />, run: () => onPinTab(menuTab.id) }]
          : []),
        {
          label: t("databaseWorkbench.menu.close"),
          leading: <ActionIcon name="close" />,
          run: () => requestCloseFromBar(() => onRequestCloseTab(menuTab.id)),
        },
        {
          label: t("databaseWorkbench.menu.closeOthers"),
          leading: <ActionIcon name="closeOthers" />,
          disabled: tabs.length <= 1,
          run: () => requestCloseFromBar(() => onRequestCloseOtherTabs(menuTab.id)),
        },
        {
          label: t("databaseWorkbench.menu.closeRight"),
          disabled: menuTabIndex < 0 || menuTabIndex >= tabs.length - 1,
          run: () => requestCloseFromBar(() => onRequestCloseTabsToRight(menuTab.id)),
        },
        {
          label: t("databaseWorkbench.menu.reopenClosed"),
          separatorBefore: true,
          disabled: !canReopenClosed,
          run: () => onReopenClosedTab(),
        },
      ]
    : [];

  return (
    <div
      className="db-workbench-tabbar ds-surface"
      data-connection-environment={environment || undefined}
    >
      <div className="db-workbench-tabrail">
        {overflow.left ? (
          <IconButton
            icon="chevronLeft"
            className="db-workbench-tabs-step"
            label={t("databaseWorkbench.scrollLeft")}
            onClick={() => scrollByStep(-1)}
          />
        ) : null}

        <div
          ref={tabListRef}
          className="db-workbench-tablist"
          role="tablist"
          aria-label={t("databaseWorkbench.tabsLabel")}
          data-overflow-left={overflow.left ? "true" : undefined}
          data-overflow-right={overflow.right ? "true" : undefined}
          onKeyDown={handleTabListKeyDown}
          onWheel={handleWheel}
        >
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            const dirty = tabIsDirty(tab);
            const writeArmed = tab.kind === "sql"
              && tab.writeMode
              && !readOnlyLock
              && tab.origin?.kind !== "project"
              && tab.origin?.kind !== "unavailable";
            const title = formatDatabaseTabTitle(tab, aiCanvasLabel, tabLabels);
            const tooltip = tooltipForTab(tab, aiCanvasLabel, tabLabels);
            return (
              <div
                key={tab.id}
                className="db-workbench-tab"
                role="presentation"
                data-active={active || undefined}
                data-preview={tab.preview || undefined}
                data-dirty={dirty || undefined}
                data-write-mode={writeArmed || undefined}
                onContextMenu={(event) => openContextMenu(event, tab)}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    requestCloseFromBar(() => onRequestCloseTab(tab.id));
                  }
                }}
              >
                <button
                  type="button"
                  role="tab"
                  id={`${resolvedTabIdPrefix}-${tab.id}`}
                  aria-controls={panelId}
                  aria-keyshortcuts="Shift+F10"
                  className="db-workbench-tab-trigger"
                  data-db-tab-id={tab.id}
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  title={tooltip}
                  onClick={() => onActivateTab(tab.id)}
                  onDoubleClick={() => {
                    if (tab.preview) onPinTab(tab.id);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                      event.preventDefault();
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      setOverviewOpen(false);
                      setMenu({
                        tab,
                        x: rect.left + 16,
                        y: rect.bottom,
                        origin: event.currentTarget,
                      });
                    }
                  }}
                >
                  <span className="db-workbench-tab-icon">
                    <ActionIcon name={iconForTab(tab)} />
                  </span>
                  <span className="db-workbench-tab-title">{title}</span>
                </button>
                {writeArmed ? (
                  <span
                    role="img"
                    className="db-tab-write-badge"
                    title={t("writeSql.tabWriteModeTooltip")}
                    aria-label={t("writeSql.tabWriteModeBadge")}
                  >
                    {t("writeSql.tabWriteModeShort")}
                  </span>
                ) : null}
                {dirty ? (
                  <span
                    role="img"
                    className="db-tab-dirty-dot"
                    title={t("databaseWorkbench.unsavedChanges")}
                    aria-label={t("databaseWorkbench.unsavedChanges")}
                  />
                ) : null}
                <button
                  type="button"
                  className="db-tab-close"
                  tabIndex={active ? 0 : -1}
                  aria-label={t("databaseWorkbench.closeTab", { value0: title })}
                  title={t("databaseWorkbench.closeTab", { value0: title })}
                  onClick={(event) => {
                    event.stopPropagation();
                    requestCloseFromBar(() => onRequestCloseTab(tab.id));
                  }}
                >
                  <ActionIcon name="close" />
                </button>
              </div>
            );
          })}
        </div>

        {overflow.right ? (
          <IconButton
            icon="chevronRight"
            className="db-workbench-tabs-step"
            label={t("databaseWorkbench.scrollRight")}
            onClick={() => scrollByStep(1)}
          />
        ) : null}
      </div>

      {tabs.length > 0 ? (
        <div className="db-tab-overview-anchor" ref={overviewWrapRef}>
          <button
            ref={overviewTriggerRef}
            type="button"
            className="db-tab-overview-trigger"
            aria-label={t("databaseWorkbench.overviewTrigger", { value0: tabs.length })}
            aria-expanded={overviewOpen}
            aria-controls={overviewOpen ? overviewId : undefined}
            onClick={() => {
              setOverviewOpen((open) => !open);
              setOverviewFilter("");
            }}
          >
            <span>{tabs.length}</span>
            <ActionIcon name="chevronDown" />
          </button>

          {overviewOpen ? (
            <section
              id={overviewId}
              role="dialog"
              aria-label={t("databaseWorkbench.overviewTitle")}
              className="db-tab-overview-popover ds-surface"
            >
              <div className="db-tab-overview-search">
                <input
                  type="search"
                  autoFocus
                  value={overviewFilter}
                  placeholder={t("databaseWorkbench.overviewFilter")}
                  aria-label={t("databaseWorkbench.overviewFilter")}
                  onChange={(event) => setOverviewFilter(event.target.value)}
                />
              </div>

              {(activeTabId && tabs.length > 1) || canReopenClosed ? (
                <div className="db-tab-overview-batch">
                  {activeTabId && tabs.length > 1 ? (
                    <button
                      type="button"
                      onClick={() => {
                        setOverviewOpen(false);
                        onRequestCloseOtherTabs(activeTabId);
                      }}
                    >
                      {t("databaseWorkbench.menu.closeOthers")}
                    </button>
                  ) : null}
                  {canReopenClosed ? (
                    <button
                      type="button"
                      onClick={() => {
                        setOverviewOpen(false);
                        onReopenClosedTab();
                      }}
                    >
                      {t("databaseWorkbench.menu.reopenClosed")}
                    </button>
                  ) : null}
                </div>
              ) : null}

              <div className="db-tab-overview-list">
                {filteredOverviewTabs.length === 0 ? (
                  <p className="db-tab-overview-empty">{t("databaseWorkbench.overviewNoMatches")}</p>
                ) : (
                  <ul>
                    {filteredOverviewTabs.map((tab) => {
                      const active = tab.id === activeTabId;
                      const dirty = tabIsDirty(tab);
                      const writeArmed = tab.kind === "sql"
                        && tab.writeMode
                        && !readOnlyLock
                        && tab.origin?.kind !== "project"
                        && tab.origin?.kind !== "unavailable";
                      const title = formatDatabaseTabTitle(tab, aiCanvasLabel, tabLabels);
                      const subtitle = subtitleForTab(tab, t("databaseWorkbench.savedSql"));
                      return (
                        <li
                          key={tab.id}
                          className="db-tab-overview-item"
                          data-active={active ? "true" : undefined}
                        >
                          <button
                            type="button"
                            className="db-tab-overview-open"
                            data-preview={tab.preview ? "true" : undefined}
                            onClick={() => {
                              onActivateTab(tab.id);
                              setOverviewOpen(false);
                            }}
                          >
                            <ActionIcon name={iconForTab(tab)} />
                            <span className="db-tab-overview-text">
                              <strong>{title}</strong>
                              {subtitle ? <small>{subtitle}</small> : null}
                            </span>
                            {writeArmed ? (
                              <span className="db-tab-write-badge" aria-hidden="true">
                                {t("writeSql.tabWriteModeShort")}
                              </span>
                            ) : null}
                            {dirty ? <span className="db-tab-dirty-dot" aria-hidden="true" /> : null}
                          </button>
                          <button
                            type="button"
                            className="db-tab-overview-close"
                            aria-label={t("databaseWorkbench.closeTab", { value0: title })}
                            onClick={() => onRequestCloseTab(tab.id)}
                          >
                            <ActionIcon name="close" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      <div className="db-workbench-tabbar-actions">
        {(environment === "production" || readOnlyLock) ? (
          <ConnectionEnvironmentBadge environment={environment} readOnlyLock={readOnlyLock} compact />
        ) : null}
        {canRunSql ? (
          <button
            ref={newSqlButtonRef}
            type="button"
            className="db-workbench-action-btn"
            title={newSqlTooltip}
            aria-keyshortcuts={newSqlAriaShortcuts}
            onClick={onNewSqlTab}
          >
            <ActionIcon name="add" />
            <span>{t("databaseWorkbench.newSql")}</span>
          </button>
        ) : null}
        {canOpenAiCanvas ? (
          <button
            type="button"
            className="db-workbench-action-btn"
            title={t("databaseWorkbench.aiCanvasHint")}
            onClick={onOpenAiCanvas}
          >
            <ActionIcon name="ai" />
            <span>{t("databaseWorkbench.aiCanvas")}</span>
          </button>
        ) : null}
      </div>
      {menu && menuTab ? (
        <SchemaObjectMenu
          x={menu.x}
          y={menu.y}
          origin={menu.origin}
          name={formatDatabaseTabTitle(menuTab, aiCanvasLabel, tabLabels)}
          showName={false}
          actions={menuActions}
          onClose={closeMenu}
        />
      ) : null}
    </div>
  );
}
