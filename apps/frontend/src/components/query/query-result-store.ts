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

function jsonChars(raw: string | undefined, value: unknown): number {
  if (raw !== undefined) return raw.length;
  try {
    return JSON.stringify(value)?.length ?? 32;
  } catch {
    // A non-serializable adapter value should not disable the cache budget.
    return DEFAULT_RESULT_STORE_LIMITS.maxBytesPerSource;
  }
}

export function estimateResultBytes(result: QueryExecutionResult, sql = ""): number {
  let bytes = 256 + sql.length * 2;
  for (const column of result.columns) bytes += 48 + (column.name.length + column.databaseType.length) * 2;
  for (const notice of result.notices) bytes += 24 + notice.length * 2;
  for (const row of result.rows) {
    bytes += 32;
    for (const cell of row) {
      if (cell.kind === "text") bytes += 24 + cell.value.length * 2;
      else if (cell.kind === "json") bytes += 24 + jsonChars(cell.raw, cell.value) * 2;
      else bytes += 24;
    }
  }
  return bytes;
}

// Keep recent summaries addressable by ID without retaining an entire session's
// SQL. Older summaries follow the lifetime of their original canvas reference.
const MAX_RECENT_SUMMARIES = 128;
const MAX_RECENT_SQL_CHARS = 512 * 1024;

class SourceResults {
  live = new Map<string, StoredExecutionResult>();
  bytes = 0;
  recent = new Map<string, StoredExecutionResult>();
  sqlChars = 0;
  released = new WeakMap<ExecutionResultRef, StoredExecutionResult>();
}

