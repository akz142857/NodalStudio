import { memo, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ResizeCorners } from "../design-system/ResizeCorners";
import { dragDialog, preferredDialogSize, readDialogSize, saveDialogSize, type DialogCorner, type DialogRect, type DialogSize } from "../design-system/dialog-geometry";
import { Button } from "../design-system/Button";
import "../design-system/pass-card.css";
import { useI18n } from "../i18n";
import { ActionIcon } from "./ActionIcon";
import { IconButton } from "./IconButton";
import { SchemaObjectMenu } from "./SchemaObjectMenu";
import { MarkdownContent } from "./code-view/CodeMarkdownPreview";
import { formatCommandShortcut, GLOBAL_NOTE_SHORTCUT, matchesGlobalNoteShortcut, usesAppleKeyboard } from "./command-shortcuts";
import { appUiScale } from "./popup-layout";
import { hasActiveKeyboardComposition, isKeyboardComposing } from "./keyboard-composition";
import type { useGlobalNote } from "./use-global-note";
import { globalNoteCreateLimit, type GlobalNoteEntry, type GlobalNoteId, type RemovedGlobalNote } from "../platform/global-note";
import "./global-note.css";

// Window geometry changes independently of the Markdown preview.
const NoteMarkdown = memo(MarkdownContent);

