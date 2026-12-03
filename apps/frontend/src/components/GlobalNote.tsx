import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Button } from "../design-system/Button";
import { useI18n } from "../i18n";
import type { ConnectionFolderStatus } from "../platform/types";
import { IconButton } from "./IconButton";
import { SchemaObjectMenu } from "./SchemaObjectMenu";
import { MarkdownContent } from "./code-view/CodeMarkdownPreview";
import { formatCommandShortcut, GLOBAL_NOTE_SHORTCUT, matchesGlobalNoteShortcut, usesAppleKeyboard } from "./command-shortcuts";
import { appUiScale } from "./popup-layout";
import type { useGlobalNote } from "./use-global-note";
import "./global-note.css";

const panelGap = 8;
const minWidth = 300;
const minHeight = 220;
const resizeKeys: Record<string, [number, number]> = {
  ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

function copyCode(text: string) {
  void navigator.clipboard?.writeText(text).catch(() => {});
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
  const drag = useRef<{ x: number; y: number; width: number; height: number; scale: number }>(null);
  const lastAppendCount = useRef(0);
  const { fullscreen, setFullscreen } = note;
  const [previewing, setPreviewing] = useState(false);
  const [position, setPosition] = useState<{ top: number; right: number }>();
  const [size, setSize] = useState<{ width: number; height: number }>();
  const ready = note.markdown !== undefined;
  const loadFailed = note.isError && !ready;
  const hasFeedback = note.conflict || note.saveFailed || note.appendFailed || loadFailed;
  const apple = usesAppleKeyboard();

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
      setPosition((current) => current?.top === top && current.right === edge ? current : { top, right: edge });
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

  function close() {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !panel.current?.contains(active)) returnFocus.current = active;
    setPreviewing(false);
    note.dismiss();
  }

  const runShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || !matchesGlobalNoteShortcut(event, apple)
      || document.querySelector("dialog[open], [aria-modal='true']:not(.global-note-panel)")) return;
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

  function resize(width: number, height: number, scale: number) {
    if (!position) return;
    const availableWidth = Math.max(0, window.innerWidth / scale - position.right - panelGap);
    const availableHeight = Math.max(0, window.innerHeight / scale - position.top - panelGap);
    setSize({
      width: Math.min(availableWidth, Math.max(minWidth, Math.round(width))),
      height: Math.min(availableHeight, Math.max(minHeight, Math.round(height))),
    });
  }

  const syncEnabled = Boolean(syncStatus?.folder && syncStatus.scope?.globalNote);
  const syncLabel = !syncEnabled ? "globalNote.localOnly"
    : offline || syncStatus?.paused ? "globalNote.syncPaused"
    : syncStatus?.problem || syncStatus?.pendingId ? "globalNote.syncNeedsAttention" : "globalNote.syncEnabled";

  return <>
    <IconButton id={triggerId} icon="stickyNote" className="global-note-toggle" label={t("globalNote.title")}
      description={formatCommandShortcut(GLOBAL_NOTE_SHORTCUT, apple)}
      aria-keyshortcuts={apple ? "Alt+Meta+N" : "Control+Alt+N"} aria-expanded={note.open} aria-controls={panelId}
      onClick={(event) => {
        if (note.open) close();
        else {
          event.currentTarget.focus({ preventScroll: true });
          note.setOpen(true);
        }
      }} />
    {createPortal(<section ref={panel} className="global-note-panel" id={panelId} aria-labelledby={titleId} hidden={!note.open} tabIndex={-1}
      role={fullscreen ? "dialog" : undefined} aria-modal={fullscreen || undefined} data-fullscreen={fullscreen || undefined}
      style={{ "--note-top": `${position?.top ?? panelGap}px`, "--note-right": `${position?.right ?? panelGap}px`,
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
      <header className="global-note-header">
        <h2 id={titleId}>{t("globalNote.title")}</h2>
        <div className="global-note-actions ds-surface">
          {ready && <Button size="small" variant="ghost" onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setPreviewing(!previewing);
          }}>
            {t(previewing ? "globalNote.edit" : "globalNote.preview")}
          </Button>}
          <IconButton icon={fullscreen ? "collapse" : "expand"}
            label={t(fullscreen ? "globalNote.exitFullscreen" : "globalNote.enterFullscreen")}
            floatingTooltip={t(fullscreen ? "globalNote.exitFullscreen" : "globalNote.enterFullscreen")}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              setFullscreen(!fullscreen);
            }} />
          <IconButton icon="close" label={t("globalNote.collapse")} floatingTooltip={t("globalNote.collapse")} onClick={close} />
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
      <footer className="global-note-footer">
        <button type="button" className="global-note-sync" title={t("globalNote.openSyncSettings")} onClick={onOpenSync}>{t(syncLabel)}</button>
        {note.saving && <span role="status">{t("globalNote.saving")}</span>}
      </footer>
      {!fullscreen && <button type="button" className="global-note-resize" aria-label={t("globalNote.resize")} title={t("globalNote.resizeHint")}
        aria-description={t("globalNote.resizeHint")}
        onPointerDown={(event) => {
          if (event.button !== 0 || !panel.current) return;
          event.preventDefault();
          const { width, height } = panel.current.getBoundingClientRect();
          const scale = appUiScale();
          drag.current = { x: event.clientX, y: event.clientY, width: width / scale, height: height / scale, scale };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          resize(start.width + (start.x - event.clientX) / start.scale,
            start.height + (event.clientY - start.y) / start.scale, start.scale);
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onKeyDown={(event) => {
          const direction = resizeKeys[event.key];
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
