import type { TerminalRemoteDrop, TerminalRemoteTransferPlatform } from "../../platform/terminal";

const SAFE_POSIX_WORD_RE = /^[A-Za-z0-9_./:@%+=,-]+$/u;

/**
 * Quotes a local filesystem path for POSIX shells (sh/zsh/bash/fish) using single quotes.
 * Control characters (including tabs and terminal escape sequences) are rejected by returning undefined so corrupted paths
 * are never injected into a live terminal.
 */
export function quotePosixShellWord(value: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (!value || /[\x00-\x1f\x7f-\x9f]/u.test(value)) return undefined;
  if (SAFE_POSIX_WORD_RE.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Formats dropped local paths as space-separated POSIX-quoted arguments with a trailing space.
 * Returns undefined if any path is invalid or the list is empty.
 */
export function formatDroppedLocalPaths(paths: readonly string[]): string | undefined {
  if (paths.length === 0) return undefined;
  const quoted: string[] = [];
  for (const path of paths) {
    const word = quotePosixShellWord(path);
    if (!word) return undefined;
    quoted.push(word);
  }
  return `${quoted.join(" ")} `;
}

interface DropEntry {
  fn: (event: TerminalRemoteDrop) => void;
}

interface DropHub {
  entries: Set<DropEntry>;
  unlisten?: () => void;
  disposed: boolean;
}

const dropHubs = new WeakMap<TerminalRemoteTransferPlatform, DropHub>();

/**
 * Multiplexes all mounted terminal panes onto a SINGLE Tauri IPC `listenForDrop` subscription
 * per platform instance (O(1) IPC listeners even with 16 tiled split panes).
 */
export function subscribeTerminalDrop(
  transfers: TerminalRemoteTransferPlatform,
  listener: (event: TerminalRemoteDrop) => void,
): () => void {
  let hub = dropHubs.get(transfers);
  if (!hub) {
    const created: DropHub = { entries: new Set(), disposed: false };
    dropHubs.set(transfers, created);
    hub = created;
    void transfers.listenForDrop((event) => {
      for (const entry of created.entries) {
        entry.fn(event);
      }
    }).then((remove) => {
      if (created.disposed || created.entries.size === 0) {
        remove();
      } else {
        created.unlisten = remove;
      }
    }, () => {});
  }

  const entry: DropEntry = { fn: listener };
  hub.entries.add(entry);
  return () => {
    const current = dropHubs.get(transfers);
    if (!current) return;
    current.entries.delete(entry);
    if (current.entries.size === 0) {
      current.disposed = true;
      current.unlisten?.();
      dropHubs.delete(transfers);
    }
  };
}
