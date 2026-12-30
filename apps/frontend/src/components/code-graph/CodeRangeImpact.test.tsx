import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CodeDatabasePlatform, RangeImpact } from "../../platform/code-database";
import type { CodeReviewPlatform } from "../../platform/code-review";
import { reportSnapshot as snapshot } from "../../test/schema-report-fixture";
import { cleanRangeCheckout, CodeDatabaseContext, type Bridge } from "./code-database-session";
import { CodeRangeImpact } from "./CodeRangeImpact";

afterEach(cleanup);

it("does not infer a clean checkout from an empty combined list", () => {
  const git = { branch: "topic", indexRevision: "i1", baseline: null, baselineChanged: false };
  const state = { git, files: [], limited: false };
  const change = { path: "other.sql", previousPath: null, evidence: null, kind: "added" as const, staged: true, indexOnly: true };
  expect(cleanRangeCheckout(state)).toBe(true);
  for (const dirty of [
    { git: { ...git, stagedCount: 1 } }, { git: { ...git, stagedLimited: true } },
    { localLimited: true }, { limited: true }, { staged: [change] }, { unstaged: [change] },
  ]) expect(cleanRangeCheckout({ ...state, ...dirty })).toBe(false);
});

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const impact: RangeImpact = {
  baseSha, headSha, total: 2, scanned: 1, partial: true,
  files: [{ path: "orders.sql", previousPath: "old.sql",
    before: { partial: true, tables: [{ schema: "archive", table: "orders", columns: [], candidate: true }] },
    after: { partial: false, tables: [{ schema: "public", table: "orders", columns: ["total"], candidate: false }] } }],
  calls: [{ caller: "route.ts", line: 6, callee: "service.ts", targetLine: 4, table: "orders", schema: "public", before: false }],
};

function setup(head: string = headSha) {
  const inspectRange = vi.fn<NonNullable<CodeDatabasePlatform["inspectRange"]>>().mockResolvedValue(impact);
  const open = vi.fn<Bridge["open"]>();
  const bridge: Bridge = {
    api: { inspectRange, inspect: vi.fn(), preview: vi.fn(), execute: vi.fn() },
    snapshot, binding: "data", open, lookup: name => name === "public.orders" ? snapshot.schemas[0].tables[1] : undefined,
  };
  const git = { head, branch: "topic", indexRevision: "i1", baseline: null, baselineChanged: false };
  const branchChanges = { base: baseSha, head: headSha, target: "main", files: [], limited: false };
  const changes = vi.fn<CodeReviewPlatform["changes"]>(() => Promise.resolve({ git, branchChanges, files: [], limited: false }));
  const api: CodeReviewPlatform = {
    changes, choose: vi.fn(), directory: vi.fn(), file: vi.fn(),
    current: () => Promise.resolve({ id: "tree", key: "key", name: "shop", git: "ready", baseline: head }),
    reviewRound: () => Promise.resolve({ ...git, files: [], revision: "v1", limited: false, diverged: false }),
  };
  const client = new QueryClient();
  const renderPanel = (revision = headSha, source: Bridge | undefined = bridge) => <QueryClientProvider client={client}>
    <CodeDatabaseContext.Provider value={source}>
      <CodeRangeImpact projectId="tree" api={api} git={git} sourceKey="scope" baseSha={baseSha} headSha={revision}
        target="main" limited={false} blocked={false} />
    </CodeDatabaseContext.Provider>
  </QueryClientProvider>;
  const view = render(renderPanel());
  return { inspectRange, changes, branchChanges, open,
    expand: () => fireEvent.click(screen.getByRole("button", { name: "Cross-layer impact" })),
    move: (revision: string, available = true) => view.rerender(available ? renderPanel(revision) : <CodeDatabaseContext.Provider value={undefined}>
      <CodeRangeImpact projectId="tree" api={api} sourceKey="scope" baseSha={baseSha} headSha={revision} limited={false} blocked={false} />
    </CodeDatabaseContext.Provider>),
  };
}

it("reads a committed range on demand, distinguishes both sides and restricts checks to verified checkout metadata", async () => {
  const view = setup();
  expect(view.inspectRange).not.toHaveBeenCalled();
  view.expand();
  fireEvent.click(await screen.findByRole("button", { name: "total" }));
  expect(view.inspectRange).toHaveBeenCalledWith({ projectId: "tree", baseSha, headSha, sourceId: snapshot.sourceId, snapshotId: snapshot.id });
  expect(screen.getByText(/No unique match/)).toHaveTextContent("archive.orders");
  expect(screen.getByText(/Coverage is partial/)).toBeVisible();
  expect(screen.getByText(/route.ts:6 → service.ts:4/)).toBeVisible();
  const [origin, table, column] = view.open.mock.calls[0];
  expect(column).toBe("total");
  expect(table.key.schema).toBe("public");
  expect(origin.canVerify).toBe(true);
  expect(await origin.verify()).toBe(true);
  view.branchChanges.base = "different";
  expect(await origin.verify()).toBe(false);
  view.move(headSha, false);
  expect(origin.closed.aborted).toBe(true);
  expect(screen.queryByRole("button")).toBeNull();
});

it("keeps model navigation when the PR is checked out elsewhere and rejects stale range replies", async () => {
  const view = setup("elsewhere");
  view.expand();
  fireEvent.click(await screen.findByRole("button", { name: "total" }));
  const [origin] = view.open.mock.calls[0];
  expect(origin.canVerify).toBe(false);
  expect(await origin.verify()).toBe(false);
  expect(view.changes).not.toHaveBeenCalled();
  view.move("later");
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not read");
  expect(screen.queryByRole("button", { name: "total" })).toBeNull();
});

it("discards late responses from a different range", async () => {
  const view = setup();
  let finish!: (value: RangeImpact) => void;
  view.inspectRange.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  view.expand();
  view.move("later");
  await screen.findByRole("alert");
  await act(() => Promise.resolve().then(() => finish(impact)));
  expect(screen.queryByRole("button", { name: "total" })).toBeNull();
});
