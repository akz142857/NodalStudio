export const GITHUB_SYNC_FAST_MS = 25_000;
export const GITHUB_SYNC_ACTIVE_MS = 60_000;
export const GITHUB_SYNC_BACKGROUND_MS = 120_000;
export const GITHUB_SYNC_IDLE_MS = 240_000;
export const GITHUB_SYNC_RECENT_MUTATION_WINDOW_MS = 120_000;
export const GITHUB_SYNC_IDLE_THRESHOLD_MS = 300_000;
export const GITHUB_SYNC_FOCUS_THROTTLE_MS = 15_000;
export const GITHUB_SYNC_JITTER_MAX_MS = 4_000;
export const GITHUB_RATE_LIMIT_PAUSE_THRESHOLD = 10;

export interface AdaptiveCadenceInput {
  enabled: boolean;
  visible: boolean;
  documentHidden?: boolean;
  paused?: boolean;
  hasPendingCi?: boolean;
  recentlyMutated?: boolean;
  idleMs?: number;
  rateLimitRemaining?: number | null;
  backoffUntilMs?: number | null;
  nowMs?: number;
  /** Optional 0..1 ratio for deterministic jitter in tests; defaults to Math.random(). */
  jitterRatio?: number;
}

export function computeAdaptiveIntervalMs(input: AdaptiveCadenceInput): number | false {
  const nowMs = input.nowMs ?? Date.now();

  if (!input.enabled || input.documentHidden || input.paused) {
    return false;
  }

  if (input.backoffUntilMs != null && input.backoffUntilMs > nowMs) {
    return Math.min(2_147_483_647, input.backoffUntilMs - nowMs + 1);
  }

  if (
    input.backoffUntilMs == null &&
    input.rateLimitRemaining != null &&
    input.rateLimitRemaining <= GITHUB_RATE_LIMIT_PAUSE_THRESHOLD
  ) {
    return false;
  }

  let baseMs: number;
  if (input.hasPendingCi || input.recentlyMutated) {
    baseMs = GITHUB_SYNC_FAST_MS;
  } else if ((input.idleMs ?? 0) >= GITHUB_SYNC_IDLE_THRESHOLD_MS) {
    baseMs = GITHUB_SYNC_IDLE_MS;
  } else if (input.visible) {
    baseMs = GITHUB_SYNC_ACTIVE_MS;
  } else {
    baseMs = GITHUB_SYNC_BACKGROUND_MS;
  }

  const rawRatio = input.jitterRatio ?? Math.random();
  const clampedRatio = Number.isFinite(rawRatio) ? Math.min(1, Math.max(0, rawRatio)) : 0.5;
  const jitterMs = Math.round(clampedRatio * GITHUB_SYNC_JITTER_MAX_MS);

  return baseMs + jitterMs;
}

export function isRecentlyMutated(
  lastMutationMs: number | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (lastMutationMs == null) return false;
  const elapsed = nowMs - lastMutationMs;
  return elapsed >= 0 && elapsed < GITHUB_SYNC_RECENT_MUTATION_WINDOW_MS;
}

export function isRateLimitStatePaused(
  rateLimit: { remaining: number | null; backoffUntilMs: number | null } | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!rateLimit) return false;
  if (rateLimit.backoffUntilMs != null) return rateLimit.backoffUntilMs > nowMs;
  if (
    rateLimit.remaining != null &&
    rateLimit.remaining <= GITHUB_RATE_LIMIT_PAUSE_THRESHOLD
  ) {
    return true;
  }
  return false;
}

export function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

// ---------------------------------------------------------------------------
// Lightweight shared user-activity tracker
// ---------------------------------------------------------------------------

const ACTIVITY_UPDATE_THROTTLE_MS = 1_000;

let lastActivityAtMs = Date.now();
let subscriberCount = 0;
let listenersAttached = false;
const activityListeners = new Set<() => void>();

function handleDomActivity(): void {
  const now = Date.now();
  if (now - lastActivityAtMs < ACTIVITY_UPDATE_THROTTLE_MS) {
    return;
  }
  lastActivityAtMs = now;
  for (const listener of activityListeners) {
    listener();
  }
}

function attachWindowListeners(): void {
  if (listenersAttached || typeof window === "undefined") return;
  listenersAttached = true;
  window.addEventListener("pointerdown", handleDomActivity, { passive: true });
  window.addEventListener("keydown", handleDomActivity, { passive: true });
  window.addEventListener("focus", handleDomActivity, { passive: true });
}

function detachWindowListeners(): void {
  if (!listenersAttached || typeof window === "undefined") return;
  listenersAttached = false;
  window.removeEventListener("pointerdown", handleDomActivity);
  window.removeEventListener("keydown", handleDomActivity);
  window.removeEventListener("focus", handleDomActivity);
}

export function getUserIdleMs(nowMs: number = Date.now()): number {
  return Math.max(0, nowMs - lastActivityAtMs);
}

export function recordUserActivity(nowMs: number = Date.now()): void {
  lastActivityAtMs = nowMs;
}

export function subscribeUserActivity(listener?: () => void): () => void {
  subscriberCount += 1;
  if (listener) {
    activityListeners.add(listener);
  }
  attachWindowListeners();

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (listener) {
      activityListeners.delete(listener);
    }
    subscriberCount = Math.max(0, subscriberCount - 1);
    if (subscriberCount === 0) {
      detachWindowListeners();
    }
  };
}
