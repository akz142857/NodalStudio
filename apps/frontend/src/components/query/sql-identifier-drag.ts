import { closeCompletion } from "@codemirror/autocomplete";
import { isolateHistory } from "@codemirror/commands";
import { EditorView, ViewPlugin } from "@codemirror/view";
import type { DatabaseSnapshot } from "../../platform";
import { quoteIdentifier } from "./query-format";

const identifierTypePrefix = "application/x-nodalstudio-sql-identifier;source=";
const identifierType = (sourceId: string) => identifierTypePrefix + encodeURIComponent(sourceId).toLowerCase();

interface PointerDropTarget {
  view: EditorView;
  canAccept(sourceId: string): boolean;
  closeSuggestions(): void;
  move(point: { x: number; y: number }): void;
  drop(point: { x: number; y: number }, name: string): void;
  clear(): void;
}

const pointerDropTargets = new Set<PointerDropTarget>();

function positionDragImage(image: HTMLDivElement, doc: Document, x: number, y: number) {
  const maxX = Math.max(0, doc.documentElement.clientWidth - image.offsetWidth);
  const maxY = Math.max(0, doc.documentElement.clientHeight - image.offsetHeight);
  image.style.left = `${Math.max(0, Math.min(x, maxX))}px`;
  image.style.top = `${Math.max(0, Math.min(y, maxY))}px`;
}

function findPointerDropTarget(doc: Document, point: { x: number; y: number }, sourceId: string): PointerDropTarget | undefined {
  const hit = typeof doc.elementFromPoint === "function" ? doc.elementFromPoint(point.x, point.y) : null;
  for (const target of pointerDropTargets) {
    if (!target.view.dom.isConnected || !target.canAccept(sourceId)) continue;
    if (hit) {
      if (target.view.dom.contains(hit)) return target;
      continue;
    }
    const rect = target.view.dom.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0
      && point.x >= rect.left && point.x <= rect.right
      && point.y >= rect.top && point.y <= rect.bottom) {
      return target;
    }
  }
  return undefined;
}

/**
 * Pointer-based drag for SQL identifiers so dragging columns into the SQL editor
 * keeps working on macOS when Tauri's native file-drop handler is enabled.
 */
export function startSqlIdentifierPointerDrag(
  event: PointerEvent,
  sourceId: string,
  name: string,
  onDragStateChange: (dragging: boolean) => void,
) {
  if (event.button !== 0 || event.pointerType === "touch" || !(event.currentTarget instanceof HTMLElement)) {
    return () => {};
  }
  const doc = event.currentTarget.ownerDocument;
  const view = doc.defaultView ?? window;
  const pointerId = event.pointerId;
  const start = { x: event.clientX, y: event.clientY };
  let dragging = false;
  let image: HTMLDivElement | undefined;
  let hovered: PointerDropTarget | undefined;

  const stop = (commitPoint?: { x: number; y: number }) => {
    doc.removeEventListener("pointermove", onMove, true);
    doc.removeEventListener("pointerup", onUp, true);
    doc.removeEventListener("pointercancel", onCancel, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    view.removeEventListener("blur", onCancel);
    image?.remove();
    image = undefined;
    const dropTarget = commitPoint ? (findPointerDropTarget(doc, commitPoint, sourceId) ?? hovered) : undefined;
    hovered?.clear();
    hovered = undefined;
    if (dragging) {
      dragging = false;
      onDragStateChange(false);
      if (dropTarget && commitPoint) dropTarget.drop(commitPoint, name);
    }
  };

  const onMove = (moveEvent: PointerEvent) => {
    if (moveEvent.pointerId !== pointerId) return;
    const point = { x: moveEvent.clientX, y: moveEvent.clientY };
    if (!dragging) {
      if (Math.hypot(point.x - start.x, point.y - start.y) < 4) return;
      dragging = true;
      onDragStateChange(true);
      for (const target of pointerDropTargets) {
        if (target.canAccept(sourceId)) target.closeSuggestions();
      }
      image = doc.createElement("div");
      image.className = "database-identifier-drag-image";
      image.textContent = name;
      doc.body.append(image);
    }
    moveEvent.preventDefault();
    if (image) positionDragImage(image, doc, point.x + 10, point.y + 10);
    const next = findPointerDropTarget(doc, point, sourceId);
    if (hovered && hovered !== next) hovered.clear();
    hovered = next;
    hovered?.move(point);
  };

  const onUp = (upEvent: PointerEvent) => {
    if (upEvent.pointerId !== pointerId) return;
    stop(dragging ? { x: upEvent.clientX, y: upEvent.clientY } : undefined);
  };

  const onCancel = () => stop();

  const onKeyDown = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key === "Escape") {
      keyEvent.preventDefault();
      stop();
    }
  };

  doc.addEventListener("pointermove", onMove, true);
  doc.addEventListener("pointerup", onUp, true);
  doc.addEventListener("pointercancel", onCancel, true);
  doc.addEventListener("keydown", onKeyDown, true);
  view.addEventListener("blur", onCancel);
  return () => stop();
}

