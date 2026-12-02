/**
 * Global ambient motion coordinator for AgentAvatar.
 * Enforces "quiet living portraits" discipline:
 * - At most ONE non-running avatar plays an ambient idle expression at a time.
 * - Automatically suspends when the window/tab is hidden or reduced motion is active.
 */

let activeAmbientOwner: string | null = null;

export function isReducedMotionPreferred(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reduceMotion === "true") {
    return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

export function isDocumentVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden";
}

export function tryAcquireAmbientSlot(ownerId: string): boolean {
  if (!isDocumentVisible() || isReducedMotionPreferred()) {
    return false;
  }
  if (activeAmbientOwner !== null && activeAmbientOwner !== ownerId) {
    return false;
  }
  activeAmbientOwner = ownerId;
  return true;
}

export function releaseAmbientSlot(ownerId: string): void {
  if (activeAmbientOwner === ownerId) {
    activeAmbientOwner = null;
  }
}

export function nextAmbientIntervalMs(): number {
  // Calm 20–34s randomized interval so portraits feel organically alive, never mechanical.
  return 20_000 + Math.floor(Math.random() * 14_000);
}
