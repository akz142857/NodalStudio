import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CodeDatabasePlatform, VerificationSample } from "../../platform/code-database";
import type { CodeReviewPlatform, CodeRoundSnapshot } from "../../platform/code-review";
import type { DataSourceProfile } from "../../platform/types";
import { selectWorkspaceGeneration } from "../../platform/workspace-storage";
import { reportSnapshot as snapshot } from "../../test/schema-report-fixture";
import { CodeReferenceLinks, type ReferenceOrigin } from "./CodeReferenceLinks";
import { CodeDatabaseContext, validSample } from "./code-database-session";
import { useCodeDatabaseReview } from "./use-code-database-review";

const db: DataSourceProfile = {
  id: snapshot.sourceId, displayName: "Order staging", databaseType: "postgreSql", database: "Commerce",
  host: "example.test", username: "reader", port: 5432, sslMode: "require",
  createdAt: snapshot.capturedAt, updatedAt: snapshot.capturedAt,
};
const button = (name: string) => screen.getByRole("button", { name });
const sql = "SELECT COUNT(*) FROM (SELECT t.total FROM public.orders AS t LIMIT 100) AS sample_rows";
const version = (text: string) => ({ state: "text" as const, text });

afterEach(() => {
  cleanup();
  selectWorkspaceGeneration(null);
});

function harness(round = false, restrictions: { latest?: boolean; offline?: boolean; profile?: DataSourceProfile } = {}) {
  const inspect = vi.fn<CodeDatabasePlatform["inspect"]>().mockResolvedValue({
    before: { tables: [{ schema: "archive", table: "orders", columns: [], candidate: true }], partial: true },
    after: { tables: [{ schema: "public", table: "orders", columns: ["total"], candidate: false }], partial: false },
  });
  const preview = vi.fn<CodeDatabasePlatform["preview"]>().mockResolvedValue({ sql, binding: "checked" });
  const execute = vi.fn<CodeDatabasePlatform["execute"]>((target, register) => {
    register();
    return Promise.resolve({ queryId: target.queryId, sampled: 80, durationMs: 20, nulls: target.column ? 3 : null });
  });
  const cancelQuery = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const locate = vi.fn();
  const validate = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const checkout: CodeRoundSnapshot = {
    head: "head", branch: "main", revision: "v1", indexRevision: "index", limited: false, diverged: false,
    files: [{ path: "orders.sql", dirty: true, digest: "new", after: version("working"), before: version("head") }],
  };
  const reviewRound = vi.fn<NonNullable<CodeReviewPlatform["reviewRound"]>>(() => Promise.resolve({ ...checkout }));
  const project = { id: "project", key: "tree", name: "shop", git: "ready", baseline: "head" } as const;
  const api: CodeReviewPlatform = {
    reviewRound, current: () => Promise.resolve(project), file: vi.fn(), directory: vi.fn(), changes: vi.fn(), choose: vi.fn(),
  };
  const platform = { codeDatabase: { inspect, preview, execute }, cancelQuery };
  function Workspace({ location, profile }: { location: string; profile: DataSourceProfile }) {
    const [mode, navigate] = useState<string>("code");
    const { bridge, surface } = useCodeDatabaseReview({
      platform, snapshot, profile, mode, environment: "staging", offline: false, querySupported: true, latest: true,
      projectId: project.id, navigate, ...restrictions, locate(table, col) { locate(table, col); navigate("explore"); },
    });
    const source: ReferenceOrigin = {
      api, projectId: project.id, branch: "main", head: "head", indexRevision: "index", path: "orders.sql", key: location,
      round: round ? { revision: "v1", before: version("handoff"), after: version("repaired"), validate, line: 7 } : undefined,
    };
    return <>
      <CodeDatabaseContext.Provider value={bridge}>
        <div hidden={mode !== "code"}>
          <CodeReferenceLinks source={source} tables={round ? undefined : ["public.customers", "unknown.orders"]} />
        </div>
      </CodeDatabaseContext.Provider>
      {surface}
    </>;
  }
  const client = new QueryClient();
  const app = (location = "one", profile = db) => <QueryClientProvider client={client}>
    <Workspace location={location} profile={profile} />
  </QueryClientProvider>;
  const view = render(app());
  const prepare = async () => {
    if (round) fireEvent.click(screen.getByText(/Tables and columns in this file/));
    const link = await screen.findByRole("button", { name: "total" });
    link.focus();
    fireEvent.click(link);
    fireEvent.click(button("Prepare read-only check"));
    await screen.findByText(sql);
    return link;
  };
  return { inspect, preview, execute, cancelQuery, reviewRound, validate, locate, checkout, prepare,
    move: (name: string, profile?: DataSourceProfile) => view.rerender(app(name, profile)) };
}