export function startSqlIdentifierDrag(event: DragEvent, sourceId: string, name: string) {
  const transfer = event.dataTransfer;
  if (!transfer) return;
  transfer.effectAllowed = "copy";
  transfer.setData(identifierType(sourceId), JSON.stringify({ sourceId, name }));
  if (!transfer.setDragImage || !(event.target instanceof HTMLElement)) return;

  const doc = event.target.ownerDocument;
  const image = doc.createElement("div");
  image.className = "database-identifier-drag-image";
  image.textContent = name;
  doc.body.append(image);
  image.style.left = `${Math.max(0, Math.min(event.clientX, doc.documentElement.clientWidth - image.offsetWidth))}px`;
  image.style.top = `${Math.max(0, Math.min(event.clientY, doc.documentElement.clientHeight - image.offsetHeight))}px`;
  transfer.setDragImage(image, 0, 0);
  requestAnimationFrame(() => image.remove());
}

function draggedIdentifier(transfer: DataTransfer, sourceId: string) {
  try {
    const value: unknown = JSON.parse(transfer.getData(identifierType(sourceId)));
    if (value && typeof value === "object" && "sourceId" in value && value.sourceId === sourceId &&
      "name" in value && typeof value.name === "string" && value.name) return value.name;
  } catch {
    // A stale or invalid identifier drag leaves the document untouched.
  }
  return undefined;
}

function edgeScrollSpeed(point: number, start: number, end: number) {
  const edge = Math.min(36, (end - start) / 4);
  if (edge <= 0) return 0;
  const distance = Math.max(0, edge - (end - point)) - Math.max(0, edge - (point - start));
  return Math.max(-1, Math.min(1, distance / edge)) * 0.8;
}