export class QueryResultStore {
  private sources = new Map<string, SourceResults>();
  private locations = new Map<string, Set<string>>();
  private pins = new Map<string, { sourceId?: string; ids: Set<string> }>();
  // Unscoped callers can still pin IDs from multiple sources in a single call.
  private pinCounts = new Map<string, Map<string | undefined, number>>();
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
    const previous = this.limits;
    this.limits = { ...previous, ...limits };
    if (this.limits.maxResultsPerSource >= previous.maxResultsPerSource
      && this.limits.maxBytesPerSource >= previous.maxBytesPerSource) return;
    let changed = false;
    for (const sourceId of this.sources.keys()) {
      if (this.evictIfNeeded(sourceId)) changed = true;
    }
    if (changed) this.notify();
  }

  store(ref: ExecutionResultRef, result: QueryExecutionResult): StoredExecutionResult {
    const estimatedBytes = estimateResultBytes(result, ref.executedSql);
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
    const { sourceId, resultId } = ref;
    let source = this.sources.get(sourceId);
    if (!source) {
      source = new SourceResults();
      this.sources.set(sourceId, source);
    }
    const previous = source.live.get(resultId);
    if (previous) {
      // Map.set alone leaves a replacement in its original FIFO position.
      source.live.delete(resultId);
      source.bytes -= previous.estimatedBytes;
    }
    const summary = source.recent.get(resultId);
    if (summary) {
      source.recent.delete(resultId);
      source.sqlChars -= summary.ref.executedSql.length;
    }
    source.live.set(resultId, entry);
    source.bytes += estimatedBytes;
    let locations = this.locations.get(resultId);
    if (!locations) {
      locations = new Set();
      this.locations.set(resultId, locations);
    }
    locations.add(sourceId);
    this.evictIfNeeded(sourceId, resultId);
    this.notify();
    return entry;
  }

  get(sourceId: string, ref: string | ExecutionResultRef): StoredExecutionResult | undefined {
    const source = this.sources.get(sourceId);
    if (!source || (typeof ref !== "string" && ref.sourceId !== sourceId)) return undefined;
    const id = typeof ref === "string" ? ref : ref.resultId;
    return source.live.get(id) ?? source.recent.get(id)
      ?? (typeof ref !== "string" ? source.released.get(ref) : undefined);
  }

  getMany(sourceId: string, refs: readonly ExecutionResultRef[]): StoredExecutionResult[] {
    return refs
      .map((ref) => this.get(sourceId, ref))
      .filter((entry): entry is StoredExecutionResult => Boolean(entry));
  }

  pinResults(ownerKey: string, resultIds: readonly string[], sourceId?: string) {
    const previous = this.pins.get(ownerKey);
    const ids = new Set(resultIds);
    if (!ids.size) this.pins.delete(ownerKey);
    else this.pins.set(ownerKey, { sourceId, ids });
    for (const id of ids) {
      if (previous?.sourceId === sourceId && previous?.ids.has(id)) continue;
      const counts = this.pinCounts.get(id) ?? new Map<string | undefined, number>();
      counts.set(sourceId, (counts.get(sourceId) ?? 0) + 1);
      this.pinCounts.set(id, counts);
    }
    if (!previous) return;
    // Open tabs can temporarily exceed the budget. Reclaim released rows
    // immediately, even if no subsequent query ever runs on this source.
    const sources = new Set<string>();
    for (const id of previous.ids) {
      if (previous.sourceId === sourceId && ids.has(id)) continue;
      this.releasePin(id, previous.sourceId);
      for (const location of this.locations.get(id) ?? []) {
        if (previous.sourceId !== undefined && previous.sourceId !== location) continue;
        if (!this.isPinned(id, location)) sources.add(location);
      }
    }
    let changed = false;
    for (const location of sources) {
      if (this.evictIfNeeded(location)) changed = true;
    }
    if (changed) this.notify();
  }

  private releasePin(id: string, sourceId?: string) {
    const counts = this.pinCounts.get(id);
    if (!counts) return;
    const remaining = (counts.get(sourceId) ?? 1) - 1;
    if (remaining) counts.set(sourceId, remaining);
    else counts.delete(sourceId);
    if (!counts.size) this.pinCounts.delete(id);
  }

  unpinOwner(ownerKey: string) {
    this.pinResults(ownerKey, []);
  }

  isPinned(resultId: string, sourceId?: string): boolean {
    const counts = this.pinCounts.get(resultId);
    return Boolean(counts && (sourceId === undefined || counts.has(undefined) || counts.has(sourceId)));
  }

  private forgetLocation(sourceId: string, id: string) {
    const locations = this.locations.get(id);
    locations?.delete(sourceId);
    if (!locations?.size) this.locations.delete(id);
  }

  private evictIfNeeded(sourceId: string, inserting?: string): boolean {
    const source = this.sources.get(sourceId);
    if (!source) return false;
    if (source.live.size <= this.limits.maxResultsPerSource && source.bytes <= this.limits.maxBytesPerSource
      && source.recent.size <= MAX_RECENT_SUMMARIES && source.sqlChars <= MAX_RECENT_SQL_CHARS) return false;
    let changed = false;
    // Only live results participate in FIFO and the row budget. Neither the
    // byte count nor the eviction order is rebuilt from historical queries.
    for (const [id, entry] of source.live) {
      if (source.live.size <= this.limits.maxResultsPerSource && source.bytes <= this.limits.maxBytesPerSource) break;
      if (id === inserting || this.isPinned(id, sourceId)) continue;
      source.live.delete(id);
      source.bytes -= entry.estimatedBytes;
      const summary = { ...entry, result: undefined, evicted: true, estimatedBytes: 0 };
      if (entry.ref.executedSql.length > MAX_RECENT_SQL_CHARS) {
        // One large statement should not flush every other recent summary.
        source.released.set(entry.ref, summary);
        this.forgetLocation(sourceId, id);
      } else {
        source.recent.set(id, summary);
        source.sqlChars += entry.ref.executedSql.length;
      }
      changed = true;
    }
    for (const [id, entry] of source.recent) {
      if (source.recent.size <= MAX_RECENT_SUMMARIES && source.sqlChars <= MAX_RECENT_SQL_CHARS) break;
      if (this.isPinned(id, sourceId)) continue;
      source.recent.delete(id);
      source.sqlChars -= entry.ref.executedSql.length;
      source.released.set(entry.ref, entry);
      this.forgetLocation(sourceId, id);
      changed = true;
    }
    return changed;
  }

  clearSource(sourceId: string) {
    const source = this.sources.get(sourceId);
    if (source) {
      for (const id of source.live.keys()) this.forgetLocation(sourceId, id);
      for (const id of source.recent.keys()) this.forgetLocation(sourceId, id);
      this.sources.delete(sourceId);
    }
    for (const [owner, { sourceId: scope, ids }] of this.pins) {
      if (scope !== undefined && scope !== sourceId) continue;
      for (const id of ids) {
        // For legacy pins only remove IDs known to have belonged to this source.
        // Pending pins may precede their first store() on a different source.
        if (scope === undefined && (this.locations.has(id) || (!source?.live.has(id) && !source?.recent.has(id)))) continue;
        ids.delete(id);
        this.releasePin(id, scope);
      }
      if (!ids.size) this.pins.delete(owner);
    }
    this.notify();
  }

  clearAll() {
    this.sources.clear();
    this.locations.clear();
    this.pins.clear();
    this.pinCounts.clear();
    this.notify();
  }
}

export const queryResultStore = new QueryResultStore();