it("opens the exact field, confirms the preview once and returns only aggregate evidence to the original Code selection", async () => {
  const view = harness();
  expect(await screen.findByRole("button", { name: "public.customers" })).toBeVisible();
  expect(screen.getByText(/unknown.orders/)).toHaveTextContent("No unique match");
  const link = await view.prepare();
  expect(view.locate).toHaveBeenCalledWith(snapshot.schemas[0].tables[1], "total");
  expect(view.reviewRound).toHaveBeenCalledWith("project", { paths: ["orders.sql"], previousHead: "head", singleFile: true });
  expect(view.inspect).toHaveBeenCalledWith(expect.objectContaining({ before: "head", after: "working", path: "orders.sql" }));
  expect(view.preview).toHaveBeenCalledWith(expect.objectContaining({
    sourceId: db.id, snapshotId: snapshot.id, connectionRevision: db.updatedAt, table: "orders", column: "total",
  }));
  expect(view.execute).not.toHaveBeenCalled();
  fireEvent.click(button("Run read-only check"));
  await within(screen.getByRole("dialog")).findByText("80 rows sampled · 3 nulls");
  expect(view.execute).toHaveBeenCalledOnce();
  expect(view.execute.mock.calls[0][0]).toMatchObject({ sql, binding: "checked", schema: "public", column: "total" });
  fireEvent.click(button("Back to Code"));
  await waitFor(() => expect(link).toHaveFocus());
  expect(screen.getByText("80 rows sampled · 3 nulls")).toBeVisible();
  expect(screen.queryByText(sql)).toBeNull();
  view.move("next");
  expect(screen.queryByText("80 rows sampled · 3 nulls")).toBeNull();
});

it("loads round sides on demand without reading the whole local diff and rechecks the comment at execution", async () => {
  const view = harness(true);
  expect(view.inspect).not.toHaveBeenCalled();
  await view.prepare();
  expect(view.inspect).toHaveBeenCalledWith(expect.objectContaining({ before: "handoff", after: "repaired" }));
  expect(view.reviewRound).not.toHaveBeenCalled();
  view.validate.mockResolvedValueOnce(false);
  fireEvent.click(button("Run read-only check"));
  expect(await screen.findByRole("alert")).toHaveTextContent("changed");
  expect(view.execute).not.toHaveBeenCalled();
});

it("waits for the file revision before linking graph targets and distinguishes the graph from the open file", async () => {
  const view = harness();
  expect(screen.queryByRole("button", { name: "public.customers" })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "public.customers" }));
  expect(view.locate).toHaveBeenCalledWith(snapshot.schemas[0].tables[0], undefined);
  expect(screen.getAllByText(/All local changes · Includes calls/).filter(el => !el.closest("[hidden]"))).toHaveLength(1);
  expect(screen.queryByText(/· orders.sql/)).toBeNull();
});

it("keeps a partial checkout inspectable without offering a check", async () => {
  const view = harness();
  view.checkout.limited = true;
  view.move("partial");
  fireEvent.click(await screen.findByRole("button", { name: "total" }));
  expect(screen.getByRole("status")).toHaveTextContent("Cannot confirm");
  expect(screen.queryByText("Prepare read-only check")).toBeNull();
});

it("rejects a draft without an identity binding", async () => {
  const view = harness();
  view.preview.mockResolvedValueOnce({ sql, binding: "" });
  fireEvent.click(await screen.findByRole("button", { name: "total" }));
  fireEvent.click(button("Prepare read-only check"));
  expect(await screen.findByRole("alert")).toHaveTextContent(/Could not complete/);
  expect(screen.queryByText("Run read-only check")).toBeNull();
  expect(view.execute).not.toHaveBeenCalled();
});

it("blocks a changed checkout before running, without trusting the open preview", async () => {
  const view = harness();
  await view.prepare();
  view.checkout.revision = "new-index";
  fireEvent.click(button("Run read-only check"));
  expect(await screen.findByRole("alert")).toHaveTextContent("changed");
  expect(view.execute).not.toHaveBeenCalled();
});

it("checks the working tree again after execution and discards a late result", async () => {
  const view = harness(true);
  await view.prepare();
  view.execute.mockImplementationOnce(input => {
    view.checkout.revision = "modified";
    return Promise.resolve({ queryId: input.queryId, sampled: 2, nulls: 1, durationMs: 1 });
  });
  fireEvent.click(button("Run read-only check"));
  expect(await screen.findByRole("alert")).toHaveTextContent("changed");
  fireEvent.click(button("Back to Code"));
  expect(screen.queryByText(/rows sampled/)).toBeNull();
});

it("cancels even if registration comes after the user returns, ignoring the late result", async () => {
  const view = harness(true);
  await view.prepare();
  let finish!: () => void;
  view.execute.mockImplementationOnce((input, registered) => new Promise(resolve => {
    finish = () => {
      registered();
      resolve({ queryId: input.queryId, sampled: 42, nulls: 0, durationMs: 5 });
    };
  }));
  fireEvent.click(button("Run read-only check"));
  await waitFor(() => expect(view.execute).toHaveBeenCalledOnce());
  fireEvent.click(button("Back to Code"));
  await act(async () => { finish(); await Promise.resolve(); });
  expect(view.cancelQuery).toHaveBeenCalledWith(view.execute.mock.calls[0][0].queryId);
  expect(screen.queryByText(/rows sampled/)).toBeNull();
});

