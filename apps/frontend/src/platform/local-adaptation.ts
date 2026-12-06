import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "./desktop-invoke";

export type AdaptationScope =
  | { type: "database" | "server"; sourceId: string }
  | { type: "repository"; repoKey: string }
  | { type: "commands" };

type SignalKind = "table" | "database" | "file" | "command" | "filterColumn" | "sqlColumn" | "cooccurrence" | "aliasChoice";
interface SignalInput {
  scope: AdaptationScope;
  kind: SignalKind;
  group?: string;
}

interface Observation extends SignalInput {
  key: string;
}

interface Signal {
  key: string;
  score: number;
  lastUsedMs: number;
}

export const databaseAdaptation = (sourceId: string | undefined): AdaptationScope | undefined =>
  sourceId ? { type: "database", sourceId } : undefined;
export const serverAdaptation = (sourceId: string | undefined): AdaptationScope | undefined =>
  sourceId ? { type: "server", sourceId } : undefined;

export const LocalAdaptationEnabled = createContext(false);

const emptySignals: readonly Signal[] = [];
const emptyScores: ReadonlyMap<string, number> = new Map();
const states = new Map<string, { signals: readonly Signal[]; expires: number; request: number }>();
const consumers = new Map<string, number>();
const listeners = new Set<() => void>();
const pending = new Map<string, Observation>();
let timer: ReturnType<typeof setTimeout> | undefined;
let writes = Promise.resolve();
let requestId = 0;
let epoch = 0;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  for (const listener of listeners) listener();
}

function refresh(key: string, force = false) {
  if (!force && (states.get(key)?.expires ?? 0) > Date.now()) return;
  const request = ++requestId;
  states.set(key, { signals: states.get(key)?.signals ?? emptySignals, expires: Date.now() + 30_000, request });
  void invoke<Signal[]>("adaptation_signals", { input: JSON.parse(key) as SignalInput }).then((signals) => {
    if (states.get(key)?.request !== request) return;
    states.set(key, { signals, expires: Date.now() + 30_000, request });
    notify();
  }).catch(() => {
    if (states.get(key)?.request !== request) return;
    states.delete(key);
    notify();
  });
  // Keep active subscriptions and bound the number of idle scopes held in memory.
  if (states.size > 128) {
    const unused = [...states.keys()].filter((entry) => !consumers.has(entry));
    for (const entry of unused.slice(0, states.size - 128)) states.delete(entry);
  }
}

function serialize(operation: () => Promise<void>) {
  const task = writes.then(operation);
  writes = task.catch(() => undefined);
  return task;
}

function flush() {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  if (!pending.size) return;
  const flushEpoch = epoch;
  const observations = [...pending.values()];
  pending.clear();
  void serialize(async () => {
    if (epoch !== flushEpoch) return;
    for (let offset = 0; offset < observations.length; offset += 20) {
      if (epoch !== flushEpoch) return;
      await invoke("adaptation_record", { observations: observations.slice(offset, offset + 20) });
    }
    if (epoch !== flushEpoch) return;
    const changed = new Set<string>();
    for (const { scope, kind, group, key } of observations) {
      changed.add(JSON.stringify({ scope, kind, group }));
      if (kind === "cooccurrence" && group) {
        changed.add(JSON.stringify({ scope, kind, group: key }));
      }
    }
    for (const key of changed) {
      if (consumers.has(key)) refresh(key, true);
      else states.delete(key);
    }
  }).catch(() => undefined);
}

export function recordAdaptation(scope: AdaptationScope | undefined, kind: SignalKind, key: string, group?: string) {
  if (!scope || !key || !isTauri()) return;
  const item = { scope, kind, group, key };
  pending.set(JSON.stringify(item), item);
  if (pending.size >= 20) flush();
  else timer ??= setTimeout(flush, 3_000);
}

export function invalidateAdaptation() {
  states.clear();
  notify();
}

export function listenForSqlAdaptation() {
  if (!isTauri()) return () => undefined;
  const listener = listen<string>("local-adaptation-updated", ({ payload: sourceId }) => {
    for (const key of new Set([...states.keys(), ...consumers.keys()])) {
      const input = JSON.parse(key) as SignalInput;
      if (input.scope.type !== "database" || input.scope.sourceId !== sourceId
        || !["table", "sqlColumn", "cooccurrence"].includes(input.kind)) continue;
      if (consumers.has(key)) refresh(key, true);
      else states.delete(key);
    }
  });
  void listener.catch(() => undefined);
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") flush();
  };
  const onPageHide = () => { flush(); };
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);
  return () => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onPageHide);
    void listener.then((unlisten) => unlisten()).catch(() => undefined);
  };
}

export function discardPendingAdaptation() {
  epoch += 1;
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  pending.clear();
  invalidateAdaptation();
}

export function discardAdaptationForSource(sourceIds: string | readonly string[]) {
  const targets = new Set(typeof sourceIds === "string" ? [sourceIds] : sourceIds);
  if (!targets.size) return;
  for (const [key, item] of pending) {
    if ((item.scope.type === "database" || item.scope.type === "server") && targets.has(item.scope.sourceId)) {
      pending.delete(key);
    }
  }
  if (!pending.size && timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
  let changed = false;
  for (const key of [...states.keys()]) {
    const input = JSON.parse(key) as SignalInput;
    if ((input.scope.type === "database" || input.scope.type === "server") && targets.has(input.scope.sourceId)) {
      states.delete(key);
      changed = true;
    }
  }
  if (changed) notify();
}

export async function resetLocalAdaptation() {
  if (!isTauri()) return 0;
  let count = 0;
  discardPendingAdaptation();
  await serialize(async () => { count = await invoke<number>("clear_regenerable_cache"); });
  epoch += 1;
  invalidateAdaptation();
  return count;
}

export async function forgetAdaptation(scope: AdaptationScope, key: string) {
  if (!isTauri()) return;
  const forgetEpoch = epoch;
  const input = { scope, kind: "table" as const };
  pending.delete(JSON.stringify({ ...input, group: undefined, key }));
  await serialize(() => invoke("adaptation_forget", { input, key }));
  if (epoch !== forgetEpoch) return;
  const id = JSON.stringify(input);
  const current = states.get(id);
  if (current) {
    states.set(id, { ...current, signals: current.signals.filter((signal) => signal.key !== key), request: ++requestId, expires: 0 });
    notify();
  }
  if (consumers.has(id)) refresh(id, true);
}

export function useAdaptation(scope: AdaptationScope | undefined, kind: SignalKind, group?: string, active = true) {
  const enabled = useContext(LocalAdaptationEnabled) && isTauri() && active;
  const id = enabled && scope ? JSON.stringify({ scope, kind, group }) : "";
  useEffect(() => {
    if (!id) return;
    consumers.set(id, (consumers.get(id) ?? 0) + 1);
    refresh(id);
    return () => {
      const count = (consumers.get(id) ?? 0) - 1;
      if (count > 0) consumers.set(id, count);
      else consumers.delete(id);
    };
  }, [id]);
  const signals = useSyncExternalStore(subscribe, () => states.get(id)?.signals ?? emptySignals, () => emptySignals);
  const scores = useMemo(() => signals.length ? new Map(signals.map(({ key, score }) => [key, score])) : emptyScores, [signals]);
  return { enabled: Boolean(id), signals, scores };
}

export function textMatchTier(query: string, names: readonly string[]): number {
  if (!query || names.includes(query)) return 0;
  return names.some((name) => name.startsWith(query)) ? 1 : 2;
}
