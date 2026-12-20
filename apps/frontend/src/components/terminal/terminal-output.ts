// The PTY stops reading at 256 KiB outstanding. Return credit only after xterm
// parses the bytes. Serialize IPC so a rejection cannot race a newer success.
export function createTerminalOutputAcks(send: (sessionId: string, bytes: number, parsedTotal: number) => Promise<void>) {
  const threshold = 16 * 1024;
  const delayMs = 80;
  let sessionId: string | undefined;
  let pending = 0;
  let confirmed = 0;
  let sending = false;
  let disposed = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    if (disposed || sending || !sessionId || !pending) return;
    if (!failures && pending >= threshold) {
      void flush();
    } else if (timer === undefined) {
      timer = setTimeout(() => { void flush(); }, delayMs * 2 ** failures);
    }
  }

  async function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (disposed || sending || !sessionId || !pending) return;
    const count = pending;
    pending = 0;
    sending = true;
    try {
      await send(sessionId, count, confirmed + count);
      confirmed += count;
      failures = 0;
    } catch {
      // Retain failed credit even if no further output arrives to wake us.
      pending += count;
      failures = Math.min(6, failures + 1);
    } finally {
      sending = false;
      schedule();
    }
  }

  return {
    bind(id: string) {
      if (disposed || sessionId) return;
      sessionId = id;
      void flush();
    },
    parsed(bytes: number) {
      if (disposed || bytes <= 0) return;
      pending += bytes;
      schedule();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      pending = 0;
    },
  };
}
