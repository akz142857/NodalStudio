import { DialogGrip } from "../../design-system/DialogGrip";
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "../../design-system/Button";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { useI18n } from "../../i18n";
import { isKeyboardComposing } from "../keyboard-composition";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { appUiScale } from "../popup-layout";
import { CodeFileIcon } from "./CodeReviewReader";
import { FileTabButton } from "./FileTabButton";
import { isCodeContextMenuKey } from "./use-code-context-menu";
import {
  TAB_GROUP_COLORS,
  buildTabBarLayout,
  disambiguateTabLabels,
  scrollFileTabs,
  normalizePath,
  type CodeTabGroup,
  type CodeTabState,
  type TabDropTarget,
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
  dirtyFor?: (key: string) => boolean;
  statusFor: (key: string) => TabReviewStatusInfo | undefined;
  statusLabelFor?: (key: string) => string | undefined;
  onSelectTab: (key: string) => void;
  onPromoteTab: (key: string) => void;
  onCloseTabs: (keys: readonly string[], options?: { includePinned?: boolean }) => void;
  onTogglePin: (key: string) => void;
  onMoveTab: (draggedKey: string, target: TabDropTarget) => void;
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

function prefersReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reduceMotion === "true") {
    return true;
  }
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface TabFlipSnapshot {
  uiScale: number;
  droppedKey: string;
  droppedFrom?: { left: number; top: number };
  tabPositions: Map<string, number>;
  pillPositions: Map<string, number>;
}

