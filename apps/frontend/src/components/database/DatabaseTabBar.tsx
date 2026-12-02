import { useCallback, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useI18n } from "../../i18n";
import type { ConnectionEnvironment } from "../../platform";
import { ActionIcon, type ActionIconName } from "../ActionIcon";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { formatDatabaseTabTitle, tabIsDirty, type DatabaseWorkbenchTab } from "./database-workbench-store";

export interface DatabaseTabBarProps {
  tabs: readonly DatabaseWorkbenchTab[];
  activeTabId: string | undefined;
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

function tooltipForTab(tab: DatabaseWorkbenchTab, aiCanvasLabel: string): string {
  switch (tab.kind) {
    case "table":
      return `${tab.schema}.${tab.name}`;
    case "object":
      return `${tab.key.schema}.${tab.key.name}`;
    case "sql":
      return tab.savedQuery?.name ?? tab.title;
    case "ai-canvas":
      return tab.title || aiCanvasLabel;
  }
}

export function DatabaseTabBar({
  tabs,
  activeTabId,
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
  const [menu, setMenu] = useState<TabContextMenuState>();
  const aiCanvasLabel = t("databaseWorkbench.aiCanvas");

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setMenu((current) => {
      if (restoreFocus && current?.origin.isConnected) {
        current.origin.focus({ preventScroll: true });
      }
      return undefined;
    });
  }, []);

  function openContextMenu(event: MouseEvent<HTMLElement>, tab: DatabaseWorkbenchTab) {
    event.preventDefault();
    event.stopPropagation();
    setMenu({
      tab,
      x: event.clientX,
      y: event.clientY,
      origin: event.currentTarget,
    });
  }

  function handleTabListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (tabs.length === 0) return;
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
        { label: t("databaseWorkbench.menu.close"), leading: <ActionIcon name="close" />, run: () => onRequestCloseTab(menuTab.id) },
        {
          label: t("databaseWorkbench.menu.closeOthers"),
          leading: <ActionIcon name="closeOthers" />,
          disabled: tabs.length <= 1,
          run: () => onRequestCloseOtherTabs(menuTab.id),
        },
        {
          label: t("databaseWorkbench.menu.closeRight"),
          disabled: menuTabIndex < 0 || menuTabIndex >= tabs.length - 1,
          run: () => onRequestCloseTabsToRight(menuTab.id),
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
          const title = formatDatabaseTabTitle(tab, aiCanvasLabel);
          const tooltip = tooltipForTab(tab, aiCanvasLabel);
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
                  onRequestCloseTab(tab.id);
                }
              }}
            >
              <button
                type="button"
                role="tab"
                className="db-workbench-tab-trigger"
                data-db-tab-id={tab.id}
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                title={tooltip}
                onClick={() => onActivateTab(tab.id)}
                onDoubleClick={() => {
                  if (tab.preview) onPinTab(tab.id);
                }}
              >
                <span className="db-workbench-tab-icon">
                  <ActionIcon name={iconForTab(tab)} />
                </span>
                <span className="db-workbench-tab-title">{title}</span>
              </button>
              {writeArmed ? (
                <span
                  className="db-tab-write-badge"
                  title={t("writeSql.tabWriteModeTooltip")}
                  aria-label={t("writeSql.tabWriteModeBadge")}
                >
                  {t("writeSql.tabWriteModeShort")}
                </span>
              ) : null}
              {dirty ? (
                <span
                  className="db-tab-dirty-dot"
                  title={t("databaseWorkbench.unsavedChanges")}
                  aria-label={t("databaseWorkbench.unsavedChanges")}
                />
              ) : null}
              <button
                type="button"
                className="db-tab-close"
                aria-label={t("databaseWorkbench.closeTab", { value0: title })}
                title={t("databaseWorkbench.closeTab", { value0: title })}
                onClick={(event) => {
                  event.stopPropagation();
                  onRequestCloseTab(tab.id);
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
          name={formatDatabaseTabTitle(menuTab, aiCanvasLabel)}
          showName={false}
          actions={menuActions}
          onClose={closeMenu}
        />
      ) : null}
    </div>
  );
}
