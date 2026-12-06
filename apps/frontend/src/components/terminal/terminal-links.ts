import type { IBufferRange, Terminal } from "@xterm/xterm";
import { terminalCellAtPoint, terminalLinkAtPoint, terminalUrlReference, terminalWrappedRowWidth } from "./terminal-paths";

export type TerminalLinkHit = NonNullable<ReturnType<typeof terminalLinkAtPoint>>;
type PointerPoint = Pick<MouseEvent, "clientX" | "clientY">;

export interface TerminalLinkContext {
  key: string;
  resolve: () => Promise<(() => void) | undefined>;
}

export function attachTerminalLinks(
  host: HTMLElement,
  term: Terminal,
  apple: boolean,
  contextAt: (hit: TerminalLinkHit) => TerminalLinkContext | undefined,
) {
  const terminalScreen = host.querySelector<HTMLElement>(".xterm-screen");
  if (!terminalScreen) return;
  const screen = terminalScreen;
  const overlay = screen.ownerDocument.createElement("div");
  overlay.className = "terminal-link-decoration";
  overlay.setAttribute("aria-hidden", "true");
  screen.append(overlay);
  host.classList.add("terminal-unified-links");

  let pointer: PointerPoint | undefined;
  let modifierHeld = false;
  let frame = 0;
  let press: { point: PointerPoint; key: string } | undefined;
  let lookup: { key: string; time: number; result: Promise<(() => void) | undefined> } | undefined;
  let explicit: { uri: string; range: IBufferRange } | undefined;
  let paintedRange: string | undefined;
  let disposed = false;

  function isModifier(event: MouseEvent | KeyboardEvent) {
    return (apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) && !event.altKey && !event.shiftKey;
  }

  function linkAt(point: PointerPoint) {
    let hit: TerminalLinkHit | undefined;
    if (explicit) {
      const cell = terminalCellAtPoint(term, screen, point);
      const { start, end } = explicit.range;
      const first = (start.y - 1) * term.cols + start.x - 1;
      const last = (end.y - 1) * term.cols + end.x;
      const position = cell && cell.row * term.cols + cell.column;
      if (position !== undefined && position >= first && position < last) {
        const reference = terminalUrlReference(explicit.uri);
        if (reference) hit = { reference, row: start.y - 1, column: start.x - 1, length: last - first };
        else return;
      }
    }
    hit ??= terminalLinkAtPoint(term, screen, point);
    const context = hit && contextAt(hit);
    return hit && context ? { hit, ...context } : undefined;
  }

  function resolve(link: NonNullable<ReturnType<typeof linkAt>>) {
    if (lookup?.key !== link.key || Date.now() - lookup.time > 1000) {
      lookup = { key: link.key, time: Date.now(), result: link.resolve().catch(() => undefined) };
    }
    return lookup.result;
  }

  function paint(hit?: TerminalLinkHit) {
    const { cols, rows, buffer: { active: buffer } } = term;
    const range = hit && `${hit.row}:${hit.column}:${hit.length}:${buffer.viewportY}:${cols}:${rows}`;
    if (range === paintedRange) return;
    paintedRange = range;
    overlay.replaceChildren();
    screen.toggleAttribute("data-terminal-link", Boolean(hit));
    if (!hit) return;

    const end = hit.row * cols + hit.column + hit.length;
    const first = Math.max(hit.row, buffer.viewportY);
    const last = Math.min(Math.floor((end - 1) / cols), buffer.viewportY + rows - 1);
    for (let row = first; row <= last; row += 1) {
      const from = row === hit.row ? hit.column : 0;
      const to = Math.min(end - row * cols, terminalWrappedRowWidth(buffer, row, cols));
      if (to <= from) continue;
      const underline = overlay.ownerDocument.createElement("span");
      underline.style.left = `${from / cols * 100}%`;
      underline.style.width = `${(to - from) / cols * 100}%`;
      underline.style.top = `${(row - buffer.viewportY + 0.91) / rows * 100}%`;
      overlay.append(underline);
    }
  }

  function refresh() {
    frame = 0;
    const link = modifierHeld && pointer ? linkAt(pointer) : undefined;
    if (!link) return paint();
    if (lookup?.key !== link.key) paint();
    void resolve(link).then((open) => {
      if (disposed || !modifierHeld || !pointer) return;
      const current = linkAt(pointer);
      if (current?.key === link.key) paint(open ? current.hit : undefined);
    });
  }

  function scheduleRefresh() {
    if (modifierHeld && pointer && !frame) frame = requestAnimationFrame(refresh);
  }

  function reset() {
    press = undefined;
    pointer = undefined;
    explicit = undefined;
    modifierHeld = false;
    paint();
  }

  function move(event: MouseEvent) {
    if (!(event.target instanceof Node) || !screen.contains(event.target)) return reset();
    pointer = event;
    modifierHeld = isModifier(event);
    if (modifierHeld) scheduleRefresh();
    else paint();
  }

  function keyChanged(event: KeyboardEvent) {
    modifierHeld = isModifier(event);
    if (modifierHeld) scheduleRefresh();
    else paint();
  }

  function down(event: MouseEvent) {
    if (event.button !== 0 || !isModifier(event) || !(event.target instanceof Node) || !screen.contains(event.target)) return;
    const link = linkAt(event);
    if (!link) return;
    press = { point: event, key: link.key };
    event.preventDefault();
    event.stopImmediatePropagation();
    void resolve(link);
  }

  function up(event: MouseEvent) {
    if (!press || event.button !== 0) return;
    const started = press;
    press = undefined;
    if (!(event.target instanceof Node) || !screen.contains(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!isModifier(event) || Math.hypot(event.clientX - started.point.clientX, event.clientY - started.point.clientY) > 5) return;
    const link = linkAt(event);
    if (!link || link.key !== started.key) return;
    void resolve(link).then((open) => {
      if (!disposed) open?.();
    });
  }

  const updates = [
    term.onScroll(scheduleRefresh),
    term.onResize(() => { explicit = undefined; paint(); scheduleRefresh(); }),
    term.onWriteParsed(scheduleRefresh),
    term.buffer.onBufferChange(() => { explicit = undefined; paint(); scheduleRefresh(); }),
  ];
  host.addEventListener("mousemove", move, true);
  host.addEventListener("mousedown", down, true);
  host.addEventListener("mouseleave", reset);
  window.addEventListener("mouseup", up, true);
  window.addEventListener("keydown", keyChanged, true);
  window.addEventListener("keyup", keyChanged, true);
  window.addEventListener("blur", reset);
  return {
    reset,
    oscLinkHandler: {
      allowNonHttpProtocols: true,
      activate() {},
      hover(_event: MouseEvent, uri: string, range: IBufferRange) {
        explicit = { uri, range };
        scheduleRefresh();
      },
      leave() {
        explicit = undefined;
        scheduleRefresh();
      },
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      reset();
      host.classList.remove("terminal-unified-links");
      overlay.remove();
      for (const update of updates) update.dispose();
      host.removeEventListener("mousemove", move, true);
      host.removeEventListener("mousedown", down, true);
      host.removeEventListener("mouseleave", reset);
      window.removeEventListener("mouseup", up, true);
      window.removeEventListener("keydown", keyChanged, true);
      window.removeEventListener("keyup", keyChanged, true);
      window.removeEventListener("blur", reset);
    },
  };
}