it.each([
  [{ latest: false }, /latest snapshot/],
  [{ offline: true }, /offline/],
  [{ profile: { ...db, serverSourceId: "missing" } }, /connection/],
] as const)("still allows Model inspection when execution is unavailable (%j)", async (options, expected) => {
  const view = harness(false, options);
  fireEvent.click(await screen.findByRole("button", { name: "total" }));
  expect(screen.getByRole("status")).toHaveTextContent(expected);
  expect(view.locate).toHaveBeenCalledOnce();
  expect(view.preview).not.toHaveBeenCalled();
  expect(screen.queryByText("Prepare read-only check")).toBeNull();
});

it("accepts a refreshed, deduplicated snapshot only after native validation succeeds", async () => {
  const view = harness(false, { profile: { ...db, updatedAt: "2026-11-05T00:00:00Z" } });
  view.preview.mockRejectedValueOnce("stale");
  fireEvent.click(await screen.findByRole("button", { name: "total" }));
  fireEvent.click(button("Prepare read-only check"));
  expect(await screen.findByRole("alert")).toHaveTextContent(/changed/);
  fireEvent.click(button("Retry"));
  await screen.findByText(sql);
  expect(view.execute).not.toHaveBeenCalled();
});

it("expires a prepared draft when its source is replaced", async () => {
  const view = harness(true);
  await view.prepare();
  view.move("another-comment");
  expect(screen.getByRole("status")).toHaveTextContent("changed");
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).queryByText("Run read-only check")).toBeNull();
  expect(button("Back to Code")).toHaveFocus();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(view.execute).not.toHaveBeenCalled();
});

it("expires an open check on an endpoint switch even when the profile revision is reused", async () => {
  const view = harness();
  await view.prepare();
  const next = { ...db, host: "replacement.test" };
  view.move("one", next);
  expect(screen.getByRole("status")).toHaveTextContent("changed");
  expect(screen.queryByText(sql)).toBeNull();
  expect(view.execute).not.toHaveBeenCalled();
});

it("cancels a registered check if the SSH destination changes and ignores its late response", async () => {
  const view = harness();
  await view.prepare();
  let finish!: () => void;
  view.execute.mockImplementationOnce((input, registered) => new Promise(resolve => {
    registered();
    finish = () => resolve({ queryId: input.queryId, sampled: 42, nulls: 0, durationMs: 5 });
  }));
  fireEvent.click(button("Run read-only check"));
  await waitFor(() => expect(view.execute).toHaveBeenCalledOnce());
  view.move("one", { ...db, security: {
    tls: {}, ssh: { host: "relay.test", port: 22, username: "reader", authentication: "agent" },
  } });
  expect(view.cancelQuery).toHaveBeenCalledWith(view.execute.mock.calls[0][0].queryId);
  await act(async () => { finish(); await Promise.resolve(); });
  expect(screen.getByRole("status")).toHaveTextContent("changed");
  fireEvent.click(button("Back to Code"));
  expect(screen.queryByText(/rows sampled/)).toBeNull();
});

it("does not attribute a completed sample to a new endpoint with the same ID and timestamp", async () => {
  const view = harness();
  await view.prepare();
  fireEvent.click(button("Run read-only check"));
  await within(screen.getByRole("dialog")).findByText("80 rows sampled · 3 nulls");
  fireEvent.click(button("Back to Code"));
  view.move("one", { ...db });
  expect(screen.getByText("80 rows sampled · 3 nulls")).toBeVisible();
  view.move("one", { ...db, host: "replacement.test" });
  expect(screen.queryByText(/rows sampled/)).toBeNull();
  view.move("one", db);
  expect(screen.queryByText(/rows sampled/)).toBeNull();
});

it("accepts only a matching aggregate with bounded integer counts", () => {
  const value: VerificationSample = { queryId: "q", sampled: 100, nulls: 20, durationMs: 12 };
  expect(validSample(value, "q", "total")).toBe(true);
  expect(validSample({ ...value, sampled: 0, nulls: 0 }, "q", "total")).toBe(true);
  expect(validSample({ ...value, nulls: null }, "q")).toBe(true);
  expect(validSample(value, "other", "total")).toBe(false);
  expect(validSample(value, "q")).toBe(false);
  for (const sampled of [-1, 0.5, 101, Infinity, NaN]) expect(validSample({ ...value, sampled }, "q", "total")).toBe(false);
  for (const nulls of [-1, 1.5, 101, null]) expect(validSample({ ...value, nulls }, "q", "total")).toBe(false);
});
