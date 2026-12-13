import {
  useContext,
  useEffect,
  useEffectEvent,
  useState,
  type ComponentProps,
  type MouseEvent,
  type KeyboardEvent,
} from "react";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { useI18n } from "../../i18n";
import type { SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { isKeyboardComposing } from "../keyboard-composition";
import type { CodeTabBar, GroupEditorTarget } from "./CodeTabBar";
import type { useCodeContextMenu } from "./use-code-context-menu";
import {
  assignTabToGroup,
  autoGroupTabsByFolder,
  autoGroupTabsByRole,
  createTabGroup,
  moveTabInState,
  loadPreviewModePreference,
  savePreviewModePreference,
  toggleGroupCollapsed,
  togglePinTab,
  ungroupAllTabs,
  ungroupTabGroup,
  updateTabGroup,
  type CodeTabGroup,
  promotePreviewTab,
  visualTabOrder,
  type CodeTabState,
} from "./code-review-tabs";

type Bar = ComponentProps<typeof CodeTabBar>;

export function useFileTabs(
  tabState: CodeTabState,
  setTabState: (update: (previous: CodeTabState) => CodeTabState) => void,
  closeTabs: Bar["onCloseTabs"],
  contextMenu: ReturnType<typeof useCodeContextMenu>,
  reviewed: readonly string[] = [],
) {
  const { t } = useI18n();
  const [groupEditor, setGroupEditor] = useState<GroupEditorTarget>();
  const visible = useContext(WorkspaceVisibleContext);
  const setPreviewMode = (enabled: boolean) => {
    if (enabled === tabState.previewMode) return;
    setTabState((prev) => ({ ...prev, previewMode: enabled, previewTab: enabled ? prev.previewTab : undefined }));
  };
  // Workspaces remain mounted when switching between Code and Docs.
  const syncPreference = useEffectEvent(() => setPreviewMode(loadPreviewModePreference()));
  useEffect(() => {
    if (visible) syncPreference();
  }, [visible]);
  const groupMenu = (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, group: CodeTabGroup) => {
    const memberPaths = tabState.tabs.filter((p) => tabState.tabGroupByPath[p] === group.id);
    contextMenu.show(event, group.name, [
      { label: t("codeReview.tabs.editGroup"), run: () => setGroupEditor({ mode: "edit", group }) },
      {
        label: t(group.collapsed ? "codeReview.tabs.expandGroup" : "codeReview.tabs.collapseGroup", {
          name: group.name,
        }),
        run: () => setTabState((prev) => toggleGroupCollapsed(prev, group.id)),
      },
      {
        label: t("codeReview.tabs.ungroup"),
        separatorBefore: true,
        run: () => setTabState((prev) => ungroupTabGroup(prev, group.id)),
      },
      {
        label: t("codeReview.tabs.closeGroup"),
        disabled: memberPaths.length === 0,
        run: () => closeTabs(memberPaths, { includePinned: false }),
      },
    ]);
  };

  function actions(key: string, separatorBefore = false): SchemaObjectMenuAction[] {
    const openTabs = visualTabOrder(tabState);
    const closable = (item: string) => item !== key && !tabState.pinned.includes(item);
    const others = openTabs.filter(closable);
    const right = openTabs.slice(openTabs.indexOf(key) + 1).filter(closable);
    const isPinned = tabState.pinned.includes(key);
    const isPreview = !isPinned && tabState.previewTab === key;
    const assignedGroupId = tabState.tabGroupByPath[key];
    return [
      {
        label: t(isPinned ? "codeReview.tabs.unpin" : "codeReview.tabs.pin"),
        separatorBefore,
        run: () => setTabState((prev) => togglePinTab(prev, key)),
      },
      ...(isPreview
        ? [
            {
              label: t("codeReview.tabs.keepOpen"),
              run: () => setTabState((prev) => promotePreviewTab(prev, key)),
            },
          ]
        : []),
      ...(!isPinned
        ? [
            {
              label: t("codeReview.tabs.addToNewGroup"),
              run: () => setGroupEditor({ mode: "create", targetPath: key }),
            },
            ...tabState.groups
              .filter((group) => group.id !== assignedGroupId)
              .slice(0, 6)
              .map((group) => ({
                label: t("codeReview.tabs.moveToGroup", { name: group.name }),
                run: () => setTabState((prev) => assignTabToGroup(prev, key, group.id)),
              })),
            ...(assignedGroupId
              ? [
                  {
                    label: t("codeReview.tabs.removeFromGroup"),
                    run: () => setTabState((prev) => assignTabToGroup(prev, key, undefined)),
                  },
                ]
              : []),
          ]
        : []),
      {
        label: t("codeReview.menu.close"),
        separatorBefore: true,
        run: () => closeTabs([key], { includePinned: true }),
      },
      {
        label: t("codeReview.menu.closeOthers"),
        disabled: !others.length,
        run: () => closeTabs(others, { includePinned: false }),
      },
      {
        label: t("codeReview.menu.closeRight"),
        disabled: right.length === 0,
        run: () => closeTabs(right, { includePinned: false }),
      },
      ...(reviewed.length
        ? [
            {
              label: t("codeReview.tabs.closeReviewedAndStaged"),
              run: () => closeTabs(reviewed, { includePinned: false }),
            },
          ]
        : []),
      { label: t("codeReview.menu.closeAll"), run: () => closeTabs(openTabs, { includePinned: true }) },
    ];
  }
  const bar = {
    onPromoteTab: (key) => setTabState((prev) => promotePreviewTab(prev, key)),
    onCloseTabs: closeTabs,
    onTogglePin: (key) => setTabState((prev) => togglePinTab(prev, key)),
    onMoveTab: (draggedKey, target) => setTabState((prev) => moveTabInState(prev, draggedKey, target)),
    onTogglePreviewMode: (enabled) => {
      savePreviewModePreference(enabled);
      setPreviewMode(enabled);
    },
    onToggleGroupCollapsed: (groupId) => setTabState((prev) => toggleGroupCollapsed(prev, groupId)),
    onGroupContextMenu: groupMenu,
    onNavigateTabBar: navigateTabBar,
    onAutoGroupByFolder: () => setTabState((prev) => autoGroupTabsByFolder(prev, t("codeReview.tabs.rootFolder"))),
    onAutoGroupByRole: () =>
      setTabState((prev) =>
        autoGroupTabsByRole(prev, {
          source: t("codeReview.tabs.role.source"),
          tests: t("codeReview.tabs.role.tests"),
          styles: t("codeReview.tabs.role.styles"),
          docs: t("codeReview.tabs.role.docs"),
        }),
      ),
    onUngroupAll: () => setTabState((prev) => ungroupAllTabs(prev)),
    onCloseReviewedAndStaged: () => closeTabs(reviewed, { includePinned: false }),
    hasReviewedOrStagedTabs: reviewed.length > 0,
    groupEditor,
    onCloseGroupEditor: () => setGroupEditor(undefined),
    onSubmitGroupEditor: (name, color) => {
      if (!groupEditor) return;
      if (groupEditor.mode === "create") {
        setTabState((prev) => createTabGroup(prev, name, color, [groupEditor.targetPath]).nextState);
      } else {
        setTabState((prev) => updateTabGroup(prev, groupEditor.group.id, { name, color }));
      }
      setGroupEditor(undefined);
    },
  } satisfies Partial<Bar>;
  return { bar, actions };
}

function navigateTabBar(event: KeyboardEvent<HTMLElement>) {
  if (isKeyboardComposing(event.nativeEvent)) return;
  const { key } = event;
  if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
  const buttons = [
    ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
      ".code-review-tab > button:first-child, .code-review-tab-group-pill",
    ),
  ];
  const index = buttons.findIndex((button) => button === event.target);
  if (index < 0 || buttons.length < 2) return;
  const next =
    key === "Home"
      ? 0
      : key === "End"
        ? buttons.length - 1
        : (index + (key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[next].focus();
}
