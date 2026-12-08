import type { Terminal } from "@xterm/xterm";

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

export function listenForTerminalInput(term: Pick<Terminal, "onKey" | "onData">, apple: boolean, write: (data: string) => void, onUserKey?: () => void) {
  let modifiedReturn = false;
  // xterm commits pending IME text before onKey, then emits the key's bytes via onData.
  const keyListener = term.onKey(({ key, domEvent: event }) => {
    onUserKey?.();
    modifiedReturn = key === "\r" && event.type === "keydown" && event.key === "Enter"
      && event.shiftKey && !event.ctrlKey && !event.altKey && (!event.metaKey || apple)
      && !event.isComposing && event.keyCode !== 229;
  });
  const dataListener = term.onData((data) => {
    const input = modifiedReturn && data === "\r" ? "\x1b\r" : data;
    modifiedReturn = false;
    write(input);
  });
  return {
    dispose() {
      keyListener.dispose();
      dataListener.dispose();
    },
  };
}

/** Send the first keystroke immediately and keep later text and control bytes in PTY order. */
export function createTerminalInputWriter(send: (bytes: Uint8Array) => Promise<void>, onPause: () => void) {
  const queue: { bytes: Uint8Array; onWritten?: () => void }[] = [];
  let pendingBytes = 0;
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
          await send(batch);
        } catch {
          // A failed write may have partially reached the PTY. In particular, discard
          // queued Return so it cannot submit a partially written line.
          if (closed) return;
          paused = true;
          revision++;
          clearQueue();
          onPause();
          return;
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
      const bytes = typeof input === "string" ? encoder.encode(input) : input;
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
