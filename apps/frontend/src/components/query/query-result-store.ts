import type { QueryExecutionResult } from "../../platform";

export type ResultOrigin = "agentDraft" | "agentDraftEdited" | "ontologyRecipe" | "manual";

export interface ExecutionResultRef {
  resultId: string;
  queryId: string;
  statementIndex: number;
  sourceId: string;
  snapshotId: string;
  connectionRevision?: string;
  origin: ResultOrigin;
  turnId?: string;
  executedSql: string;
  executedAt: string;
}

export interface StoredExecutionResult {
  ref: ExecutionResultRef;
  result?: QueryExecutionResult;
  evicted: boolean;
  estimatedBytes: number;
  summary: {
    rowCount: number;
    columnCount: number;
    durationMs: number;
    truncated: boolean;
  };
}

export interface ResultStoreLimits {
  maxResultsPerSource: number;
  maxBytesPerSource: number;
}

export const DEFAULT_RESULT_STORE_LIMITS: ResultStoreLimits = {
  maxResultsPerSource: 20,
  maxBytesPerSource: 32 * 1024 * 1024,
};

export function estimateResultBytes(result: QueryExecutionResult): number {
  let bytes = 256 + result.columns.length * 48;
  for (const row of result.rows) {
    bytes += 32;
    for (const cell of row) {
      if (cell.kind === "text") bytes += 24 + cell.value.length * 2;
      else if (cell.kind === "json") bytes += 24 + (cell.raw?.length ?? 32) * 2;
      else bytes += 24;
    }
  }
  return bytes;
}

export class QueryResultStore {
  private entries = new Map<string, StoredExecutionResult>();
  private orderBySource = new Map<string, string[]>();
  private pins = new Map<string, Set<string>>();
  private listeners = new Set<() => void>();
  private version = 0;
  private limits: ResultStoreLimits;

  constructor(limits: ResultStoreLimits = DEFAULT_RESULT_STORE_LIMITS) {
    this.limits = limits;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getVersion = (): number => this.version;

  private notify() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  setLimits(limits: Partial<ResultStoreLimits>) {
    this.limits = { ...this.limits, ...limits };
  }

  store(ref: ExecutionResultRef, result: QueryExecutionResult): StoredExecutionResult {
    const estimatedBytes = estimateResultBytes(result);
    const entry: StoredExecutionResult = {
      ref,
      result,
      evicted: false,
      estimatedBytes,
      summary: {
        rowCount: result.rowCount,
        columnCount: result.columns.length,
        durationMs: result.durationMs,
        truncated: result.truncated,
      },
    };
    this.entries.set(ref.resultId, entry);
    const list = this.orderBySource.get(ref.sourceId) ?? [];
    const filtered = list.filter((id) => id !== ref.resultId);
    filtered.push(ref.resultId);
    this.orderBySource.set(ref.sourceId, filtered);
    this.evictIfNeeded(ref.sourceId);
    this.notify();
    return entry;
  }

  get(sourceId: string, resultId: string): StoredExecutionResult | undefined {
    const entry = this.entries.get(resultId);
    if (!entry || entry.ref.sourceId !== sourceId) return undefined;
    return entry;
  }

  getMany(sourceId: string, refs: readonly ExecutionResultRef[]): StoredExecutionResult[] {
    return refs
      .map((ref) => this.get(sourceId, ref.resultId))
      .filter((entry): entry is StoredExecutionResult => Boolean(entry));
  }

  pinResults(ownerKey: string, resultIds: readonly string[]) {
    if (!resultIds.length) {
      this.pins.delete(ownerKey);
    } else {
      this.pins.set(ownerKey, new Set(resultIds));
    }
  }

  unpinOwner(ownerKey: string) {
    this.pins.delete(ownerKey);
  }

  isPinned(resultId: string): boolean {
    for (const pinned of this.pins.values()) {
      if (pinned.has(resultId)) return true;
    }
    return false;
  }

  private evictIfNeeded(sourceId: string) {
    const list = this.orderBySource.get(sourceId);
    if (!list) return;
    const liveEntries = () => list
      .map((id) => this.entries.get(id))
      .filter((entry): entry is StoredExecutionResult => Boolean(entry && !entry.evicted));

    let live = liveEntries();
    let totalBytes = live.reduce((sum, entry) => sum + entry.estimatedBytes, 0);

    for (const candidate of live) {
      if (live.length <= this.limits.maxResultsPerSource && totalBytes <= this.limits.maxBytesPerSource) break;
      if (this.isPinned(candidate.ref.resultId)) continue;
      // Never evict the very latest inserted result in this call.
      if (candidate.ref.resultId === list[list.length - 1]) continue;
      this.entries.set(candidate.ref.resultId, {
        ...candidate,
        result: undefined,
        evicted: true,
        estimatedBytes: 0,
      });
      totalBytes -= candidate.estimatedBytes;
      live = live.filter((item) => item.ref.resultId !== candidate.ref.resultId);
    }
  }

  clearSource(sourceId: string) {
    const ids = this.orderBySource.get(sourceId) ?? [];
    for (const id of ids) this.entries.delete(id);
    this.orderBySource.delete(sourceId);
    this.notify();
  }

  clearAll() {
    this.entries.clear();
    this.orderBySource.clear();
    this.pins.clear();
    this.notify();
  }
}

export const queryResultStore = new QueryResultStore();
