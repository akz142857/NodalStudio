import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Button } from "../design-system/Button";
import "../design-system/pass-card.css";
import { useI18n } from "../i18n";
import type { ConnectionFolderStatus } from "../platform/types";
import { IconButton } from "./IconButton";
import { SchemaObjectMenu } from "./SchemaObjectMenu";
import { MarkdownContent } from "./code-view/CodeMarkdownPreview";
import { formatCommandShortcut, GLOBAL_NOTE_SHORTCUT, matchesGlobalNoteShortcut, usesAppleKeyboard } from "./command-shortcuts";
import { appUiScale } from "./popup-layout";
import { hasActiveTerminalComposition } from "./terminal/terminal-input";
import type { useGlobalNote } from "./use-global-note";
import "./global-note.css";

const panelGap = 8;
const dockSnapDistance = 8;
const dockReleaseDistance = 24;
const dockReleaseSlack = dockReleaseDistance - dockSnapDistance;
const minWidth = 300;
const minHeight = 220;
const compactWidth = 360;
const compactHeight = 280;
const commandTapMaxHoldMs = 240;
const commandDoubleTapMs = 350;
const arrowOffsets: Record<string, [number, number]> = {
  ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

type NoteDrag = { pointerId: number; offsetX: number; offsetY: number; docked: boolean };

function copyCode(text: string) {
  void navigator.clipboard?.writeText(text).catch(() => {});
}

function noteShortcutBlocked() {
  return document.querySelector("dialog[open], [aria-modal='true']:not(.global-note-panel)")
    || hasActiveTerminalComposition(document.activeElement);
}

export function GlobalNote({ note, syncStatus, offline, onOpenSync }: {
  note: ReturnType<typeof useGlobalNote>;
  syncStatus?: ConnectionFolderStatus;
  offline: boolean;
  onOpenSync: () => void;
}) {
  const { t } = useI18n();
  const panelId = useId();
  const titleId = useId();
  const triggerId = `${panelId}-toggle`;
  const panel = useRef<HTMLElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const resizeDrag = useRef<{ x: number; y: number; width: number; height: number; scale: number }>(null);
  const moveDrag = useRef<NoteDrag>(null);
  const lastAppendCount = useRef(0);
  const { fullscreen, setFullscreen, previewing, setPreviewing } = note;
  const [floatingOnTop, setFloatingOnTop] = useState(false);
  const [anchorPosition, setAnchorPosition] = useState<{ top: number; right: number }>();
  const [floatingPosition, setFloatingPosition] = useState<{ top: number | null; right: number }>();
  const [moving, setMoving] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [compact, setCompact] = useState(false);
  const ready = note.markdown !== undefined;
  const loadFailed = note.isError && !ready;
  const hasFeedback = note.conflict || note.saveFailed || note.appendFailed || loadFailed;
  const apple = usesAppleKeyboard();
  const dockTop = anchorPosition?.top ?? panelGap;
  const detachedTop = dockTop + dockSnapDistance + 1;
  const docked = floatingPosition?.top == null;
  const previewLabel = t(previewing ? "globalNote.edit" : "globalNote.preview");
  const shortcut = formatCommandShortcut(GLOBAL_NOTE_SHORTCUT, apple);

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
    const surface = panel.current;
    if (!note.open || !surface) return;
    const update = () => {
      const { clientWidth, clientHeight } = surface;
      setCompact(clientWidth > 0 && clientHeight > 0 && (clientWidth < compactWidth || clientHeight < compactHeight));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(surface);
    return () => observer.disconnect();
  }, [note.open, fullscreen]);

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
    if (!note.open || !ready || previewing) return;
    const textarea = editor.current;
    if (!textarea) return;
    const appended = lastAppendCount.current !== note.appendCount;
    if (!appended && !panel.current?.contains(document.activeElement)) return;
    textarea.focus({ preventScroll: true });
    if (appended) {
      lastAppendCount.current = note.appendCount;
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
      textarea.scrollTop = textarea.scrollHeight;
    }
  }, [note.appendCount, note.open, previewing, ready]);

  useEffect(() => {
    if (note.open && previewing) preview.current?.focus({ preventScroll: true });
  }, [note.open, previewing]);

  function close(restoreFocus = true) {
    const active = document.activeElement;
    if (!restoreFocus) returnFocus.current = null;
    else if (active instanceof HTMLElement && active !== document.body && !panel.current?.contains(active)) returnFocus.current = active;
    note.dismiss();
  }

  function togglePreview(event: MouseEvent<HTMLButtonElement>) {
    event.currentTarget.focus({ preventScroll: true });
    setPreviewing((current) => !current);
  }

  const closeFromOutside = useEffectEvent((event: PointerEvent) => {
    const path = event.composedPath();
    const trigger = document.getElementById(triggerId);
    if (!panel.current || path.includes(panel.current) || (trigger && path.includes(trigger))) return;
    close(false);
  });
  useEffect(() => {
    if (!note.open || fullscreen || floatingOnTop) return;
    const handle = (event: PointerEvent) => closeFromOutside(event);
    document.addEventListener("pointerdown", handle, true);
    return () => document.removeEventListener("pointerdown", handle, true);
  }, [note.open, fullscreen, floatingOnTop]);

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
        || event.isComposing || event.keyCode === 229) {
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

  function resize(width: number, height: number, scale: number) {
    if (!panel.current) return;
    const bounds = panel.current.getBoundingClientRect();
    const availableWidth = Math.max(0, bounds.right / scale - panelGap);
    const availableHeight = Math.max(0, (window.innerHeight - bounds.top) / scale - panelGap);
    if (floatingPosition) {
      setFloatingPosition({ top: docked ? null : bounds.top / scale, right: (window.innerWidth - bounds.right) / scale });
    }
    setSize({
      width: Math.min(availableWidth, Math.max(minWidth, Math.round(width))),
      height: Math.min(availableHeight, Math.max(minHeight, Math.round(height))),
    });
  }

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
    setFloatingPosition({
      top: shouldDock ? null : Math.max(detachedTop, Math.min(top, maxTop)),
      right: Math.max(panelGap, Math.min(right, maxRight)),
    });
  }

  function finishMove(pointerId: number) {
    if (moveDrag.current?.pointerId !== pointerId) return;
    moveDrag.current = null;
    setMoving(false);
  }

  const syncEnabled = Boolean(syncStatus?.folder && syncStatus.scope?.globalNote);
  const syncLabel = !syncEnabled ? "globalNote.localOnly"
    : offline || syncStatus?.paused ? "globalNote.syncPaused"
    : syncStatus?.problem || syncStatus?.pendingId ? "globalNote.syncNeedsAttention" : "globalNote.syncEnabled";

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
    {createPortal(<section ref={panel} className="global-note-panel pass-card" id={panelId} aria-labelledby={titleId} hidden={!note.open} tabIndex={-1}
      role={fullscreen ? "dialog" : undefined} aria-modal={fullscreen || undefined} data-fullscreen={fullscreen || undefined}
      data-positioned={Boolean(floatingPosition) || undefined}
      data-docked={docked || undefined}
      style={{ "--note-top": `${floatingPosition?.top ?? dockTop}px`, "--note-detached-top": `${detachedTop}px`,
        "--note-right": `${floatingPosition?.right ?? anchorPosition?.right ?? panelGap}px`,
        "--note-width": size && `${size.width}px`, "--note-height": size && `${size.height}px` } as CSSProperties}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (fullscreen) setFullscreen(false);
          else close();
        } else if (event.key === "Tab" && fullscreen) {
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button, textarea, a[href], [tabindex]"))
            .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled") && !element.closest("[hidden]"));
          const edge = event.shiftKey ? controls[0] : controls.at(-1);
          if (event.target !== edge && event.target !== event.currentTarget) return;
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
      }}>
      <header className="global-note-header" data-moving={moving || undefined}
        tabIndex={fullscreen ? undefined : 0} aria-label={fullscreen ? undefined : t("globalNote.move")}
        onPointerDown={(event) => {
          if (fullscreen || event.button !== 0 || event.isPrimary === false || !panel.current
            || (event.target instanceof Element && event.target.closest(".global-note-actions"))) return;
          event.preventDefault();
          const { left, top } = panel.current.getBoundingClientRect();
          moveDrag.current = { pointerId: event.pointerId, offsetX: event.clientX - left, offsetY: event.clientY - top, docked };
          event.currentTarget.setPointerCapture(event.pointerId);
          setMoving(true);
        }}
        onPointerMove={(event) => {
          const move = moveDrag.current;
          if (fullscreen || !move || move.pointerId !== event.pointerId || !panel.current) return;
          moveNote(event.clientX - move.offsetX, event.clientY - move.offsetY, panel.current.getBoundingClientRect(), appUiScale(), move);
        }}
        onPointerUp={(event) => finishMove(event.pointerId)}
        onPointerCancel={(event) => finishMove(event.pointerId)}
        onLostPointerCapture={(event) => finishMove(event.pointerId)}
        onKeyDown={(event) => {
          if (fullscreen || event.target !== event.currentTarget || event.nativeEvent.isComposing || !panel.current) return;
          const direction = arrowOffsets[event.key];
          if (!direction) return;
          event.preventDefault();
          const bounds = panel.current.getBoundingClientRect();
          const scale = appUiScale();
          const step = 12 * scale;
          moveNote(bounds.left - direction[0] * step, bounds.top + direction[1] * step, bounds, scale);
        }}>
        {!fullscreen && <div className="global-note-clip" aria-hidden="true">
          {docked && <span className="pass-card-strap" />}
          <span className="pass-card-clasp" />
          <span className="pass-card-slot" />
        </div>}
        <div className="pass-card-brand">
          <span className="pass-card-dot" aria-hidden="true" />
          <h2 id={titleId} className="pass-card-title">{t("globalNote.title")}</h2>
        </div>
        <div className="global-note-actions ds-surface">
          {compact && ready && <IconButton icon={previewing ? "edit" : "report"} label={previewLabel}
            floatingTooltip={previewLabel} onClick={togglePreview} />}
          {!fullscreen && <IconButton icon="pin" className="global-note-pin"
            label={t("globalNote.floatOnTop")}
            floatingTooltip={t(floatingOnTop ? "globalNote.stopFloatingOnTop" : "globalNote.floatOnTop")}
            aria-pressed={floatingOnTop}
            onClick={() => setFloatingOnTop((current) => !current)} />}
          <IconButton icon={fullscreen ? "collapse" : "expand"}
            label={t(fullscreen ? "globalNote.exitFullscreen" : "globalNote.enterFullscreen")}
            floatingTooltip={t(fullscreen ? "globalNote.exitFullscreen" : "globalNote.enterFullscreen")}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              setFullscreen(!fullscreen);
            }} />
          <IconButton icon="close" label={t("globalNote.collapse")} floatingTooltip={t("globalNote.collapse")} onClick={() => close()} />
        </div>
      </header>
      {note.markdown !== undefined ? <textarea ref={editor} className="global-note-editor" hidden={previewing}
        aria-label={t("globalNote.editor")} placeholder={t("globalNote.placeholder")} spellCheck={false}
        value={note.markdown} onChange={(event) => note.change(event.currentTarget.value)} onBlur={() => void note.persist()} />
        : <div className="global-note-loading" role="status">{t(loadFailed ? "globalNote.loadFailed" : "globalNote.loading")}</div>}
      {previewing && note.markdown !== undefined &&
        <div ref={preview} className="global-note-preview" role="region" aria-label={t("globalNote.markdownPreview")} tabIndex={0}>
          {note.markdown.trim()
            ? <MarkdownContent text={note.markdown} onCopy={copyCode} allowRemoteImages={false} headingPrefix={`${panelId}-heading-`} />
            : <p className="global-note-loading">{t("globalNote.emptyPreview")}</p>}
        </div>}
      <div className="global-note-feedback-list ds-surface" hidden={!hasFeedback}>
        {note.conflict && <div className="global-note-feedback">
          <p role="status">{t("globalNote.conflict")}</p>
          <div className="global-note-resolve">
            <Button type="button" size="small" onClick={() => note.resolveConflict(true)}>{t("globalNote.keepBoth")}</Button>
            <Button type="button" variant="ghost" size="small" onClick={() => note.resolveConflict(false)}>{t("globalNote.useSynced")}</Button>
          </div>
        </div>}
        {note.saveFailed && <div className="global-note-feedback">
          <span role="alert">{t("globalNote.saveFailed")}</span>
          <Button type="button" size="small" onClick={() => void note.persist()}>{t("globalNote.retry")}</Button>
        </div>}
        {(note.appendFailed || loadFailed) && <div className="global-note-feedback">
          {note.appendFailed && <span role="status">{t("globalNote.appendFailed")}</span>}
          <Button type="button" size="small" onClick={() => {
            if (note.appendFailed) void note.flushAppend();
            else void note.refetch();
          }}>{t("globalNote.retry")}</Button>
        </div>}
      </div>
      {(!compact || note.saving) && <footer className="global-note-footer pass-card-footer ds-surface" data-compact={compact || undefined}>
        {!compact && !fullscreen && <span className="pass-card-barcode" aria-hidden="true" />}
        <div className="global-note-status">
          {note.saving && <span role="status">{t("globalNote.saving")}</span>}
          {!compact && <Button size="small" title={t("globalNote.openSyncSettings")} onClick={onOpenSync}>{t(syncLabel)}</Button>}
        </div>
        {!compact && ready && <Button size="small" variant="primary" onClick={togglePreview}>{previewLabel}</Button>}
      </footer>}
      {!fullscreen && <button type="button" className="global-note-resize" aria-label={t("globalNote.resize")} title={t("globalNote.resizeHint")}
        aria-description={t("globalNote.resizeHint")}
        onPointerDown={(event) => {
          if (event.button !== 0 || !panel.current) return;
          event.preventDefault();
          const { width, height } = panel.current.getBoundingClientRect();
          const scale = appUiScale();
          resizeDrag.current = { x: event.clientX, y: event.clientY, width: width / scale, height: height / scale, scale };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const start = resizeDrag.current;
          if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          resize(start.width + (start.x - event.clientX) / start.scale,
            start.height + (event.clientY - start.y) / start.scale, start.scale);
        }}
        onLostPointerCapture={() => { resizeDrag.current = null; }}
        onKeyDown={(event) => {
          const direction = arrowOffsets[event.key];
          if (!direction || !panel.current) return;
          event.preventDefault();
          const { width, height } = panel.current.getBoundingClientRect();
          const scale = appUiScale();
          resize(width / scale + direction[0] * 24, height / scale + direction[1] * 24, scale);
        }} />}
    </section>, document.body)}
    {note.selection && <SchemaObjectMenu name={t("globalNote.selectionActions")} showName={false}
      x={note.selection.x} y={note.selection.y} origin={note.selection.origin} onClose={() => note.setSelection(undefined)}
      actions={[
        { label: t("globalNote.appendSelection"), run: () => { if (note.selection) note.append(note.selection.text); } },
      ]} />}
  </>;
}
