import type { Terminal } from "@xterm/xterm";
import type { CodeFileOpenRequest } from "../../platform/code-review";
import { isTerminalMarkdownPath, terminalPathAtPoint, terminalWrappedRowWidth } from "./terminal-paths";

export type TerminalPathHit = NonNullable<ReturnType<typeof terminalPathAtPoint>>;
type PointerPoint = Pick<MouseEvent, "clientX" | "clientY">;

interface LinkContext {
  projectId: string;
  cwd?: string;
  resolve: () => Promise<CodeFileOpenRequest | undefined>;
}

export function attachTerminalMarkdownLinks(
  host: HTMLElement,
  term: Terminal,
  apple: boolean,
  contextAt: (hit: TerminalPathHit) => LinkContext | undefined,
  open: (target: CodeFileOpenRequest) => void,
) {
  const terminalScreen = host.querySelector<HTMLElement>(".xterm-screen");
  if (!terminalScreen) return;
  const screen = terminalScreen;
  const overlay = screen.ownerDocument.createElement("div");
  overlay.className = "terminal-markdown-link-decoration";
  overlay.setAttribute("aria-hidden", "true");
  screen.append(overlay);

  let pointer: PointerPoint | undefined;
  let modifierHeld = false;
  let frame = 0;
  let press: { point: PointerPoint; key: string } | undefined;
  let lookup: { key: string; time: number; result: Promise<CodeFileOpenRequest | undefined> } | undefined;
  let paintedRange: string | undefined;
  let disposed = false;

  function isModifier(event: MouseEvent | KeyboardEvent) {
    return (apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) && !event.altKey && !event.shiftKey;
  }

  function linkAt(point: PointerPoint) {
    const hit = terminalPathAtPoint(term, screen, point, true);
    if (!hit || !isTerminalMarkdownPath(hit.path.path)) return;
    const context = contextAt(hit);
    if (!context) return;
    const key = JSON.stringify([context.projectId, context.cwd, hit.path.path, hit.path.line, hit.path.column]);
    return { key, hit, context };
  }

  function resolve(link: NonNullable<ReturnType<typeof linkAt>>) {
    if (lookup?.key !== link.key || Date.now() - lookup.time > 1000) {
      lookup = { key: link.key, time: Date.now(), result: link.context.resolve().catch(() => undefined) };
    }
    return lookup.result;
  }

  function paint(hit?: TerminalPathHit) {
    const { cols, rows, buffer: { active: buffer } } = term;
    const range = hit && `${hit.row}:${hit.column}:${hit.length}:${buffer.viewportY}:${cols}:${rows}`;
    if (range === paintedRange) return;
    paintedRange = range;
    overlay.replaceChildren();
    screen.toggleAttribute("data-terminal-markdown-link", Boolean(hit));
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
    void resolve(link).then((target) => {
      if (disposed || !modifierHeld || !pointer) return;
      const current = linkAt(pointer);
      if (current?.key === link.key) paint(target ? current.hit : undefined);
    });
  }

  function scheduleRefresh() {
    if (modifierHeld && pointer && !frame) frame = requestAnimationFrame(refresh);
  }

  function reset() {
    press = undefined;
    pointer = undefined;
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
    void resolve(link).then((target) => {
      if (!disposed && target) open(target);
    });
  }

  const updates = [term.onScroll(scheduleRefresh), term.onResize(scheduleRefresh), term.onWriteParsed(scheduleRefresh),
    term.buffer.onBufferChange(() => { paint(); scheduleRefresh(); })];
  host.addEventListener("mousemove", move, true);
  host.addEventListener("mousedown", down, true);
  host.addEventListener("mouseleave", reset);
  window.addEventListener("mouseup", up, true);
  window.addEventListener("keydown", keyChanged, true);
  window.addEventListener("keyup", keyChanged, true);
  window.addEventListener("blur", reset);
  return {
    reset,
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      reset();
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