export function sqlIdentifierDrop(snapshot: DatabaseSnapshot | undefined) {
  const sourceType = snapshot && identifierType(snapshot.sourceId);

  return ViewPlugin.fromClass(class {
    private readonly cursor: HTMLDivElement;
    private readonly pointerTarget: PointerDropTarget;
    private pointer?: { x: number; y: number };
    private frame?: number;
    private lastFrame?: number;

    constructor(private readonly view: EditorView) {
      this.cursor = view.dom.ownerDocument.createElement("div");
      this.cursor.className = "cm-sql-identifier-drop-cursor";
      this.cursor.hidden = true;
      this.cursor.setAttribute("aria-hidden", "true");
      this.pointerTarget = {
        view,
        canAccept: (sourceId) => Boolean(snapshot && snapshot.sourceId === sourceId && !this.view.state.readOnly),
        closeSuggestions: () => { closeCompletion(this.view); },
        move: (point) => { this.trackPoint(point); },
        drop: (point, name) => { this.insertIdentifier(point, name); },
        clear: () => { this.clear(); },
      };
      pointerDropTargets.add(this.pointerTarget);
      view.dom.ownerDocument.addEventListener("dragstart", this.closeSuggestions);
      view.dom.ownerDocument.addEventListener("dragend", this.clear, true);
    }

    private closeSuggestions = (event: DragEvent) => {
      if (sourceType && event.dataTransfer?.types.includes(sourceType)) closeCompletion(this.view);
    };

    private updatePreview = (time: number) => {
      this.frame = undefined;
      const point = this.pointer;
      if (!point) return;
      const { view } = this;
      const scroller = view.scrollDOM;
      const bounds = scroller.getBoundingClientRect();
      const elapsed = Math.min(32, time - (this.lastFrame ?? time - 16));
      this.lastFrame = time;
      const oldTop = scroller.scrollTop;
      const oldLeft = scroller.scrollLeft;
      const dx = edgeScrollSpeed(point.x, Math.max(bounds.left, view.contentDOM.getBoundingClientRect().left), bounds.right);
      const dy = edgeScrollSpeed(point.y, bounds.top, bounds.bottom);
      if (dx) scroller.scrollLeft += dx * elapsed;
      if (dy) scroller.scrollTop += dy * elapsed;

      const caret = view.coordsAtPos(view.posAtCoords(point, false));
      this.cursor.hidden = !caret;
      if (caret) {
        this.cursor.style.left = `${(caret.left - bounds.left) / view.scaleX + scroller.scrollLeft}px`;
        this.cursor.style.top = `${(caret.top - bounds.top) / view.scaleY + scroller.scrollTop}px`;
        this.cursor.style.height = `${(caret.bottom - caret.top) / view.scaleY}px`;
      }
      if (scroller.scrollTop !== oldTop || scroller.scrollLeft !== oldLeft) this.queuePreview();
      else this.lastFrame = undefined;
    };

    private queuePreview() {
      this.frame ??= requestAnimationFrame(this.updatePreview);
    }

    trackPoint(point: { x: number; y: number }) {
      this.pointer = point;
      if (!this.cursor.isConnected) this.view.scrollDOM.append(this.cursor);
      this.view.dom.classList.add("cm-sql-identifier-drop-target");
      this.queuePreview();
    }

    insertIdentifier(point: { x: number; y: number }, name: string) {
      this.clear();
      if (!snapshot || this.view.state.readOnly) return;
      const from = this.view.posAtCoords(point, false);
      const insert = quoteIdentifier(name, snapshot.database.databaseType);
      this.view.dispatch({
        changes: { from, insert },
        selection: { anchor: from + insert.length },
        annotations: isolateHistory.of("full"),
        userEvent: "input.drop",
      });
      this.view.focus();
    }

    trackDrag(event: DragEvent) {
      const transfer = event.dataTransfer;
      if (!transfer || !transfer.types.some((type) => type.startsWith(identifierTypePrefix))) return false;
      const acceptsDrop = sourceType !== undefined && transfer.types.includes(sourceType) && !this.view.state.readOnly;
      transfer.dropEffect = acceptsDrop ? "copy" : "none";
      if (!acceptsDrop) {
        this.clear();
        return true;
      }
      this.trackPoint({ x: event.clientX, y: event.clientY });
      return true;
    }

    clear = () => {
      this.pointer = undefined;
      this.lastFrame = undefined;
      if (this.frame !== undefined) cancelAnimationFrame(this.frame);
      this.frame = undefined;
      this.cursor.hidden = true;
      this.cursor.remove();
      this.view.dom.classList.remove("cm-sql-identifier-drop-target");
    };

    destroy() {
      pointerDropTargets.delete(this.pointerTarget);
      this.view.dom.ownerDocument.removeEventListener("dragstart", this.closeSuggestions);
      this.view.dom.ownerDocument.removeEventListener("dragend", this.clear, true);
      this.clear();
    }
  }, {
    eventHandlers: {
      dragenter(event) {
        return this.trackDrag(event);
      },
      dragover(event) {
        return this.trackDrag(event);
      },
      dragleave(event, view) {
        if (!(event.relatedTarget instanceof Node) || !view.contentDOM.contains(event.relatedTarget)) this.clear();
        return false;
      },
      drop(event, view) {
        const transfer = event.dataTransfer;
        if (!transfer || !transfer.types.some((type) => type.startsWith(identifierTypePrefix))) return false;
        this.clear();
        if (!snapshot || view.state.readOnly) return true;
        const name = draggedIdentifier(transfer, snapshot.sourceId);
        if (!name) return true;
        this.insertIdentifier({ x: event.clientX, y: event.clientY }, name);
        return true;
      },
    },
  });
}
