import { createStore, useStore, type StoreApi } from "zustand";
import type { NetworkKeyPredicate, NetworkTableSaveError } from "../../platform/types";
import type { SqliteTableColumn, SqliteTableData, SqliteRowIdentity, SqliteValue } from "../../platform/sqlite-table";
import type { NetworkRowDraft } from "./network-table-draft";

type EditableRow = SqliteTableData["rows"][number] & { identity: SqliteRowIdentity };
type Fields = Map<number, SqliteValue>;
export type SqliteDraft =
  | { kind: "insert"; fields: Fields }
  | { kind: "update"; original: EditableRow; fields: Fields }
  | { kind: "delete"; original: EditableRow; previous?: Fields };

interface SqliteBatch {
  version: string;
  columns: SqliteTableColumn[];
  drafts: Map<string, SqliteDraft>;
}

export interface TableEditScope {
  key: string;
  label: string;
  /** Ordered result columns, declared column metadata and the selected row key. */
  layout?: string;
}

export interface NetworkSaveReview extends Pick<NetworkTableSaveError, "operationId"> {
  kind: Extract<NetworkTableSaveError["kind"], "outcomeUnknown" | "partialWritePossible">;
  statements: string[];
  keys: (NetworkKeyPredicate[] | undefined)[];
}

interface TableEdits {
  owner?: TableEditScope;
  drafts: Map<string, NetworkRowDraft>;
  discardedDrafts?: Map<string, NetworkRowDraft>;
  batch?: SqliteBatch;
  discardedBatch?: SqliteBatch;
  saving: boolean;
  saveError?: string;
  // Retain the attempted SQL for local comparison only. Never serialize it or reuse it for a save.
  saveReview?: NetworkSaveReview;
}

// Open tabs own these stores. Row values must never enter serialized tab metadata.
export type TableEditSession = StoreApi<TableEdits>;

function emptyEdits(): TableEdits {
  return { drafts: new Map(), saving: false };
}

export function createTableEditSession(): TableEditSession {
  return createStore<TableEdits>(emptyEdits);
}

export function useTableEdits(store: TableEditSession, scope: TableEditScope) {
  const current = useStore(store);
  const owner = current.owner;
  const sameTarget = owner?.key === scope.key;
  const waiting = sameTarget && owner.layout !== undefined && scope.layout === undefined;
  const blocked = owner && !waiting && (!sameTarget || owner.layout !== scope.layout) ? owner : undefined;

  // A change of connection can reuse the same source and table IDs. Keep the old
  // batch (including Undo Discard) isolated until its owner returns or it is discarded.
  function update(patch: Partial<TableEdits> | ((state: TableEdits) => Partial<TableEdits>)) {
    store.setState((previous) => {
      if (previous.owner && (previous.owner.key !== scope.key || previous.owner.layout !== scope.layout)) return previous;
      const next = { ...previous, ...(typeof patch === "function" ? patch(previous) : patch) };
      const retained = next.drafts.size || next.discardedDrafts || next.batch || next.discardedBatch || next.saving;
      return retained ? { ...next, owner: previous.owner ?? scope } : emptyEdits();
    }, true);
  }

  function discardBlocked() {
    if (blocked && !current.saving && store.getState() === current) store.setState(emptyEdits(), true);
  }

  return {
    edits: blocked || waiting ? store.getInitialState() : current,
    saveReview: blocked ? undefined : current.saveReview,
    retained: Boolean(current.owner),
    blocked,
    saving: current.saving,
    update,
    discardBlocked,
  };
}
