import { useSyncExternalStore } from "react";
import type { PortProbeResult } from "../../platform/browser-bridge";

export interface DetectedLocalPreviewPort {
  key: string;
  url: string;
  port: number;
  terminalSessionId: string;
  worktreePath: string | null;
  detectedAt: number;
  alive: boolean;
}

// Strips ANSI CSI / OSC escape sequences before scanning terminal text.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;
const LOCAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d{2,5})(?![\w@])(?:\/[^\s"'<>)\]}]*|)/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)'"\]}>]+$/;
const MAX_TRACKED_PORTS = 24;

function normalizePathKey(path?: string | null): string | null {
  if (!path) return null;
  const trimmed = path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

export function stripAnsiSequences(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export function extractLocalPreviewUrlsFromText(text: string): Array<{ url: string; port: number }> {
  return extractCleanUrls(stripAnsiSequences(text), 0);
}

function extractCleanUrls(clean: string, previousLength: number) {
  if (!/https?:\/\//i.test(clean)) return [];
  const results: Array<{ url: string; port: number }> = [];
  const seen = new Set<string>();
  LOCAL_URL_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = LOCAL_URL_RE.exec(clean)) !== null) {
    // A previous URL must not resurrect a failed probe on unrelated output.
    if (LOCAL_URL_RE.lastIndex <= previousLength) continue;
    const raw = match[0].replace(TRAILING_PUNCT_RE, "");
    const port = Number.parseInt(match[1] ?? "", 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const normalized = raw.replace(/^(https?:\/\/)0\.0\.0\.0:/i, "$1127.0.0.1:");
    const dedupKey = `${port}:${normalized}`;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      results.push({ url: normalized, port });
    }
  }
  return results;
}

const STREAM_SCANNER_TAIL_CHARS = 256;

/**
 * Stateful incremental chunk scanner that handles PTY output split across arbitrary chunk
 * boundaries (for example, `http://loc` followed by `alhost:5173/`).
 */
export function createLocalPreviewStreamScanner(): {
  push: (chunk: string) => Array<{ url: string; port: number }>;
  reset: () => void;
} {
  let tail = "";
  return {
    push(chunk: string) {
      if (!chunk) return [];
      const windowText = tail + chunk;
      const cleanWindow = stripAnsiSequences(windowText);
      const found = extractCleanUrls(cleanWindow, tail.length);
      tail = cleanWindow.length > STREAM_SCANNER_TAIL_CHARS
        ? cleanWindow.slice(-STREAM_SCANNER_TAIL_CHARS)
        : cleanWindow;
      return found;
    },
    reset() {
      tail = "";
    },
  };
}

type Listener = () => void;

class LocalPreviewPortsStore {
  private entries: DetectedLocalPreviewPort[] = [];
  private listeners = new Set<Listener>();

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): readonly DetectedLocalPreviewPort[] => this.entries;

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  recordDetectedUrls(
    urls: ReadonlyArray<{ url: string; port: number }>,
    meta: { terminalSessionId: string; worktreePath?: string | null },
  ) {
    if (urls.length === 0) return;
    const now = Date.now();
    const normWorktree = normalizePathKey(meta.worktreePath);
    let changed = false;
    const next = [...this.entries];

    for (const item of urls) {
      const key = `${item.port}:${meta.terminalSessionId}`;
      const existingIdx = next.findIndex((e) => e.port === item.port && e.terminalSessionId === meta.terminalSessionId);
      if (existingIdx >= 0) {
        const existing = next[existingIdx];
        if (existing.url !== item.url || !existing.alive || existing.worktreePath !== normWorktree) {
          next[existingIdx] = {
            ...existing,
            url: item.url,
            worktreePath: normWorktree ?? existing.worktreePath,
            detectedAt: now,
            alive: true,
          };
          changed = true;
        }
      } else {
        next.unshift({
          key,
          url: item.url,
          port: item.port,
          terminalSessionId: meta.terminalSessionId,
          worktreePath: normWorktree,
          detectedAt: now,
          alive: true,
        });
        if (next.length > MAX_TRACKED_PORTS) next.pop();
        changed = true;
      }
    }

    if (changed) {
      this.entries = next;
      this.emit();
    }
  }

  removeSession(terminalSessionId: string) {
    const filtered = this.entries.filter((e) => e.terminalSessionId !== terminalSessionId);
    if (filtered.length !== this.entries.length) {
      this.entries = filtered;
      this.emit();
    }
  }

  applyProbeResults(results: readonly PortProbeResult[]) {
    if (results.length === 0 || this.entries.length === 0) return;
    const byPort = new Map<number, boolean>();
    for (const res of results) {
      byPort.set(res.port, res.alive);
    }
    let changed = false;
    const next = this.entries.map((entry) => {
      const probed = byPort.get(entry.port);
      if (probed !== undefined && probed !== entry.alive) {
        changed = true;
        return { ...entry, alive: probed };
      }
      return entry;
    });
    if (changed) {
      this.entries = next;
      this.emit();
    }
  }

  resetForTests() {
    this.entries = [];
    this.emit();
  }
}

export const localPreviewPortsStore = new LocalPreviewPortsStore();

export function filterPreviewPortsForWorktree(
  entries: readonly DetectedLocalPreviewPort[],
  worktreePath?: string | null,
): DetectedLocalPreviewPort[] {
  const norm = normalizePathKey(worktreePath);
  if (!norm) return [...entries];
  const matched = entries.filter(
    (entry) =>
      entry.worktreePath === norm ||
      (entry.worktreePath !== null && entry.worktreePath.startsWith(`${norm}/`)),
  );
  const others = entries.filter((entry) => !matched.includes(entry));
  return [...matched, ...others];
}

export function useLocalPreviewPorts(worktreePath?: string | null): DetectedLocalPreviewPort[] {
  const all = useSyncExternalStore(
    localPreviewPortsStore.subscribe,
    localPreviewPortsStore.getSnapshot,
    localPreviewPortsStore.getSnapshot,
  );
  return filterPreviewPortsForWorktree(all, worktreePath);
}
