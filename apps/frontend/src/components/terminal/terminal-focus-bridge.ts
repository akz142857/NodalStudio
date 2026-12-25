import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { TerminalFocusReport, TerminalPlatform } from "../../platform/terminal";

export interface TerminalFocusTarget {
  terminalId: string;
  sessionId?: string;
  interactive: boolean;
}

const OVERLAY_SELECTOR = [
  "dialog[open]",
  ':not(dialog)[aria-modal="true"]',
  ".terminal-inline-ai-overlay",
  '[role="menu"]',
].join(", ");

const registeredTargets = new Map<HTMLElement, TerminalFocusTarget>();
const registryListeners = new Set<() => void>();

function notifyRegistryListeners() {
  for (const listener of registryListeners) {
    listener();
  }
}

export function registerTerminalFocusTarget(host: HTMLElement, target: TerminalFocusTarget) {
  const previous = registeredTargets.get(host);
  if (
    previous
    && previous.terminalId === target.terminalId
    && previous.sessionId === target.sessionId
    && previous.interactive === target.interactive
  ) {
    return;
  }
  registeredTargets.set(host, target);
  notifyRegistryListeners();
}

export function unregisterTerminalFocusTarget(host: HTMLElement) {
  if (registeredTargets.delete(host)) {
    notifyRegistryListeners();
  }
}

export function useRegisterTerminalFocusTarget(
  hostRef: RefObject<HTMLElement | null>,
  target: TerminalFocusTarget,
) {
  const registeredHostRef = useRef<HTMLElement | null>(null);
  const { terminalId, sessionId, interactive } = target;

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (registeredHostRef.current && registeredHostRef.current !== host) {
      unregisterTerminalFocusTarget(registeredHostRef.current);
      registeredHostRef.current = null;
    }
    if (!host) return;
    registeredHostRef.current = host;
    registerTerminalFocusTarget(host, { terminalId, sessionId, interactive });
  }, [hostRef, interactive, sessionId, terminalId]);

  useLayoutEffect(() => () => {
    if (registeredHostRef.current) {
      unregisterTerminalFocusTarget(registeredHostRef.current);
      registeredHostRef.current = null;
    }
  }, []);
}

function isHiddenOrInert(element: Element): boolean {
  return Boolean(element.closest('[hidden], [inert], [aria-hidden="true"]'));
}

export function hasBlockingTerminalOverlay(doc: Document): boolean {
  return Array.from(doc.querySelectorAll(OVERLAY_SELECTOR)).some((node) => !isHiddenOrInert(node));
}

function isTargetLive(host: HTMLElement, target: TerminalFocusTarget): boolean {
  return target.interactive && host.isConnected && !isHiddenOrInert(host);
}

function findFocusedTerminalEntry(
  doc: Document,
): { host: HTMLElement; target: TerminalFocusTarget } | undefined {
  const active = doc.activeElement;
  if (!(active instanceof Element) || !active.closest(".xterm")) {
    return undefined;
  }
  for (const [host, target] of registeredTargets) {
    if (isTargetLive(host, target) && host.contains(active)) {
      return { host, target };
    }
  }
  return undefined;
}

function isSameReport(a: TerminalFocusReport | undefined, b: TerminalFocusReport): boolean {
  return Boolean(
    a
    && a.terminal === b.terminal
    && a.sessionId === b.sessionId
    && a.focused === b.focused
    && a.overlay === b.overlay,
  );
}

/**
 * Coordinates DOM focus, terminal lifecycle, and modal/overlay visibility into deduplicated
 * `reportFocus` calls for the desktop backend.
 *
 * Crucially, OS-level window blur (`!document.hasFocus()`) preserves the last focused terminal
 * as `focused: true` so external assistants (e.g. InputTranslator) can inspect and paste back
 * into the active terminal after taking macOS focus.
 */
export function useTerminalFocusBridge(
  api: TerminalPlatform | undefined,
  enabled: boolean,
) {
  const apiRef = useRef(api);
  useLayoutEffect(() => {
    apiRef.current = api;
  }, [api]);
  const hasReporter = Boolean(api?.reportFocus);

  useEffect(() => {
    if (!enabled || !hasReporter || typeof document === "undefined") return;

    let disposed = false;
    let timerId: number | undefined;
    let lastFocusedHost: HTMLElement | null = null;
    let lastTerminalId = "";
    let lastPublished: TerminalFocusReport | undefined;

    const evaluateAndPublish = () => {
      timerId = undefined;
      if (disposed) return;

      const overlay = hasBlockingTerminalOverlay(document);
      let next: TerminalFocusReport;

      if (document.hasFocus()) {
        const focusedEntry = findFocusedTerminalEntry(document);
        if (focusedEntry) {
          lastFocusedHost = focusedEntry.host;
          const terminal = focusedEntry.target.sessionId ?? focusedEntry.target.terminalId;
          lastTerminalId = terminal;
          next = {
            terminal,
            sessionId: focusedEntry.target.sessionId,
            focused: true,
            overlay,
          };
        } else {
          lastFocusedHost = null;
          next = {
            terminal: lastTerminalId,
            focused: false,
            overlay,
          };
        }
      } else if (lastFocusedHost) {
        const target = registeredTargets.get(lastFocusedHost);
        if (target && isTargetLive(lastFocusedHost, target)) {
          const terminal = target.sessionId ?? target.terminalId;
          lastTerminalId = terminal;
          next = {
            terminal,
            sessionId: target.sessionId,
            focused: true,
            overlay,
          };
        } else {
          lastFocusedHost = null;
          next = {
            terminal: lastTerminalId,
            focused: false,
            overlay,
          };
        }
      } else {
        next = {
          terminal: lastTerminalId,
          focused: false,
          overlay,
        };
      }

      if (!next.focused && !lastPublished) {
        return;
      }
      if (isSameReport(lastPublished, next)) {
        return;
      }
      lastPublished = next;
      void apiRef.current?.reportFocus?.(next).catch(() => {});
    };

    // Coalesce into the next macrotask so focusout -> focusin (pane/tab switch) and
    // focusout -> window.blur (OS app switch) settle before evaluation without flashing focused=false.
    const scheduleSync = () => {
      if (disposed || timerId !== undefined) return;
      timerId = window.setTimeout(evaluateAndPublish, 0);
    };

    registryListeners.add(scheduleSync);
    document.addEventListener("focusin", scheduleSync, true);
    document.addEventListener("focusout", scheduleSync, true);
    document.addEventListener("pointerdown", scheduleSync, true);
    window.addEventListener("focus", scheduleSync);

    const observer = typeof MutationObserver !== "undefined" && document.body
      ? new MutationObserver(scheduleSync)
      : undefined;
    observer?.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open", "hidden", "inert", "aria-hidden", "aria-modal"],
    });

    scheduleSync();

    return () => {
      disposed = true;
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
        timerId = undefined;
      }
      registryListeners.delete(scheduleSync);
      document.removeEventListener("focusin", scheduleSync, true);
      document.removeEventListener("focusout", scheduleSync, true);
      document.removeEventListener("pointerdown", scheduleSync, true);
      window.removeEventListener("focus", scheduleSync);
      observer?.disconnect();
    };
  }, [enabled, hasReporter]);
}
