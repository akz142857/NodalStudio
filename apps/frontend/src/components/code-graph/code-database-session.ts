import { createContext } from "react";
import type { DatabaseSnapshot, TableDefinition } from "../../platform/types";
import type { CodeDatabasePlatform, VerificationSample } from "../../platform/code-database";
import type { CodeReviewChanges } from "../../platform/code-review";
import { canonicalTableKey } from "../../platform/code-graph";
import type { workspaceGeneration } from "../../platform/workspace-storage";

export type SampleReceipt = VerificationSample & { label: string; at: number };

export interface ReviewOrigin {
  label: string;
  projectId: string;
  current(): boolean;
  closed: AbortSignal;
  trigger: HTMLButtonElement;
  canVerify: boolean;
  verify(): Promise<boolean>;
  publish(value?: SampleReceipt): void;
}

export interface Visit {
  origin: ReviewOrigin;
  table: TableDefinition;
  column?: string;
  binding: string;
  expired?: boolean;
  generation: ReturnType<typeof workspaceGeneration>;
}

export interface Bridge {
  api: CodeDatabasePlatform;
  sourceLabel?: string;
  snapshot: DatabaseSnapshot;
  binding: string;
  lookup(name: string): TableDefinition | undefined;
  open(origin: ReviewOrigin, table: TableDefinition, column?: string): void;
}

export const CodeDatabaseContext = createContext<Bridge | undefined>(undefined);

export function cleanRangeCheckout(state: CodeReviewChanges | undefined) {
  return Boolean(state?.git && !state.git.stagedCount && !state.git.stagedLimited && !state.limited
    && !state.localLimited && !state.files.length && !state.staged?.length && !state.unstaged?.length);
}

export function targetName(table: TableDefinition, column?: string) {
  const name = canonicalTableKey(table.key.schema, table.key.name);
  return column ? name + " / " + column : name;
}

function unsigned(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function validSample(value: VerificationSample, queryId: string, column?: string) {
  return Boolean(queryId && value?.queryId === queryId && unsigned(value.durationMs) && unsigned(value.sampled)
    && value.sampled <= 100 && (column === undefined
      ? value.nulls === null : value.nulls !== null && unsigned(value.nulls) && value.nulls <= value.sampled));
}