export function CodeTabBar({
  tabState,
  active,
  displayPathFor,
  dirtyFor,
  statusFor,
  statusLabelFor,
  onSelectTab,
  onPromoteTab,
  onCloseTabs,
  onTogglePin,
  onMoveTab,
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
  const visible = useContext(WorkspaceVisibleContext);
  const navRef = useRef<HTMLElement>(null);
  const pinnedRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const overviewWrapRef = useRef<HTMLDivElement>(null);
  const groupWrapRef = useRef<HTMLDivElement>(null);
  const onMoveTabRef = useRef(onMoveTab);
  const cleanupDragRef = useRef<(() => void) | undefined>(undefined);
  const flipSnapshotRef = useRef<TabFlipSnapshot | undefined>(undefined);
  const flipCleanupsRef = useRef<(() => void)[]>([]);
  const suppressClickRef = useRef(false);
  const overviewId = useId();
  const [overflow, setOverflow] = useState({ left: false, right: false });
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [overviewFilter, setOverviewFilter] = useState("");
  const [dragState, setDragState] = useState<{
    key: string;
    left: number;
    top: number;
    width: number;
    height: number;
    detached: boolean;
    target?: TabDropTarget;
  } | undefined>(undefined);

  useEffect(() => {
    onMoveTabRef.current = onMoveTab;
  }, [onMoveTab]);

  useEffect(() => () => {
    cleanupDragRef.current?.();
    for (const cleanup of flipCleanupsRef.current) cleanup();
    flipCleanupsRef.current = [];
  }, []);
  useEffect(() => {
    if (!visible) cleanupDragRef.current?.();
  }, [visible]);

  // FLIP animation: smoothly glide sibling tabs and the settled dropped tab into their new slots after drag confirmation.
  useLayoutEffect(() => {
    const snapshot = flipSnapshotRef.current;
    flipSnapshotRef.current = undefined;
    const nav = navRef.current;
    if (!snapshot || !nav || prefersReducedMotion()) return;

    for (const cleanup of flipCleanupsRef.current) cleanup();
    flipCleanupsRef.current = [];

    const moved: { el: HTMLElement; dx: number; dy: number; isDropped: boolean }[] = [];
    const { uiScale, droppedKey, droppedFrom, tabPositions, pillPositions } = snapshot;

    for (const el of nav.querySelectorAll<HTMLElement>("[data-tab-key]")) {
      const tabKey = el.dataset.tabKey;
      if (!tabKey) continue;
      const rect = el.getBoundingClientRect();
      if (tabKey === droppedKey && droppedFrom) {
        const dx = (droppedFrom.left - rect.left) / uiScale;
        const rawDy = (droppedFrom.top - rect.top) / uiScale;
        const dy = Math.max(-40, Math.min(40, rawDy));
        if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) {
          moved.push({ el, dx, dy, isDropped: true });
        }
      } else {
        const prevLeft = tabPositions.get(tabKey);
        if (prevLeft !== undefined) {
          const dx = (prevLeft - rect.left) / uiScale;
          if (Math.abs(dx) >= 1) {
            moved.push({ el, dx, dy: 0, isDropped: false });
          }
        }
      }
    }

    for (const el of nav.querySelectorAll<HTMLElement>("[data-group-pill-id]")) {
      const groupId = el.dataset.groupPillId;
      if (!groupId) continue;
      const prevLeft = pillPositions.get(groupId);
      if (prevLeft === undefined) continue;
      const dx = (prevLeft - el.getBoundingClientRect().left) / uiScale;
      if (Math.abs(dx) >= 1) {
        moved.push({ el, dx, dy: 0, isDropped: false });
      }
    }

    if (!moved.length) return;

    for (const { el, dx, dy, isDropped } of moved) {
      el.style.transition = "none";
      el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      if (isDropped) el.style.zIndex = "3";
    }

    // Single batched layout read commits inverted positions before playing the glide transition.
    void nav.offsetWidth;

    const cleanups: (() => void)[] = [];
    for (const { el, isDropped } of moved) {
      el.style.transition = isDropped
        ? "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)"
        : "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)";
      el.style.transform = "";

      let done = false;
      const clear = () => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        el.removeEventListener("transitionend", onEnd);
        el.style.transition = "";
        el.style.transform = "";
        if (isDropped) el.style.zIndex = "";
      };
      const onEnd = (event: TransitionEvent) => {
        if (event.target === el && event.propertyName === "transform") clear();
      };
      const timer = window.setTimeout(clear, 260);
      el.addEventListener("transitionend", onEnd);
      cleanups.push(clear);
    }
    flipCleanupsRef.current = cleanups;
  }, [tabState.tabs, tabState.pinned, tabState.groups, tabState.tabGroupByPath]);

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
    if (!target) return;
    const scale = appUiScale();
    const left = node.getBoundingClientRect().left + node.clientLeft * scale;
    const right = left + node.clientWidth * scale;
    const bounds = target.getBoundingClientRect();
    if (bounds.left < left || bounds.width > right - left) node.scrollBy?.({ left: (bounds.left - left) / scale, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    else if (bounds.right > right) node.scrollBy?.({ left: (bounds.right - right) / scale, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }, [active]);

  // Dismiss popovers on outside pointer-down or Escape.
  useEffect(() => {
    if (!visible || (!overviewOpen && !groupEditor)) return;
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
      if (event.key !== "Escape" || isKeyboardComposing(event)) return;
      if (groupEditor) {
        event.stopPropagation();
        onCloseGroupEditor();
      } else if (overviewOpen) {
        event.stopPropagation();
        setOverviewOpen(false);
        overviewWrapRef.current?.querySelector("button")?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [overviewOpen, groupEditor, onCloseGroupEditor, visible]);

  const scrollByStep = (direction: -1 | 1) => {
    const node = scrollRef.current;
    if (!node) return;
    const step = Math.max(160, Math.round(node.clientWidth * 0.65));
    if (typeof node.scrollBy === "function") {
      node.scrollBy({ left: direction * step, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    } else {
      node.scrollLeft += direction * step;
    }
  };

  const computeDropTarget = (draggedKey: string, clientX: number, clientY: number): TabDropTarget | undefined => {
    const nav = navRef.current;
    const scroll = scrollRef.current;
    if (!nav || !scroll) return undefined;
    const navRect = nav.getBoundingClientRect();
    if (clientY < navRect.top - 96 || clientY > navRect.bottom + 96) return undefined;

    const pinnedNode = pinnedRef.current;
    if (pinnedNode) {
      const pinnedRect = pinnedNode.getBoundingClientRect();
      if (clientX <= pinnedRect.right) {
        const pinnedTabs = Array.from(pinnedNode.querySelectorAll<HTMLElement>("[data-tab-key]"));
        for (const el of pinnedTabs) {
          const rect = el.getBoundingClientRect();
          const targetPath = el.dataset.tabKey;
          if (!targetPath) continue;
          if (clientX >= rect.left && clientX <= rect.right && targetPath === draggedKey) {
            return undefined;
          }
          if (clientX < rect.left + rect.width / 2) {
            return targetPath === draggedKey ? undefined : { kind: "pinned", targetPath, position: "before" };
          }
        }
        const lastPinned = pinnedTabs.at(-1)?.dataset.tabKey;
        if (lastPinned && lastPinned !== draggedKey) {
          return { kind: "pinned", targetPath: lastPinned, position: "after" };
        }
        return undefined;
      }
    }

    const pills = Array.from(scroll.querySelectorAll<HTMLElement>("[data-group-pill-id]"));
    for (const pill of pills) {
      const rect = pill.getBoundingClientRect();
      const groupId = pill.dataset.groupPillId;
      if (!groupId) continue;
      if (clientX >= rect.left && clientX <= rect.right) {
        if (clientX <= rect.left + 5) {
          return { kind: "group-edge", groupId, position: "before" };
        }
        return { kind: "group-pill", groupId };
      }
    }

    const scrollTabs = Array.from(scroll.querySelectorAll<HTMLElement>("[data-tab-key]"));
    for (const tabEl of scrollTabs) {
      const rect = tabEl.getBoundingClientRect();
      const targetPath = tabEl.dataset.tabKey;
      if (!targetPath) continue;
      if (clientX >= rect.left && clientX <= rect.right) {
        if (targetPath === draggedKey) return undefined;
        return {
          kind: "tab",
          targetPath,
          position: clientX < rect.left + rect.width / 2 ? "before" : "after",
          groupId: tabEl.dataset.tabGroupId || undefined,
        };
      }
    }

    const topItems = Array.from(scroll.children).filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && (Boolean(child.dataset.tabKey) || Boolean(child.dataset.groupId)),
    );
    if (!topItems.length) return { kind: "rail-end" };

    const firstRect = topItems[0].getBoundingClientRect();
    if (clientX < firstRect.left) return { kind: "rail-start" };

    const lastRect = topItems[topItems.length - 1].getBoundingClientRect();
    if (clientX > lastRect.right) return { kind: "rail-end" };

    for (const item of topItems) {
      const rect = item.getBoundingClientRect();
      if (item.dataset.groupId && clientX >= rect.left && clientX <= rect.right) {
        const groupId = item.dataset.groupId;
        const memberTabs = Array.from(item.querySelectorAll<HTMLElement>("[data-tab-key]"));
        if (!memberTabs.length) return { kind: "group-pill", groupId };
        const firstTab = memberTabs[0];
        if (clientX < firstTab.getBoundingClientRect().left) {
          return { kind: "group-pill", groupId };
        }
        for (const member of memberTabs) {
          const mRect = member.getBoundingClientRect();
          const targetPath = member.dataset.tabKey;
          if (!targetPath) continue;
          if (clientX < mRect.left + mRect.width / 2) {
            return targetPath === draggedKey ? undefined : { kind: "tab", targetPath, position: "before", groupId };
          }
        }
        const lastMember = memberTabs[memberTabs.length - 1].dataset.tabKey;
        if (lastMember === draggedKey) return undefined;
        return lastMember
          ? { kind: "tab", targetPath: lastMember, position: "after", groupId }
          : { kind: "group-pill", groupId };
      }
    }

    // Pointer is in a gap between two top-level items: place outside any adjacent group.
    for (let index = 0; index < topItems.length - 1; index++) {
      const current = topItems[index];
      const next = topItems[index + 1];
      if (clientX > current.getBoundingClientRect().right && clientX < next.getBoundingClientRect().left) {
        if (current.dataset.groupId) {
          return { kind: "group-edge", groupId: current.dataset.groupId, position: "after" };
        }
        if (current.dataset.tabKey && current.dataset.tabKey !== draggedKey) {
          return { kind: "tab", targetPath: current.dataset.tabKey, position: "after" };
        }
      }
    }

    return undefined;
  };

  const handleTabPointerDown = (event: ReactPointerEvent<HTMLDivElement>, key: string) => {
    if (event.button !== 0) return;
    const rawTarget = event.target as HTMLElement | null;
    if (rawTarget?.closest(".code-review-tab-close, .code-review-tab-pin-badge")) return;

    cleanupDragRef.current?.();
    const tabEl = event.currentTarget;
    const tabRect = tabEl.getBoundingClientRect();
    const measuredScale = tabEl.offsetWidth > 0 ? tabRect.width / tabEl.offsetWidth : 0;
    const cssScale = Number.parseFloat(window.getComputedStyle(document.documentElement).getPropertyValue("--ui-scale"));
    const uiScale = measuredScale > 0 && Number.isFinite(measuredScale)
      ? measuredScale
      : (Number.isFinite(cssScale) && cssScale > 0 ? cssScale : 1);

    const startX = event.clientX;
    const startY = event.clientY;
    const grabOffsetX = startX - tabRect.left;
    const grabOffsetY = startY - tabRect.top;
    const tabWidthViewport = Math.max(tabRect.width, 60 * uiScale);
    const tabWidth = tabWidthViewport / uiScale;
    const tabHeight = (tabRect.height || 26 * uiScale) / uiScale;
    const railTopViewport = tabRect.top;
    const railCenterY = tabRect.top + (tabRect.height || 26 * uiScale) / 2;
    const detachThreshold = 32 * uiScale;

    let activeDrag = false;
    let latestTarget: TabDropTarget | undefined;
    let latestGhostPos: { left: number; top: number } | undefined;
    let autoScrollRaf: number | undefined;
    let autoScrollVelocity = 0;

    const stepAutoScroll = () => {
      const scroll = scrollRef.current;
      if (scroll && autoScrollVelocity !== 0) {
        scroll.scrollLeft += autoScrollVelocity;
        autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      } else {
        autoScrollRaf = undefined;
      }
    };

    const stopAutoScroll = () => {
      autoScrollVelocity = 0;
      if (autoScrollRaf !== undefined) {
        window.cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = undefined;
      }
    };

    const finish = (commit: boolean) => {
      stopAutoScroll();
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("keydown", onKeyDown, true);
      document.body.style.userSelect = "";
      cleanupDragRef.current = undefined;
      if (activeDrag) {
        if (commit && latestTarget) {
          const nav = navRef.current;
          if (nav && !prefersReducedMotion()) {
            const tabPositions = new Map<string, number>();
            for (const el of nav.querySelectorAll<HTMLElement>("[data-tab-key]")) {
              if (el.dataset.tabKey) tabPositions.set(el.dataset.tabKey, el.getBoundingClientRect().left);
            }
            const pillPositions = new Map<string, number>();
            for (const el of nav.querySelectorAll<HTMLElement>("[data-group-pill-id]")) {
              if (el.dataset.groupPillId) pillPositions.set(el.dataset.groupPillId, el.getBoundingClientRect().left);
            }
            const capturedSnapshot: TabFlipSnapshot = {
              uiScale,
              droppedKey: key,
              droppedFrom: latestGhostPos,
              tabPositions,
              pillPositions,
            };
            flipSnapshotRef.current = capturedSnapshot;
            window.requestAnimationFrame(() => {
              if (flipSnapshotRef.current === capturedSnapshot) {
                flipSnapshotRef.current = undefined;
              }
            });
          }
          onMoveTabRef.current(key, latestTarget);
        }
        suppressClickRef.current = true;
        window.requestAnimationFrame(() => {
          suppressClickRef.current = false;
        });
        setDragState(undefined);
      }
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!activeDrag) {
        if (Math.hypot(dx, dy) < 5) return;
        activeDrag = true;
        document.body.style.userSelect = "none";
      }

      // Chrome-like attach/detach behavior: magnetically ride the horizontal tab track while
      // within the strip band, and smoothly detach into free 2D cursor tracking when pulled away.
      const detached = Math.abs(moveEvent.clientY - railCenterY) > detachThreshold;
      const navRect = navRef.current?.getBoundingClientRect();
      const rawLeftViewport = moveEvent.clientX - grabOffsetX;
      const leftViewport = !detached && navRect && navRect.width > 0
        ? Math.min(Math.max(rawLeftViewport, navRect.left), Math.max(navRect.left, navRect.right - tabWidthViewport))
        : rawLeftViewport;
      const topViewport = detached ? moveEvent.clientY - grabOffsetY : railTopViewport;

      const nextTarget = computeDropTarget(key, moveEvent.clientX, moveEvent.clientY);
      latestTarget = nextTarget;
      latestGhostPos = { left: leftViewport, top: topViewport };

      setDragState({
        key,
        left: leftViewport / uiScale,
        top: topViewport / uiScale,
        width: tabWidth,
        height: tabHeight,
        detached,
        target: nextTarget,
      });

      const scroll = scrollRef.current;
      if (!detached && scroll && scroll.scrollWidth > scroll.clientWidth) {
        const rect = scroll.getBoundingClientRect();
        if (moveEvent.clientX > rect.left && moveEvent.clientX < rect.left + 28 * uiScale) {
          autoScrollVelocity = -8;
          if (autoScrollRaf === undefined) autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
        } else if (moveEvent.clientX < rect.right && moveEvent.clientX > rect.right - 28 * uiScale) {
          autoScrollVelocity = 8;
          if (autoScrollRaf === undefined) autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
        } else {
          stopAutoScroll();
        }
      } else {
        stopAutoScroll();
      }
    };

    const onPointerUp = () => finish(true);
    const onPointerCancel = () => finish(false);
    const onKeyDown = (keyEvent: globalThis.KeyboardEvent) => {
      if (keyEvent.key === "Escape") {
        keyEvent.stopPropagation();
        finish(false);
      }
    };

    cleanupDragRef.current = () => finish(false);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("keydown", onKeyDown, true);
  };

  const renderTabItem = (key: string, pinned: boolean, group?: CodeTabGroup) => {
    const path = displayPathFor(key);
    const label = labels.get(key) ?? { basename: path };
    const isActive = key === active;
    const isPreview = !pinned && tabState.previewTab === key;
    const tone = statusTone(statusFor(key));
    const tooltip = isPreview ? `${path} · ${t("codeReview.tabs.previewHint")}` : path;
    const dropPos = dragState?.target && (
      (dragState.target.kind === "pinned" && pinned && dragState.target.targetPath === key)
      || (dragState.target.kind === "tab" && !pinned && dragState.target.targetPath === key)
    ) && dragState.key !== key
      ? dragState.target.position
      : undefined;

    return (
      <div
        className="code-review-tab"
        data-dirty={dirtyFor?.(key) || undefined}
        key={key}
        data-tab-key={key}
        data-tab-group-id={group?.id}
        data-active={isActive ? "true" : undefined}
        data-pinned={pinned ? "true" : undefined}
        data-preview={isPreview ? "true" : undefined}
        data-group-color={group?.color}
        data-dragging={dragState?.key === key ? "true" : undefined}
        data-drop-position={dropPos}
        onPointerDown={(event) => handleTabPointerDown(event, key)}
        onContextMenu={(event) => onTabContextMenu(event, key)}
        onKeyDown={(event) => { if (isCodeContextMenuKey(event)) onTabContextMenu(event, key); }}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault();
            onCloseTabs([key], { includePinned: true });
          }
        }}
      >
        <FileTabButton
          path={path}
          label={label}
          title={dirtyFor?.(key) ? [tooltip, statusLabelFor?.(key)].join(" · ") : tooltip}
          active={isActive}
          tone={tone}
          status={statusLabelFor?.(key)}
          onClick={() => {
            if (suppressClickRef.current) return;
            onSelectTab(key);
          }}
          onDoubleClick={() => { if (isPreview) onPromoteTab(key); }}
        />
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

  const dragGhostColor = useMemo(() => {
    if (!dragState) return undefined;
    const hoveredGroupId = dragState.target?.kind === "group-pill"
      ? dragState.target.groupId
      : dragState.target?.kind === "tab"
        ? dragState.target.groupId
        : undefined;
    const effectiveGroupId = hoveredGroupId ?? (dragState.target ? undefined : tabState.tabGroupByPath[dragState.key]);
    return effectiveGroupId ? tabState.groups.find((g) => g.id === effectiveGroupId)?.color : undefined;
  }, [dragState, tabState.groups, tabState.tabGroupByPath]);

  const dragGhostLabel = dragState ? (labels.get(dragState.key) ?? { basename: displayPathFor(dragState.key) }) : undefined;

  return (
    <>
      <nav
        ref={navRef}
        className="code-review-tabs"
        data-tab-dragging={dragState ? "true" : undefined}
        aria-label={t("codeReview.openFiles")}
        onKeyDown={onNavigateTabBar}
      >
        {layout.pinnedPaths.length > 0 ? (
          <div ref={pinnedRef} className="code-review-tabs-pinned" aria-label={t("codeReview.tabs.pinnedSection")}>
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
          onWheel={scrollFileTabs}
        >
          {dragState?.target?.kind === "rail-start" ? (
            <span className="code-review-tab-drop-tail" aria-hidden="true" />
          ) : null}
          {layout.segments.map((segment) => {
            if (segment.kind === "tab") {
              return renderTabItem(segment.path, false);
            }
            const { group, paths } = segment;
            const dropIntoGroup = dragState?.target?.kind === "group-pill" && dragState.target.groupId === group.id;
            const dropGroupEdge = dragState?.target?.kind === "group-edge" && dragState.target.groupId === group.id
              ? dragState.target.position
              : undefined;
            return (
              <div
                key={group.id}
                className="code-review-tab-group"
                data-group-id={group.id}
                data-group-color={group.color}
                data-collapsed={group.collapsed ? "true" : undefined}
                data-drop-group={dropIntoGroup ? "true" : undefined}
                data-drop-edge={dropGroupEdge}
              >
                <button
                  type="button"
                  className="code-review-tab-group-pill"
                  data-group-pill-id={group.id}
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
                {!group.collapsed ? paths.map((key) => renderTabItem(key, false, group)) : null}
              </div>
            );
          })}
          {dragState?.target?.kind === "rail-end" ? (
            <span className="code-review-tab-drop-tail" aria-hidden="true" />
          ) : null}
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

      {visible && dragState && typeof document !== "undefined" ? createPortal(
        <div
          className="code-review-tab-drag-ghost ds-surface"
          style={{
            left: `${dragState.left}px`,
            top: `${dragState.top}px`,
            width: `${dragState.width}px`,
            height: `${dragState.height}px`,
          }}
          data-detached={dragState.detached ? "true" : undefined}
          data-group-color={dragGhostColor}
          aria-hidden="true"
        >
          <CodeFileIcon path={displayPathFor(dragState.key)} />
          <span className="code-review-tab-name">{dragGhostLabel?.basename}</span>
          {dragGhostLabel?.disambiguator ? (
            <span className="code-review-tab-dir">{dragGhostLabel.disambiguator}</span>
          ) : null}
        </div>,
        document.body,
      ) : null}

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
      <DialogGrip windowKey="code-tab-group" minWidth={268} minHeight={168} />
    </form>
  );
}
