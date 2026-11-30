const MAX_INPUT_BATCH = 32 * 1024;
const encoder = new TextEncoder();

/** Send the first keystroke immediately and keep later text and control bytes in PTY order. */
export function createTerminalInputWriter(send: (bytes: Uint8Array) => Promise<void>) {
  const queue: Uint8Array[] = [];
  let pendingBytes = 0;
  let offset = 0;
  let sending = false;
  let closed = false;

  async function flush() {
    if (sending) return;
    sending = true;
    try {
      while (!closed && pendingBytes) {
        const batch = new Uint8Array(Math.min(pendingBytes, MAX_INPUT_BATCH));
        let written = 0;
        while (written < batch.length) {
          const head = queue[0];
          const count = Math.min(head.length - offset, batch.length - written);
          batch.set(head.subarray(offset, offset + count), written);
          written += count;
          offset += count;
          if (offset === head.length) {
            queue.shift();
            offset = 0;
          }
        }
        pendingBytes -= written;
        try {
          await send(batch);
        } catch {
          // A failed PTY write may have partially completed. Do not replay it.
        }
      }
    } finally {
      sending = false;
    }
  }

  return {
    write(input: string | Uint8Array) {
      if (closed || !input.length) return;
      const bytes = typeof input === "string" ? encoder.encode(input) : input;
      queue.push(bytes);
      pendingBytes += bytes.length;
      void flush();
    },
    dispose() {
      closed = true;
      pendingBytes = 0;
      queue.length = 0;
    },
  };
}
