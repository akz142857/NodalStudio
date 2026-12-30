import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { EditorView } from "@codemirror/view";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { appUiScale } from "../popup-layout";

export interface DocumentSelection {
  text: string;
  line?: number;
  endLine?: number;
  range?: { from: number; to: number };
}

type Picked = { selection: DocumentSelection; anchor?: Range; top: number; bottom: number; center: number; boundary: DOMRect };

export function SelectionAgent({ main, editor, read, ask, review }: {
  main: RefObject<HTMLElement | null>;
  editor: { current?: EditorView };
  read: () => DocumentSelection | undefined;
  review: (kind: "compare" | "task", selection: DocumentSelection) => void;
  ask: (selection: DocumentSelection, anchor?: Range) => void;
}) {
  const { t } = useI18n();
  const [picked, setPicked] = useState<Picked>();
  const button = useRef<HTMLDivElement>(null);

  const capture = useEffectEvent(() => {
    const selection = read();
    if (!selection?.text.trim()) return;
    const view = editor.current;
    const frame = view?.scrollDOM ?? main.current?.querySelector(".docs-preview");
    if (!frame) return;
    const boundary = frame.getBoundingClientRect();
    const native = window.getSelection();
    const anchor = !view && native?.rangeCount ? native.getRangeAt(0).cloneRange() : undefined;
    const rects = anchor ? Array.from(anchor.getClientRects()).filter(r => r.width && r.height) : [];
    const first = rects[0] ?? (selection.range && view?.coordsAtPos(selection.range.from, 1));
    const last = rects.at(-1) ?? (selection.range && view?.coordsAtPos(selection.range.to, -1));
    if (!first || !last || last.bottom < boundary.top || first.top > boundary.bottom) return;
    const right = Math.abs(first.top - last.top) < 2 ? last.right : first.right;
    setPicked({ selection, anchor, boundary, top: first.top, bottom: last.bottom, center: (first.left + right) / 2 });
  });

  useEffect(() => {
    const area = main.current;
    if (!area) return;
    let frame = 0;
    const dismiss = () => {
      cancelAnimationFrame(frame);
      setPicked(undefined);
    };
    const down = (event: MouseEvent) => {
      if (!button.current?.contains(event.target as Node)) dismiss();
    };
    const selectionChanged = () => {
      if (button.current && !editor.current && window.getSelection()?.isCollapsed) dismiss();
    };
    const up = (event: MouseEvent) => {
      const target = event.target;
      if (event.button !== 0 || event.ctrlKey || !(target instanceof Element) ||
          !target.closest(".docs-preview, .cm-content") || target.closest(".docs-inline-host, input, textarea")) return;
      // Let the browser and CodeMirror finish the drag or double-click selection.
      frame = requestAnimationFrame(capture);
    };
    area.addEventListener("mouseup", up, true);
    document.addEventListener("mousedown", down, true);
    document.addEventListener("selectionchange", selectionChanged);
    document.addEventListener("keydown", dismiss, true);
    document.addEventListener("scroll", dismiss, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    return () => {
      cancelAnimationFrame(frame);
      area.removeEventListener("mouseup", up, true);
      document.removeEventListener("mousedown", down, true);
      document.removeEventListener("selectionchange", selectionChanged);
      document.removeEventListener("keydown", dismiss, true);
      document.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, [main, editor]);

  useLayoutEffect(() => {
    const node = button.current;
    if (!node || !picked || !main.current) return;
    const { boundary, top, bottom, center } = picked;
    const origin = main.current.getBoundingClientRect();
    const { width, height } = node.getBoundingClientRect();
    const scale = appUiScale();
    const gap = 6 * scale;
    const x = Math.max(boundary.left + gap, Math.min(center - width / 2, boundary.right - width - gap));
    const y = top - height - gap >= boundary.top ? top - height - gap : Math.min(bottom + gap, boundary.bottom - height - gap);
    node.style.left = (x - origin.left) / scale + "px";
    node.style.top = (y - origin.top) / scale + "px";
  }, [picked, main]);

  if (!picked) return null;
  const act = (kind: "compare" | "task" | "ask") => {
    setPicked(undefined);
    const current = read();
    if (current?.text !== picked.selection.text || current.range?.from !== picked.selection.range?.from) return;
    if (kind === "ask") ask(picked.selection, picked.anchor);
    else review(kind, picked.selection);
  };
  return <div className="docs-selection-tools" ref={button} onMouseDown={event => event.preventDefault()}>
    <Button size="small" variant="ghost" tabIndex={-1} onClick={() => act("compare")}>
      <ActionIcon name="search" />{t("docs.compareSelection")}
    </Button>
    <Button size="small" variant="ghost" tabIndex={-1} onClick={() => act("task")}>
      <ActionIcon name="check" />{t("docs.taskSelection")}
    </Button>
    <Button className="docs-selection-agent" size="small" variant="ghost" tabIndex={-1} onClick={() => act("ask")}>
      <ActionIcon name="agent" />{t("docs.inline.askSelection")}
    </Button>
  </div>;
}
