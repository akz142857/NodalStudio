const MAX_SAMPLES = 500;
const STORAGE_KEY = "nodalstudio.terminalPerf";

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

export interface TerminalPerfReport {
  enabled: boolean;
  keyToComposeMs: LatencySummary;
  commitToIpcDoneMs: LatencySummary;
  commitToEchoMs: LatencySummary;
  keyToEchoMs: LatencySummary;
}

interface TerminalPerfApi {
  enable: () => void;
  disable: () => void;
  reset: () => void;
  report: () => TerminalPerfReport;
}

declare global {
  interface Window {
    __nodalTerminalPerf?: TerminalPerfApi;
  }
}

function readInitialEnabled(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage?.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function summarize(samples: number[]): LatencySummary {
  if (!samples.length) return { count: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (ratio: number) => Number(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio))].toFixed(2));
  return {
    count: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    max: at(1),
  };
}

class TerminalInputPerfStore {
  enabled = readInitialEnabled();
  private readonly keyToCompose: number[] = [];
  private readonly commitToIpcDone: number[] = [];
  private readonly commitToEcho: number[] = [];
  private readonly keyToEcho: number[] = [];

  private push(bucket: number[], value: number) {
    if (!Number.isFinite(value) || value < 0 || value > 10_000) return;
    bucket.push(value);
    if (bucket.length > MAX_SAMPLES) bucket.shift();
  }

  recordKeyToCompose(ms: number) { this.push(this.keyToCompose, ms); }
  recordCommitToIpcDone(ms: number) { this.push(this.commitToIpcDone, ms); }
  recordCommitToEcho(ms: number) { this.push(this.commitToEcho, ms); }
  recordKeyToEcho(ms: number) { this.push(this.keyToEcho, ms); }

  reset() {
    this.keyToCompose.length = 0;
    this.commitToIpcDone.length = 0;
    this.commitToEcho.length = 0;
    this.keyToEcho.length = 0;
  }

  report(): TerminalPerfReport {
    return {
      enabled: this.enabled,
      keyToComposeMs: summarize(this.keyToCompose),
      commitToIpcDoneMs: summarize(this.commitToIpcDone),
      commitToEchoMs: summarize(this.commitToEcho),
      keyToEchoMs: summarize(this.keyToEcho),
    };
  }
}

const perfStore = new TerminalInputPerfStore();

function ensureGlobalApi() {
  if (typeof window === "undefined" || window.__nodalTerminalPerf) return;
  window.__nodalTerminalPerf = {
    enable: () => {
      perfStore.enabled = true;
      try { window.localStorage?.setItem(STORAGE_KEY, "1"); } catch { /* ignore */ }
    },
    disable: () => {
      perfStore.enabled = false;
      try { window.localStorage?.removeItem(STORAGE_KEY); } catch { /* ignore */ }
    },
    reset: () => perfStore.reset(),
    report: () => perfStore.report(),
  };
}

export function attachTerminalInputPerf(textarea: HTMLTextAreaElement | undefined) {
  ensureGlobalApi();
  let lastComposeKeyAt: number | undefined;
  let lastKeyAt: number | undefined;
  let pendingCommitAt: number | undefined;
  let pendingCommitEchoAt: number | undefined;
  let pendingKeyEchoAt: number | undefined;

  const onKeyDown = (event: KeyboardEvent) => {
    if (!perfStore.enabled) return;
    const now = performance.now();
    if (event.isComposing || event.keyCode === 229) {
      lastComposeKeyAt = now;
    } else if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.length === 1) {
      lastKeyAt = now;
    }
  };

  const onCompositionUpdate = () => {
    if (!perfStore.enabled || lastComposeKeyAt === undefined) return;
    perfStore.recordKeyToCompose(performance.now() - lastComposeKeyAt);
    lastComposeKeyAt = undefined;
  };

  const onCompositionEnd = (event: CompositionEvent) => {
    if (!perfStore.enabled || !event.data) return;
    const now = performance.now();
    pendingCommitAt = now;
    pendingCommitEchoAt = now;
    lastComposeKeyAt = undefined;
  };

  textarea?.addEventListener("keydown", onKeyDown, true);
  textarea?.addEventListener("compositionupdate", onCompositionUpdate, true);
  textarea?.addEventListener("compositionend", onCompositionEnd, true);

  return {
    markWriteStart() {
      if (!perfStore.enabled) return undefined;
      if (pendingCommitAt !== undefined) {
        const startedAt = pendingCommitAt;
        pendingCommitAt = undefined;
        return startedAt;
      }
      if (lastKeyAt !== undefined) {
        pendingKeyEchoAt = lastKeyAt;
        lastKeyAt = undefined;
      }
      return undefined;
    },
    markWriteDone(commitStartedAt: number | undefined) {
      if (!perfStore.enabled || commitStartedAt === undefined) return;
      perfStore.recordCommitToIpcDone(performance.now() - commitStartedAt);
    },
    markEchoRendered() {
      if (!perfStore.enabled) return;
      const now = performance.now();
      if (pendingCommitEchoAt !== undefined) {
        perfStore.recordCommitToEcho(now - pendingCommitEchoAt);
        pendingCommitEchoAt = undefined;
      }
      if (pendingKeyEchoAt !== undefined) {
        perfStore.recordKeyToEcho(now - pendingKeyEchoAt);
        pendingKeyEchoAt = undefined;
      }
    },
    dispose() {
      textarea?.removeEventListener("keydown", onKeyDown, true);
      textarea?.removeEventListener("compositionupdate", onCompositionUpdate, true);
      textarea?.removeEventListener("compositionend", onCompositionEnd, true);
    },
  };
}