const panelGap = 8;
const dockSnapDistance = 8;
const dockReleaseDistance = 24;
const dockReleaseSlack = dockReleaseDistance - dockSnapDistance;
const minWidth = 300;
const minHeight = 220;
const commandTapMaxHoldMs = 240;
const commandDoubleTapMs = 350;
const arrowOffsets: Record<string, [number, number]> = {
  ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

type NotePosition = { top: number | null; right: number };
type NoteDrag = {
  pointerId: number; handle: HTMLElement; offsetX: number; offsetY: number; docked: boolean;
  bounds: DOMRect; scale: number; originalPosition?: NotePosition;
};

function copyCode(text: string) {
  void navigator.clipboard?.writeText(text).catch(() => {});
}

function noteShortcutBlocked() {
  return document.querySelector("dialog[open], [aria-modal='true']:not(.global-note-panel)")
    || hasActiveKeyboardComposition(document.activeElement);
}

function DraftRecoveryActions({ canSave, disabled, onSave, onCopy }: {
  canSave: boolean;
  disabled: boolean;
  onSave: () => void;
  onCopy: () => void;
}) {
  const { t } = useI18n();
  return <>
    {canSave && <Button size="small" disabled={disabled} onClick={onSave}>{t("globalNote.saveDraftAsNote")}</Button>}
    <Button size="small" variant="ghost" onClick={onCopy}>{t("globalNote.copyDraft")}</Button>
  </>;
}

export function GlobalNote({ note }: {
  note: ReturnType<typeof useGlobalNote>;
}) {
  const { t, formatDate } = useI18n();
  const panelId = useId();
  const triggerId = `${panelId}-toggle`;
  const moreId = `${panelId}-actions`;
  const panel = useRef<HTMLElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const resizeDrag = useRef<{
    id: number; handle: HTMLElement; x: number; y: number; corner: DialogCorner; scale: number; start: DialogRect;
    originalSize?: DialogSize; originalPosition?: NotePosition; result?: DialogSize;
  }>(null);
  const moveDrag = useRef<NoteDrag>(null);
  const lastAppendCount = useRef(new Map<GlobalNoteId, number>());
  const aliasInput = useRef<HTMLInputElement>(null);
  const trashTitle = useRef<HTMLHeadingElement>(null);
  const focusAfterDeletion = useRef(false);
  const finishingAlias = useRef(false);
  const editorPositions = useRef(new Map<GlobalNoteId, { top: number; start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"] }>());
  const previewPositions = useRef(new Map<GlobalNoteId, number>());
  const { fullscreen, setFullscreen, previewing, setPreviewing } = note;
  const [pinned, setPinned] = useState(false);
  const [anchorPosition, setAnchorPosition] = useState<{ top: number; right: number }>();
  const [floatingPosition, setFloatingPosition] = useState<NotePosition>();
  const [moving, setMoving] = useState(false);
  const [size, setSize] = useState(() => readDialogSize("global-note"));
  const [rename, setRename] = useState<{ id: GlobalNoteId; value: string; failed?: boolean }>();
  const [tabMenu, setTabMenu] = useState<{ id: GlobalNoteId; name: string; origin: HTMLButtonElement }>();
  const [actionsAnchor, setActionsAnchor] = useState<HTMLButtonElement>();
  const [showTrash, setShowTrash] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed">();
  const renamingId = note.open ? rename?.id : undefined;
  const ready = note.markdown !== undefined;
  const loadFailed = note.notes.length > 0 && note.isError && !ready;
  const aliasFailed = Boolean(renamingId && rename?.failed);
  const tabActionsReady = note.listReady && !note.addPending && !note.aliasPending && !note.removalPending;
  const activeNoteIndex = note.notes.findIndex(({ id }) => id === note.slot);
  const activeNote = showTrash ? undefined : note.notes[activeNoteIndex];
  const showTabMenu = Boolean(note.open && tabMenu && tabActionsReady && note.notes.some((entry) => entry.id === tabMenu.id));
  const otherTroubledNotes = note.notes.filter(({ id }) => id !== note.slot && note.troubledSlots.has(id));
  const hasFeedback = note.conflict || note.saveFailed || note.draftBackupFailed || note.appendFailed || loadFailed || note.listFailed
    || note.addFailed || aliasFailed || note.removalError || note.orphanDrafts.length > 0 || otherTroubledNotes.length > 0;
  const apple = usesAppleKeyboard();
  const dockTop = anchorPosition?.top ?? panelGap;
  const detachedTop = dockTop + dockSnapDistance + 1;
  const docked = floatingPosition?.top == null;
  const previewLabel = t(previewing ? "globalNote.edit" : "globalNote.preview");
  const shortcut = formatCommandShortcut(GLOBAL_NOTE_SHORTCUT, apple);
  const canSaveDraft = note.notes.length < globalNoteCreateLimit;
  const recoveryPending = note.addPending || note.removalPending;

  function nameFor(entry?: GlobalNoteEntry, fallback = 1) {
    return entry?.alias ?? (entry ? t("globalNote.page", { number: entry.number ?? fallback }) : t("globalNote.title"));
  }

  async function saveDraft(id: GlobalNoteId) {
    if (await note.recoverDraft(id)) {
      setShowTrash(false);
      panel.current?.focus({ preventScroll: true });
    }
  }

  async function copyDraft(markdown: string) {
    try { await navigator.clipboard.writeText(markdown); setCopyStatus("copied"); }
    catch { setCopyStatus("failed"); }
  }

  useLayoutEffect(() => {
    if (!renamingId) return;
    aliasInput.current?.focus({ preventScroll: true });
    aliasInput.current?.select();
  }, [renamingId]);

  useLayoutEffect(() => {
    if (note.open && note.undo && focusAfterDeletion.current) {
      focusAfterDeletion.current = false;
      const selectedTab = panel.current?.querySelector<HTMLButtonElement>('button[role="tab"][aria-selected="true"]');
      (selectedTab ?? document.getElementById(moreId))?.focus({ preventScroll: true });
    }
  }, [moreId, note.open, note.undo]);

  useLayoutEffect(() => {
    if (note.open) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      panel.current?.focus({ preventScroll: true });
    } else if (returnFocus.current) {
      const previous = returnFocus.current;
      returnFocus.current = null;
      if (previous !== document.body && previous.isConnected) previous.focus({ preventScroll: true });
      if (document.activeElement === document.body) document.getElementById(triggerId)?.focus({ preventScroll: true });
    }
  }, [note.open, triggerId]);

  useLayoutEffect(() => {
    if (!note.open) return;
    const trigger = document.getElementById(triggerId);
    const anchor = trigger?.closest(".runtime-actions") ?? trigger;
    if (!anchor) return;
    const place = () => {
      const { bottom, right } = anchor.getBoundingClientRect();
      const scale = appUiScale();
      const top = bottom / scale + panelGap;
      const edge = Math.max(panelGap, right ? (window.innerWidth - right) / scale : panelGap);
      setAnchorPosition((current) => current?.top === top && current.right === edge ? current : { top, right: edge });
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    const topbar = anchor.closest(".topbar");
    observer?.observe(anchor);
    if (topbar) observer?.observe(topbar);
    window.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [note.open, triggerId]);

  useEffect(() => {
    if (!note.open || !ready || previewing || showTrash) return;
    const textarea = editor.current;
    if (!textarea) return;
    const appended = (lastAppendCount.current.get(note.slot) ?? 0) !== note.appendCount;
    if (!appended && (!panel.current?.contains(document.activeElement)
      || document.activeElement?.closest("[role='tablist']"))) return;
    textarea.focus({ preventScroll: true });
    if (appended) {
      lastAppendCount.current.set(note.slot, note.appendCount);
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
      textarea.scrollTop = textarea.scrollHeight;
    }
  }, [note.appendCount, note.open, note.slot, previewing, ready, showTrash]);

  useEffect(() => {
    if (note.open && previewing && !showTrash && !document.activeElement?.closest("[role='tablist']")) {
      preview.current?.focus({ preventScroll: true });
    }
  }, [note.open, note.slot, previewing, showTrash]);

  useLayoutEffect(() => {
    if (!note.open || !ready || showTrash) return;
    if (previewing) {
      if (preview.current) preview.current.scrollTop = previewPositions.current.get(note.slot) ?? 0;
      return;
    }
    const position = editorPositions.current.get(note.slot);
    if (editor.current && position) {
      editor.current.setSelectionRange(position.start, position.end, position.direction);
      editor.current.scrollTop = position.top;
    }
  }, [note.open, note.slot, previewing, ready, showTrash]);

  useLayoutEffect(() => {
    if (showTrash) trashTitle.current?.focus({ preventScroll: true });
  }, [showTrash]);

  function rememberEditor(element: HTMLTextAreaElement) {
    editorPositions.current.set(note.slot, { top: element.scrollTop, start: element.selectionStart,
      end: element.selectionEnd, direction: element.selectionDirection });
  }

  function close(restoreFocus = true) {
    const active = document.activeElement;
    if (!restoreFocus) returnFocus.current = null;
    else if (active instanceof HTMLElement && active !== document.body && !panel.current?.contains(active)) returnFocus.current = active;
    if (rename && aliasInput.current) void commitRename(rename.id, aliasInput.current.value);
    setActionsAnchor(undefined);
    setShowTrash(false);
    setCopyStatus(undefined);
    setTabMenu(undefined);
    note.dismiss();
  }

  function togglePreview() {
    if (editor.current && !previewing) rememberEditor(editor.current);
    setPreviewing(!previewing);
  }

  function beginRename(id: GlobalNoteId) {
    if (!tabActionsReady) return;
    const entry = note.notes.find((item) => item.id === id);
    if (!entry) return;
    note.selectSlot(id);
    setRename({ id, value: entry.alias ?? "" });
  }

  function finishRename(id: GlobalNoteId, restore = false) {
    if (restore && document.activeElement === aliasInput.current) {
      document.getElementById(`${panelId}-${id}`)?.focus({ preventScroll: true });
    }
    setRename((current) => current?.id === id ? undefined : current);
  }

  async function commitRename(id: GlobalNoteId, value: string, restore = false) {
    if (finishingAlias.current) return;
    finishingAlias.current = true;
    try {
      const entry = note.notes.find((item) => item.id === id);
      if (entry && (value.trim() === (entry.alias ?? "") || await note.renameNote(id, value))) finishRename(id, restore);
      else setRename((current) => current?.id === id ? { ...current, failed: true } : current);
    } finally {
      finishingAlias.current = false;
    }
  }

  async function undoRemoval(target?: RemovedGlobalNote) {
    if (await note.undoRemoval(target) && !panel.current?.hidden) {
      if (target) setShowTrash(false);
      panel.current?.focus({ preventScroll: true });
    }
  }

  function leaveTrash() {
    setShowTrash(false);
    document.getElementById(moreId)?.focus({ preventScroll: true });
  }

  const wasFullscreen = useRef(false);
  useLayoutEffect(() => {
    // Closing or entering full screen can remove the captured corner before pointerup.
    if (!note.open || fullscreen) resizeDrag.current = null;
    const entered = note.open && fullscreen && !wasFullscreen.current;
    wasFullscreen.current = note.open && fullscreen;
    if (!entered) return;
    const container = panel.current;
    if (!container || container.hidden) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && container.contains(active)) return;
    const target = showTrash
      ? trashTitle.current
      : previewing
        ? preview.current
        : ready
          ? editor.current
          : null;
    (target ?? container).focus({ preventScroll: true });
  }, [fullscreen, note.open, previewing, ready, showTrash]);

  function changeFullscreen(next: boolean) {
    if (!next) document.getElementById(moreId)?.focus({ preventScroll: true });
    setFullscreen(next);
  }

  function togglePinned() {
    setPinned((current) => !current);
  }

  function deleteTab(id: GlobalNoteId, name: string) {
    focusAfterDeletion.current = true;
    void note.removeNote(id, name).then((removed) => { if (!removed) focusAfterDeletion.current = false; });
  }

  const closeFromOutside = useEffectEvent((event: PointerEvent) => {
    const path = event.composedPath();
    const trigger = document.getElementById(triggerId);
    if (!panel.current || path.includes(panel.current) || (trigger && path.includes(trigger))
      || path.some((entry) => entry instanceof Element && entry.classList.contains("global-note-tab-menu"))) return;
    close(false);
  });
  useEffect(() => {
    if (!note.open || fullscreen || pinned) return;
    const handle = (event: PointerEvent) => closeFromOutside(event);
    document.addEventListener("pointerdown", handle, true);
    return () => document.removeEventListener("pointerdown", handle, true);
  }, [note.open, fullscreen, pinned]);

  const runShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || !matchesGlobalNoteShortcut(event, apple) || noteShortcutBlocked()) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type !== "keydown" || event.repeat) return;
    if (note.open) close();
    else note.setOpen(true);
  });
  useEffect(() => {
    const handle = (event: KeyboardEvent) => runShortcut(event);
    const events = ["keydown", "keypress", "keyup"] as const;
    for (const event of events) window.addEventListener(event, handle, true);
    return () => { for (const event of events) window.removeEventListener(event, handle, true); };
  }, []);

  const openFromCommandTap = useEffectEvent(() => {
    if (!note.open && !noteShortcutBlocked()) note.setOpen(true);
  });
  useEffect(() => {
    if (!apple) return;
    let pressedAt: number | undefined;
    let lastTapAt: number | undefined;
    const reset = () => { pressedAt = undefined; lastTapAt = undefined; };
    const handleCommandTap = (event: KeyboardEvent) => {
      const rightCommand = event.key === "Meta" &&
        (event.code === "MetaRight" || event.location === KeyboardEvent.DOM_KEY_LOCATION_RIGHT);
      if (!rightCommand || event.defaultPrevented || event.shiftKey || event.altKey || event.ctrlKey
        || isKeyboardComposing(event)) {
        reset();
        return;
      }
      if (event.type === "keydown") {
        if (!event.repeat && event.metaKey) pressedAt = event.timeStamp;
        return;
      }
      if (pressedAt === undefined || event.metaKey || event.timeStamp - pressedAt > commandTapMaxHoldMs) {
        reset();
        return;
      }
      pressedAt = undefined;
      if (lastTapAt !== undefined && event.timeStamp - lastTapAt <= commandDoubleTapMs) {
        reset();
        openFromCommandTap();
      } else {
        lastTapAt = event.timeStamp;
      }
    };
    window.addEventListener("keydown", handleCommandTap, true);
    window.addEventListener("keyup", handleCommandTap, true);
    window.addEventListener("pointerdown", reset, true);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", handleCommandTap, true);
      window.removeEventListener("keyup", handleCommandTap, true);
      window.removeEventListener("pointerdown", reset, true);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, [apple]);

  function noteRect(element: HTMLElement, scale: number): DialogRect {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left / scale - panelGap, top: rect.top / scale - dockTop,
      width: rect.width / scale, height: rect.height / scale,
    };
  }

  function resize(start: DialogRect, corner: DialogCorner, dx: number, dy: number, scale: number) {
    const bounds = { width: window.innerWidth / scale - 2 * panelGap, height: window.innerHeight / scale - dockTop - panelGap };
    const next = dragDialog(start, dx, dy, corner, bounds, { width: minWidth, height: minHeight });
    // The upper edge can detach from the toolbar or snap back without moving the bottom edge.
    if (corner.startsWith("n") && next.top <= dockSnapDistance) {
      next.height += next.top;
      next.top = 0;
    }
    const drag = resizeDrag.current;
    if (next.width === start.width && next.height === start.height) {
      if (drag?.result) {
        setSize(drag.originalSize);
        setFloatingPosition(drag.originalPosition);
      }
      return;
    }
    if (floatingPosition || next.top !== start.top || (corner.endsWith("e") && next.width !== start.width)) {
      setFloatingPosition({
        top: next.top <= dockSnapDistance ? null : dockTop + next.top,
        right: panelGap + bounds.width - next.left - next.width,
      });
    }
    const dimensions = preferredDialogSize(start, next, bounds, drag ? drag.originalSize : size);
    setSize(dimensions);
    return dimensions;
  }

  function cancelResize(pointerId: number) {
    const drag = resizeDrag.current;
    if (drag?.id !== pointerId) return;
    resizeDrag.current = null;
    if (drag.handle.hasPointerCapture(pointerId)) drag.handle.releasePointerCapture(pointerId);
    setSize(drag.originalSize);
    setFloatingPosition(drag.originalPosition);
  }

  // A pinned note can be dragged while keyboard focus stays in the workspace.
  useEffect(() => {
    if (!note.open || fullscreen) return;
    const cancel = () => {
      if (resizeDrag.current) cancelResize(resizeDrag.current.id);
      if (moveDrag.current) finishMove(moveDrag.current.pointerId, true);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || (!resizeDrag.current && !moveDrag.current) || isKeyboardComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    window.addEventListener("resize", cancel);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("resize", cancel);
      cancel();
    };
  }, [note.open, fullscreen]);

  function moveNote(left: number, attemptedY: number, bounds: DOMRect, scale: number, drag?: NoteDrag) {
    const right = (window.innerWidth - left - bounds.width) / scale;
    const maxRight = (window.innerWidth - bounds.width) / scale - panelGap;
    const maxTop = (window.innerHeight - bounds.height) / scale - panelGap;
    const attemptedTop = attemptedY / scale;
    const snapDistance = drag?.docked ? dockReleaseDistance : dockSnapDistance;
    const shouldDock = attemptedTop <= dockTop + snapDistance;
    let top = attemptedTop;
    if (drag && drag.docked !== shouldDock) {
      // Consume the slack when the note leaves the rail so it doesn't jump the full pull distance.
      top = shouldDock ? dockTop : attemptedTop - dockReleaseSlack;
      drag.offsetY += (attemptedTop - top) * scale;
      drag.docked = shouldDock;
    }
    const next = {
      top: shouldDock ? null : Math.max(detachedTop, Math.min(top, maxTop)),
      right: Math.max(panelGap, Math.min(right, maxRight)),
    };
    setFloatingPosition(current => current?.top === next.top && current.right === next.right ? current : next);
  }

  function finishMove(pointerId: number, cancelled = false) {
    const drag = moveDrag.current;
    if (drag?.pointerId !== pointerId) return;
    moveDrag.current = null;
    if (cancelled) {
      if (drag.handle.hasPointerCapture(pointerId)) drag.handle.releasePointerCapture(pointerId);
      setFloatingPosition(drag.originalPosition);
    }
    setMoving(false);
  }

  return <>
    <IconButton id={triggerId} icon="stickyNote" className="global-note-toggle" label={t("globalNote.title")}
      description={apple ? `${shortcut} · ${t("globalNote.rightCommandTwice")}` : shortcut}
      aria-keyshortcuts={apple ? "Alt+Meta+N" : "Control+Alt+N"} aria-expanded={note.open} aria-controls={panelId}
      onClick={(event) => {
        if (note.open) close();
        else {
          event.currentTarget.focus({ preventScroll: true });
          note.setOpen(true);
        }
      }} />
    {createPortal(<section ref={panel} className="global-note-panel pass-card" id={panelId} aria-label={t("globalNote.title")} hidden={!note.open} tabIndex={-1}
      role={fullscreen ? "dialog" : undefined} aria-modal={fullscreen || undefined} data-fullscreen={fullscreen || undefined}
      data-positioned={Boolean(floatingPosition) || undefined}
      data-docked={docked || undefined}
      style={{ "--note-top": `${floatingPosition?.top ?? dockTop}px`, "--note-detached-top": `${detachedTop}px`,
        "--note-right": `${floatingPosition?.right ?? anchorPosition?.right ?? panelGap}px`,
        "--note-width": size && `${size.width}px`, "--note-height": size && `${size.height}px` } as CSSProperties}
      onKeyDown={(event) => {
        if (event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
        if (note.undo && !note.removalPending && (apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
          && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "z"
          && event.target instanceof HTMLElement && !event.target.closest("input, textarea, [contenteditable]")) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) void undoRemoval();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (showTrash) leaveTrash();
          else if (fullscreen) changeFullscreen(false);
          else if (previewing) togglePreview();
          else close();
        } else if (event.key === "Tab" && fullscreen) {
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button, input, textarea, a[href], [tabindex]"))
            .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled") && !element.closest("[hidden]")
              && element.getClientRects().length > 0);
          const edge = event.shiftKey ? controls[0] : controls.at(-1);
          if (event.target !== edge && event.target !== event.currentTarget) return;
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
      }}>
      <header className="global-note-header" data-moving={moving || undefined}
        tabIndex={0} aria-label={t(fullscreen ? "globalNote.menuExitFullscreen" : "globalNote.move")}
        aria-keyshortcuts="Enter" title={t("globalNote.titleBarFullscreenHint")}
        onDoubleClick={() => changeFullscreen(!fullscreen)}
        onPointerDown={(event) => {
          if (fullscreen || event.button !== 0 || event.isPrimary === false || resizeDrag.current || moveDrag.current || !panel.current) return;
          event.preventDefault();
          const bounds = panel.current.getBoundingClientRect();
          moveDrag.current = {
            pointerId: event.pointerId, handle: event.currentTarget, bounds, scale: appUiScale(), docked,
            offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top, originalPosition: floatingPosition,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
          setMoving(true);
        }}
        onPointerMove={(event) => {
          const move = moveDrag.current;
          if (fullscreen || !move || move.pointerId !== event.pointerId || !panel.current) return;
          moveNote(event.clientX - move.offsetX, event.clientY - move.offsetY, move.bounds, move.scale, move);
        }}
        onPointerUp={(event) => finishMove(event.pointerId)}
        onPointerCancel={(event) => finishMove(event.pointerId, true)}
        onLostPointerCapture={(event) => finishMove(event.pointerId, true)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || isKeyboardComposing(event.nativeEvent)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            if (!event.repeat) changeFullscreen(!fullscreen);
            return;
          }
          if (fullscreen || !panel.current) return;
          const direction = arrowOffsets[event.key];
          if (!direction) return;
          event.preventDefault();
          const bounds = panel.current.getBoundingClientRect();
          const scale = appUiScale();
          const step = 12 * scale;
          moveNote(bounds.left - direction[0] * step, bounds.top + direction[1] * step, bounds, scale);
        }}>
        {fullscreen ? <span>{t("globalNote.title")}</span> : <div className="global-note-clip" aria-hidden="true">
          {docked && <span className="pass-card-strap" />}
          <span className="pass-card-clasp" />
          <span className="pass-card-slot" />
        </div>}
      </header>
      <div className="global-note-page-bar ds-surface" data-trash={showTrash || undefined}>
        {showTrash ? <Button className="global-note-back" variant="ghost" onClick={leaveTrash}>
          <ActionIcon name="chevronLeft" />{t("globalNote.backToNotes")}
        </Button>
        : <div className="global-note-pages" role="tablist" aria-label={t("globalNote.title")}
          onKeyDown={(event) => {
            if (isKeyboardComposing(event.nativeEvent)) return;
            const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='tab']")];
            const current = tabs.findIndex((tab) => tab === event.target);
            if (current < 0) return;
            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
              event.preventDefault();
              if (!tabActionsReady) return;
              const { id, alias } = note.notes[current];
              setTabMenu({ id, name: nameFor({ id, alias, number: note.notes[current].number }, current + 1), origin: tabs[current] });
              return;
            }
            if (event.key === "F2") {
              event.preventDefault();
              beginRename(note.notes[current].id);
              return;
            }
            const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
              : step ? (current + step + tabs.length) % tabs.length : current;
            if (!step && event.key !== "Home" && event.key !== "End") return;
            event.preventDefault();
            tabs[next]?.focus({ preventScroll: true });
            note.selectSlot(note.notes[next].id);
          }}>
          {note.notes.map((entry, index) => {
            const { id, number } = entry;
            const fallback = t("globalNote.page", { number: number ?? index + 1 });
            const name = nameFor(entry, index + 1);
            const editing = renamingId === id && rename !== undefined;
            const needsAttention = note.troubledSlots.has(id);
            return <div key={id} className="global-note-tab" role="presentation" data-renaming={editing || undefined}
              data-accent={((number ?? index + 1) - 1) % 5}>
              <button type="button" role="tab" id={`${panelId}-${id}`} aria-controls={`${panelId}-page`}
                aria-selected={note.slot === id} aria-keyshortcuts="F2 Shift+F10" aria-haspopup="menu" title={name}
                aria-description={needsAttention ? t("globalNote.needsAttention") : undefined}
                tabIndex={note.slot === id && !editing ? 0 : -1} onClick={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  note.selectSlot(id);
                }} onDoubleClick={() => beginRename(id)} onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (tabActionsReady) setTabMenu({ id, name, origin: event.currentTarget });
                }}><span>{name}</span>{needsAttention && <i className="global-note-tab-warning" aria-hidden="true">!</i>}</button>
              {editing && <input ref={aliasInput} className="global-note-alias" aria-label={t("globalNote.name")}
                aria-invalid={rename.failed || undefined} aria-describedby={rename.failed ? `${panelId}-name-error` : undefined}
                placeholder={fallback} maxLength={64} value={rename.value} readOnly={note.aliasPending} spellCheck={false}
                onChange={(event) => setRename({ id, value: event.currentTarget.value })}
                onBlur={(event) => void commitRename(id, event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (isKeyboardComposing(event.nativeEvent)) return;
                  if (event.key !== "Enter" && event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === "Escape") {
                    if (finishingAlias.current) return;
                    finishingAlias.current = true;
                    finishRename(id, true);
                    finishingAlias.current = false;
                  } else void commitRename(id, event.currentTarget.value, true);
                }} />}
            </div>;
          })}
        </div>}
        {!showTrash && note.notes.length < globalNoteCreateLimit && <IconButton className="global-note-add" icon="add"
          label={t("globalNote.add")} floatingTooltip={t("globalNote.add")} disabled={!note.listReady || note.addPending || note.removalPending}
          onClick={() => {
            panel.current?.focus({ preventScroll: true });
            void note.addNote();
          }} />}
        <div className="global-note-actions">
          {!showTrash && ready && <IconButton icon={previewing ? "edit" : "eye"} label={previewLabel}
            floatingTooltip={previewLabel} onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              togglePreview();
            }} />}
          {!fullscreen && <IconButton className="global-note-pin" icon="pin" label={t("globalNote.keepOpen")}
            floatingTooltip={t("globalNote.keepOpen")} aria-pressed={pinned} onClick={togglePinned} />}
          <IconButton id={moreId} icon="more" label={t("globalNote.actions")} floatingTooltip={t("globalNote.actions")}
            aria-haspopup="menu" aria-expanded={Boolean(actionsAnchor)} onKeyDown={(event) => {
              if (event.key !== "ArrowDown" || actionsAnchor) return;
              event.preventDefault();
              setActionsAnchor(event.currentTarget);
            }} onClick={(event) => {
              setActionsAnchor(actionsAnchor ? undefined : event.currentTarget);
            }} />
        </div>
      </div>
      {showTrash ? <div className="global-note-trash ds-surface" aria-labelledby={`${panelId}-trash-title`} role="region">
        <h2 id={`${panelId}-trash-title`} ref={trashTitle} tabIndex={-1}>{t("globalNote.recentlyDeleted")}</h2>
        {note.trashFailed ? <div className="global-note-trash-state">
          <p role="status">{t("globalNote.trashLoadFailed")}</p>
          <Button size="small" onClick={() => void note.retryTrash()}>{t("globalNote.retryTrash")}</Button>
        </div> : note.trashPending ? <div className="global-note-trash-state">
          <p role="status">{t("globalNote.trashLoading")}</p>
        </div> : !note.trash.length && <div className="global-note-trash-state">
          <ActionIcon name="trash" />
          <p>{t("globalNote.emptyTrash")}</p>
        </div>}
        {note.trash.length > 0 && <ul className="global-note-trash-list" role="list">
          {note.trash.map((entry) => {
            const name = nameFor(entry);
            return <li key={entry.undoToken}>
              <span className="global-note-trash-icon"><ActionIcon name="stickyNote" /></span>
              <div className="global-note-trash-info">
                <span>{name}</span>
                <time dateTime={entry.removedAt}>{formatDate(entry.removedAt, "local", { dateStyle: "medium", timeStyle: "short" })}</time>
              </div>
              <Button size="small" disabled={note.removalPending} aria-label={t("globalNote.restoreNamed", { name })}
                onClick={() => void undoRemoval(entry)}>{t("globalNote.restore")}</Button>
            </li>;
          })}
        </ul>}
      </div> : <div className="global-note-page" id={`${panelId}-page`} role={note.notes.length ? "tabpanel" : undefined}
        aria-labelledby={note.notes.length ? `${panelId}-${note.slot}` : undefined}>
        {note.markdown !== undefined ? <textarea key={note.slot} ref={editor} className="global-note-editor" hidden={previewing}
          aria-label={t("globalNote.editor")} placeholder={t("globalNote.placeholder")} spellCheck={false} wrap="soft" readOnly={note.removalPending}
          value={note.markdown} onChange={(event) => { rememberEditor(event.currentTarget); note.change(event.currentTarget.value); }}
          onScroll={(event) => { if (!previewing) rememberEditor(event.currentTarget); }} onSelect={(event) => rememberEditor(event.currentTarget)}
          onBlur={(event) => { rememberEditor(event.currentTarget); void note.persist(); }} />
          : <div className="global-note-loading" role="status">
            {t(note.notes.length === 0 ? "globalNote.emptyList" : loadFailed ? "globalNote.loadFailed" : "globalNote.loading")}
          </div>}
        {previewing && note.markdown !== undefined &&
          <div key={`preview-${note.slot}`} ref={preview} className="global-note-preview" role="region" aria-label={t("globalNote.markdownPreview")} tabIndex={0}
            onScroll={(event) => previewPositions.current.set(note.slot, event.currentTarget.scrollTop)}>
            {note.markdown.trim()
              ? <NoteMarkdown text={note.markdown} onCopy={copyCode} allowRemoteImages={false} headingPrefix={`${panelId}-${note.slot}-heading-`} />
              : <p className="global-note-loading">{t("globalNote.emptyPreview")}</p>}
          </div>}
      </div>}
      <div className="global-note-feedback-list ds-surface" hidden={!hasFeedback}>
        {note.removalError && <div className="global-note-feedback"><span role="alert">
          {t(note.removalError === "remove" ? "globalNote.removeFailed" : "globalNote.undoFailed")}
        </span></div>}
        {note.listFailed && <div className="global-note-feedback">
          <span role="alert">{t("globalNote.listFailed")}</span>
          <Button type="button" size="small" onClick={() => void note.retryList()}>{t("globalNote.retry")}</Button>
        </div>}
        {note.addFailed && <div className="global-note-feedback"><span role="alert">{t("globalNote.addFailed")}</span></div>}
        {aliasFailed && <div className="global-note-feedback"><span role="alert" id={`${panelId}-name-error`}>{t("globalNote.renameFailed")}</span>
          <Button size="small" onClick={() => aliasInput.current?.focus()}>{t("globalNote.retry")}</Button></div>}
        {otherTroubledNotes.map((entry) => <div key={entry.id} className="global-note-feedback">
          <span role="status">{t("globalNote.namedNeedsAttention", { name: nameFor(entry) })}</span>
          <Button size="small" onClick={() => { setShowTrash(false); note.selectSlot(entry.id); }}>
            {t("globalNote.reviewNamed", { name: nameFor(entry) })}</Button>
        </div>)}
        {note.orphanDrafts.map(({ id, entry, markdown, durable }) => <div key={id} className="global-note-feedback">
          <span role="alert">{t(durable ? "globalNote.deletedDraft" : "globalNote.deletedUnstoredDraft", { name: nameFor(entry) })}</span>
          <div className="global-note-resolve"><DraftRecoveryActions canSave={canSaveDraft} disabled={recoveryPending}
            onSave={() => void saveDraft(id)} onCopy={() => void copyDraft(markdown)} /></div>
        </div>)}
        {copyStatus && hasFeedback && <div className="global-note-feedback" role="status">
          {t(copyStatus === "copied" ? "globalNote.draftCopied" : "globalNote.draftCopyFailed")}
        </div>}
        {note.conflict && <div className="global-note-feedback">
          <p role="status">{t("globalNote.conflict")}</p>
          <div className="global-note-resolve">
            <Button type="button" size="small" onClick={() => note.resolveConflict(true)}>{t("globalNote.keepBoth")}</Button>
            <Button type="button" variant="ghost" size="small" onClick={() => note.resolveConflict(false)}>{t("globalNote.useSynced")}</Button>
            {note.draft && <DraftRecoveryActions canSave={canSaveDraft} disabled={recoveryPending}
              onSave={() => void saveDraft(note.slot)} onCopy={() => void copyDraft(note.draft?.markdown ?? "")} />}
          </div>
        </div>}
        {(note.saveFailed || note.draftBackupFailed) && <div className="global-note-feedback">
          <span role="alert">{t(note.draftBackupFailed ? "globalNote.draftBackupFailed" : "globalNote.saveFailed")}</span>
          <div className="global-note-resolve">
            <Button type="button" size="small" onClick={() => void note.persist()}>{t("globalNote.retry")}</Button>
            {note.draft && !note.conflict && <DraftRecoveryActions canSave={canSaveDraft} disabled={recoveryPending}
              onSave={() => void saveDraft(note.slot)} onCopy={() => void copyDraft(note.draft?.markdown ?? "")} />}
          </div>
        </div>}
        {(note.appendFailed || loadFailed) && <div className="global-note-feedback">
          {note.appendFailed && <span role="status">{t("globalNote.appendFailed")}</span>}
          <Button type="button" size="small" onClick={() => {
            if (note.appendFailed) void note.flushAppend();
            else void note.refetch();
          }}>{t("globalNote.retry")}</Button>
        </div>}
      </div>
      <span className="visually-hidden" role="status">{note.undo && t("globalNote.removed", { name: note.undo.name })}</span>
      {note.saving && <footer className="global-note-footer pass-card-footer ds-surface">
        <span role="status">{t("globalNote.saving")}</span>
      </footer>}
      {!fullscreen && <ResizeCorners label={t("globalNote.resize")} hint={t("globalNote.resizeHint")}
        onDoubleClick={() => changeFullscreen(true)}
        onPointerDown={(event) => {
          if (event.button !== 0 || event.isPrimary === false || resizeDrag.current || moveDrag.current || !panel.current) return;
          event.preventDefault();
          const scale = appUiScale();
          resizeDrag.current = {
            id: event.pointerId, handle: event.currentTarget, x: event.clientX, y: event.clientY,
            scale, start: noteRect(panel.current, scale),
            corner: event.currentTarget.dataset.resizeCorner as DialogCorner, originalSize: size, originalPosition: floatingPosition,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const drag = resizeDrag.current;
          if (drag?.id !== event.pointerId || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          drag.result = resize(drag.start, drag.corner, (event.clientX - drag.x) / drag.scale,
            (event.clientY - drag.y) / drag.scale, drag.scale);
        }}
        onPointerUp={(event) => {
          const drag = resizeDrag.current;
          if (drag?.id !== event.pointerId) return;
          resizeDrag.current = null;
          if (drag.result) saveDialogSize("global-note", drag.result);
        }}
        onPointerCancel={(event) => cancelResize(event.pointerId)}
        onLostPointerCapture={(event) => cancelResize(event.pointerId)}
        onKeyDown={(event) => {
          const direction = arrowOffsets[event.key];
          if (!direction || !panel.current || resizeDrag.current) return;
          event.preventDefault();
          const scale = appUiScale();
          const next = resize(noteRect(panel.current, scale), "sw", -direction[0] * 24, direction[1] * 24, scale);
          if (next) saveDialogSize("global-note", next);
        }} />}
    </section>, document.body)}
    {tabMenu && showTabMenu && <SchemaObjectMenu
      className="global-note-tab-menu" anchor={tabMenu.origin} align="start" name={tabMenu.name} showName={false}
      onClose={(restoreFocus) => {
        if (restoreFocus) tabMenu.origin.focus({ preventScroll: true });
        setTabMenu(undefined);
      }} actions={[
        { label: t("globalNote.rename"), run: () => beginRename(tabMenu.id) },
        { label: t("globalNote.remove"), danger: true, separatorBefore: true, run: () => deleteTab(tabMenu.id, tabMenu.name) },
      ]} />}
    {note.open && actionsAnchor && <SchemaObjectMenu className="global-note-tab-menu global-note-actions-menu"
      anchor={actionsAnchor} name={t("globalNote.title")} showName={false}
      onClose={(restore) => { if (restore) actionsAnchor.focus({ preventScroll: true }); setActionsAnchor(undefined); }}
      actions={[
        ...(!fullscreen ? [
          { label: t("globalNote.keepOpen"), leading: <ActionIcon name="pin" />, checkbox: true, checked: pinned, run: togglePinned },
        ] : []),
        { label: t(fullscreen ? "globalNote.menuExitFullscreen" : "globalNote.menuEnterFullscreen"),
          leading: <ActionIcon name={fullscreen ? "collapse" : "expand"} />, run: () => changeFullscreen(!fullscreen) },
        { label: t("globalNote.menuCollapse"), leading: <ActionIcon name="close" />, run: () => close() },
        ...(activeNote ? [
          { label: t("globalNote.rename"), leading: <ActionIcon name="edit" />,
            separatorBefore: true, disabled: !tabActionsReady, run: () => beginRename(activeNote.id) },
        ] : []),
        { label: t("globalNote.recentlyDeleted"), leading: <ActionIcon name="history" />,
          separatorBefore: !activeNote, disabled: showTrash, run: () => setShowTrash(true) },
        ...(activeNote ? [
          { label: t("globalNote.remove"), leading: <ActionIcon name="trash" />, danger: true, separatorBefore: true, disabled: !tabActionsReady,
            run: () => deleteTab(activeNote.id, nameFor(activeNote, activeNoteIndex + 1)) },
        ] : []),
      ]} />}
    {note.selection && <SchemaObjectMenu name={t("globalNote.selectionActions")} showName={false}
      x={note.selection.x} y={note.selection.y} origin={note.selection.origin} onClose={() => note.setSelection(undefined)}
      actions={[
        { label: t("docs.saveReply"), run: () => { if (note.selection) window.dispatchEvent(new CustomEvent("nodalstudio:save-reply", { detail: note.selection.text })); } },
        { label: t("globalNote.appendSelection"), run: () => { if (note.selection) note.append(note.selection.text); } },
      ]} />}
  </>;
}
