import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useI18n } from "../../i18n";
import type { ConnectionEnvironment } from "../../platform";
import { ActionIcon, type ActionIconName } from "../ActionIcon";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { formatDatabaseTabTitle, tabIsDirty, type DatabaseWorkbenchTab } from "./database-workbench-store";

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

function tooltipForTab(tab: DatabaseWorkbenchTab, aiCanvasLabel: string, newEventLabel: string): string {
  switch (tab.kind) {
    case "table":
      return `${tab.schema}.${tab.name}`;
    case "object":
      return tab.createEvent ? `${tab.key.schema}.${newEventLabel}` : `${tab.key.schema}.${tab.key.name}`;
    case "sql":
      return tab.savedQuery?.name ?? tab.title;
    case "ai-canvas":
      return aiCanvasLabel;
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
  const resolvedTabIdPrefix = tabIdPrefix ?? fallbackPrefix;
  const tabListRef = useRef<HTMLDivElement>(null);
  const newSqlButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusOnCloseRef = useRef(false);
  const prevTabIdsRef = useRef<string[]>(tabs.map((tab) => tab.id));
  const [menu, setMenu] = useState<TabContextMenuState>();
  const aiCanvasLabel = t("databaseWorkbench.aiCanvas");
  const newEventLabel = t("mysqlEvent.newEventTab");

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
      className="db-workbench-tabbar"
      data-connection-environment={environment || undefined}
    >
      <div
        ref={tabListRef}
        className="db-workbench-tablist"
        role="tablist"
        aria-label={t("databaseWorkbench.tabsLabel")}
        onKeyDown={handleTabListKeyDown}
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          const dirty = tabIsDirty(tab);
          const writeArmed = tab.kind === "sql"
            && tab.writeMode
            && !readOnlyLock
            && tab.origin?.kind !== "project"
            && tab.origin?.kind !== "unavailable";
          const title = formatDatabaseTabTitle(tab, aiCanvasLabel, newEventLabel);
          const tooltip = tooltipForTab(tab, aiCanvasLabel, newEventLabel);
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
      <div className="db-workbench-tabbar-actions">
        {(environment === "production" || readOnlyLock) ? (
          <ConnectionEnvironmentBadge environment={environment} readOnlyLock={readOnlyLock} compact />
        ) : null}
        {canRunSql ? (
          <button
            ref={newSqlButtonRef}
            type="button"
            className="db-workbench-action-btn"
            title={t("databaseWorkbench.newSqlHint")}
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
          name={formatDatabaseTabTitle(menuTab, aiCanvasLabel, newEventLabel)}
          showName={false}
          actions={menuActions}
          onClose={closeMenu}
        />
      ) : null}
    </div>
  );
}
