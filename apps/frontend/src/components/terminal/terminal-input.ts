import type { Terminal } from "@xterm/xterm";

export const MAX_PENDING_INPUT_BYTES = 1024 * 1024;
const MAX_PENDING_INPUT_ITEMS = 4096;
const MAX_INPUT_BATCH = 32 * 1024;
const encoder = new TextEncoder();

/** WebKit can report an ordinary key while xterm still displays marked text. */
export function hasActiveTerminalComposition(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(".xterm")?.querySelector(".composition-view.active"));
}

/** Let native composition events deliver text without interpreting candidate keys as terminal input. */
export function terminalCompositionKeyResult(event: KeyboardEvent): boolean | undefined {
  if (event.isComposing || hasActiveTerminalComposition(event.target)) return false;
  // A legacy key without active preedit can still carry a direct input event in WebKit.
  if (event.keyCode === 229) return true;
  return undefined;
}

export function listenForTerminalInput(term: Pick<Terminal, "onKey" | "onData">, apple: boolean, write: (data: string, fromKey: boolean) => void, onUserKey?: () => void) {
  let fromKey = false;
  let modifiedReturn = false;
  // xterm commits pending IME text before onKey, then emits the key's bytes via onData.
  const keyListener = term.onKey(({ key, domEvent: event }) => {
    fromKey = true;
    onUserKey?.();
    modifiedReturn = key === "\r" && event.type === "keydown" && event.key === "Enter"
      && event.shiftKey && !event.ctrlKey && !event.altKey && (!event.metaKey || apple)
      && !event.isComposing && event.keyCode !== 229;
  });
  const dataListener = term.onData((data) => {
    const input = modifiedReturn && data === "\r" ? "\x1b\r" : data;
    modifiedReturn = false;
    const key = fromKey;
    fromKey = false;
    write(input, key);
  });
  return {
    dispose() {
      keyListener.dispose();
      dataListener.dispose();
    },
  };
}

/** Send the first keystroke immediately and keep later text and control bytes in PTY order. */
export function createTerminalInputWriter(send: (bytes: Uint8Array) => Promise<void>, onPause: (reason: "failed" | "overflow") => void) {
  const queue: { bytes: Uint8Array; onWritten?: () => void }[] = [];
  let pendingBytes = 0;
  let inFlight = 0;
  let offset = 0;
  let sending = false;
  let closed = false;
  let paused = false;
  let revision = 0;

  function clearQueue() {
    pendingBytes = 0;
    offset = 0;
    queue.length = 0;
  }

  async function flush() {
    if (sending) return;
    sending = true;
    try {
      while (!closed && pendingBytes) {
        const batch = new Uint8Array(Math.min(pendingBytes, MAX_INPUT_BATCH));
        let completions: (() => void)[] | undefined;
        let written = 0;
        while (written < batch.length) {
          const head = queue[0];
          const count = Math.min(head.bytes.length - offset, batch.length - written);
          batch.set(head.bytes.subarray(offset, offset + count), written);
          written += count;
          offset += count;
          if (offset === head.bytes.length) {
            if (head.onWritten) (completions ??= []).push(head.onWritten);
            queue.shift();
            offset = 0;
          }
        }
        pendingBytes -= written;
        try {
          inFlight = batch.length;
          await send(batch);
        } catch {
          // A failed write may have partially reached the PTY. In particular, discard
          // queued Return so it cannot submit a partially written line.
          if (closed) return;
          paused = true;
          revision++;
          clearQueue();
          onPause("failed");
          return;
        } finally {
          inFlight = 0;
        }
        if (!closed) completions?.forEach((onWritten) => onWritten());
      }
    } finally {
      sending = false;
    }
  }

  return {
    get paused() { return paused; },
    get idle() { return !closed && !paused && !sending; },
    get revision() { return revision; },
    write(input: string | Uint8Array, onWritten?: () => void) {
      if (closed || paused || !input.length) return false;
      // Admit an entire input event or none. Already accepted bytes drain in order.
      const room = MAX_PENDING_INPUT_BYTES - pendingBytes - inFlight;
      const bytes = input.length > room || queue.length >= MAX_PENDING_INPUT_ITEMS
        ? undefined : typeof input === "string" ? encoder.encode(input) : input;
      if (!bytes || bytes.length > room) {
        paused = true;
        revision++;
        onPause("overflow");
        return false;
      }
      queue.push({ bytes, onWritten });
      pendingBytes += bytes.length;
      void flush();
      return true;
    },
    resume() {
      if (closed || !paused) return false;
      paused = false;
      return true;
    },
    dispose() {
      closed = true;
      clearQueue();
    },
  };
}

/** Only recover non-text keys. In particular, never synthesize Return from an IME event. */
export function terminalFallbackKey(event: KeyboardEvent, applicationCursorKeys: boolean): string | undefined {
  if (event.type !== "keydown" || (event.keyCode !== 229 && event.keyCode !== 0)
    || event.isComposing || hasActiveTerminalComposition(event.target)
    || event.metaKey || event.altKey || event.ctrlKey) return;
  const key = ["Process", "Unidentified", ""].includes(event.key) ? event.code : event.key;
  if (key === "Tab") return event.shiftKey ? "\x1b[Z" : "\t";
  if (key === "Escape") return "\x1b";
  const direction = key === "ArrowUp" ? "A" : key === "ArrowDown" ? "B"
    : key === "ArrowRight" ? "C" : key === "ArrowLeft" ? "D" : undefined;
  if (direction) return (event.shiftKey ? "\x1b[1;2" : applicationCursorKeys ? "\x1bO" : "\x1b[") + direction;
}
