import { createStore, type StoreApi } from "zustand";
import type { MySqlViewAlgorithm, SqlSecurityType, ViewCheckOption, ViewDefinition } from "../../platform/types";
import type { ObjectEditorHistory } from "./ObjectSqlEditor";

export type ViewDesignerTab = "editor" | "advanced" | "sql" | "dependencies";

export interface ViewDraft {
  schema: string;
  name: string;
  query: string;
  materialized: boolean;
  algorithm: MySqlViewAlgorithm;
  definer: string;
  securityType: SqlSecurityType;
  checkOption: ViewCheckOption;
  securityInvoker: boolean;
  securityBarrier: boolean;
  withData: boolean;
  comment: string;
}

interface ViewEdits {
  pending?: { draft: ViewDraft; baseline: ViewDraft; target: string };
  activeTab: ViewDesignerTab;
  wrap: boolean;
  editor: ObjectEditorHistory;
  executing: boolean;
  // Bridge a save receipt until that connection has accepted its new snapshot.
  committed?: { view: ViewDefinition; snapshotId: string; target: string };
  feedback?: { tone: "positive" | "warning" | "danger"; message: string };
}

// Owned by an open view tab. Neither SQL nor undo history belongs in persisted tab metadata.
export type ViewEditSession = StoreApi<ViewEdits>;

export function createViewEditSession(): ViewEditSession {
  return createStore<ViewEdits>(() => ({ activeTab: "editor", wrap: true, editor: { current: null }, executing: false }));
}
