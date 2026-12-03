import { closeCompletion } from "@codemirror/autocomplete";
import { isolateHistory } from "@codemirror/commands";
import { EditorView, ViewPlugin } from "@codemirror/view";
import type { DatabaseSnapshot } from "../../platform";
import { quoteIdentifier } from "./query-format";

const identifierTypePrefix = "application/x-nodalstudio-sql-identifier;source=";
const identifierType = (sourceId: string) => identifierTypePrefix + encodeURIComponent(sourceId).toLowerCase();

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
    private pointer?: { x: number; y: number };
    private frame?: number;
    private lastFrame?: number;

    constructor(private readonly view: EditorView) {
      this.cursor = view.dom.ownerDocument.createElement("div");
      this.cursor.className = "cm-sql-identifier-drop-cursor";
      this.cursor.hidden = true;
      this.cursor.setAttribute("aria-hidden", "true");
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

    trackDrag(event: DragEvent) {
      const transfer = event.dataTransfer;
      if (!transfer || !transfer.types.some((type) => type.startsWith(identifierTypePrefix))) return false;
      const acceptsDrop = sourceType !== undefined && transfer.types.includes(sourceType) && !this.view.state.readOnly;
      transfer.dropEffect = acceptsDrop ? "copy" : "none";
      if (!acceptsDrop) {
        this.clear();
        return true;
      }
      this.pointer = { x: event.clientX, y: event.clientY };
      if (!this.cursor.isConnected) this.view.scrollDOM.append(this.cursor);
      this.view.dom.classList.add("cm-sql-identifier-drop-target");
      this.queuePreview();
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
        const from = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
        const insert = quoteIdentifier(name, snapshot.database.databaseType);
        view.dispatch({
          changes: { from, insert },
          selection: { anchor: from + insert.length },
          annotations: isolateHistory.of("full"),
          userEvent: "input.drop",
        });
        view.focus();
        return true;
      },
    },
  });
}
