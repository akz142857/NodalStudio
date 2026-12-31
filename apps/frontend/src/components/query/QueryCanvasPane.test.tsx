import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { defaultEffectiveSettings, getPlatform } from "../../platform";
import { reportSnapshot } from "../../test/schema-report-fixture";
import { QueryCanvasPane } from "./QueryCanvasPane";
import { queryResultStore, type ExecutionResultRef } from "./query-result-store";

afterEach(() => queryResultStore.clearAll());

it("shows the released row count for an old turn after its result ID leaves the recent cache", () => {
  const { sourceId, id: snapshotId, fingerprint: snapshotFingerprint, capturedAt: snapshotCapturedAt } = reportSnapshot;
  const ref: ExecutionResultRef = {
    sourceId, snapshotId, queryId: "first", resultId: "first:0", executedSql: "SELECT id FROM orders",
    executedAt: snapshotCapturedAt, statementIndex: 0, origin: "manual",
  };
  const result = {
    queryId: ref.queryId, rowCount: 1, durationMs: 10, truncated: false, notices: [],
    columns: [{ name: "id", databaseType: "INT" }], rows: [[{ kind: "number" as const, value: 42 }]],
  };
  queryResultStore.store(ref, result);
  for (let i = 0; i < 200; i++) {
    const queryId = String(i);
    queryResultStore.store({ ...ref, queryId, resultId: queryId + ":0" }, { ...result, queryId });
  }
  expect(queryResultStore.get(sourceId, ref.resultId)).toBeUndefined();
  const run = vi.fn();
  render(<QueryCanvasPane
    platform={getPlatform()} snapshot={reportSnapshot} settings={defaultEffectiveSettings()}
    semantics={{ annotations: [], orphanedAnnotations: [], domainGroups: [], savedViews: [], layout: null,
      logicalRelationships: [], ignoredRelationshipInferences: [] }}
    domainId="all" latest configured canDraftSql semanticBinding="binding"
    turn={{
      sourceId, snapshotId, snapshotFingerprint, snapshotCapturedAt, isHistoricalSnapshot: false,
      taskKind: "draft_sql", userText: "Orders", boundTables: [], status: "answered", remote: { phase: "idle" },
      semanticBinding: "binding", resultRefs: [ref], trace: [], turnId: "turn", attemptId: "attempt", generation: 0,
    }}
    onInspectTable={vi.fn()} onCheckRelationships={vi.fn()} onDraftWithTables={vi.fn()}
    onChooseClarificationTable={vi.fn()} onUpdateGoalBrief={vi.fn()} onConfirmSend={vi.fn()}
    onCancelRemote={vi.fn()} onRetryPrepare={vi.fn()} onUseSql={vi.fn()} onOpenSettings={vi.fn()} onRunSql={run}
  />);
  expect(screen.getByText(/Result rows were released from memory \(1 rows · 1 columns\)/)).toBeVisible();
  expect(run).not.toHaveBeenCalled();
});
