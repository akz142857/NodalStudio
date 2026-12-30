import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { codeReviewPrDiffFiles, type PrDiffSummary } from "../../platform/github";
import { selectWorkspaceGeneration, workspaceStorage } from "../../platform/workspace-storage";
import { usePrRange } from "./use-pr-range";

vi.mock("../../platform/github", () => ({ codeReviewPrDiffFiles: vi.fn() }));
const files = vi.mocked(codeReviewPrDiffFiles);
const baseSha = "a".repeat(40);
const mergeBaseSha = "b".repeat(40);
const reviewed = "c".repeat(40);
const latest = "d".repeat(40);
const entry = { path: "sensitive.sql", previousPath: null, status: "added", additions: 2, deletions: 0 };
const first = { baseSha, mergeBaseSha, headSha: reviewed, files: [entry] };
const full = { ...first, headSha: latest };
const delta = { baseSha: reviewed, mergeBaseSha: reviewed, headSha: latest, files: [] };
const coordinates = { host: "github.com", owner: "owner", repo: "repo", number: 42 };
const key = "nodalstudio:code-review:pr-range-v1:" + JSON.stringify(["stable", "checkout", "github.com", "owner", "repo", 42]);
const record = "Mark head reviewed locally";
const since = "Since last review";

afterEach(() => {
  cleanup();
  files.mockReset();
  vi.restoreAllMocks();
  localStorage.clear();
  selectWorkspaceGeneration(null);
});

function Workspace({ summary, tree, number, refreshing }: { summary: PrDiffSummary; tree: string; number: number; refreshing: boolean }) {
  const comparison = usePrRange("project", "stable", tree, { ...coordinates, ...summary, number }, summary, refreshing);
  return <>
    {comparison.controls}
    <output data-testid="range">{comparison.incremental ? "delta" : "full"} {comparison.summary?.files.map(f => f.path).join(",")}</output>
  </>;
}

function harness() {
  const client = new QueryClient();
  const app = (summary: PrDiffSummary = full, tree = "checkout", number = 42, refreshing = false) => <QueryClientProvider client={client}>
    <Workspace summary={summary} tree={tree} number={number} refreshing={refreshing} />
  </QueryClientProvider>;
  const view = render(app(first));
  fireEvent.click(screen.getByText(record));
  return (...args: Parameters<typeof app>) => view.rerender(app(...args));
}

it("persists only version metadata for one checkout and PR, and never advances on toggling or empty net changes", async () => {
  const move = harness();
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ baseSha, mergeBaseSha, headSha: reviewed });
  expect(screen.getByText(/No commits since/)).toBeVisible();
  move(full, "other");
  expect(screen.queryByText(since)).toBeNull();
  move(full, "checkout", 60);
  expect(screen.queryByText(since)).toBeNull();
  move();
  files.mockResolvedValueOnce(delta);
  expect(files).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(since));
  await screen.findByText(/Read-only comparison/);
  expect(files).toHaveBeenCalledWith("project", reviewed, latest);
  expect(screen.getByTestId("range")).toHaveTextContent(/^delta$/);
  expect(screen.queryByText(record)).toBeNull();
  fireEvent.click(screen.getByText("Full PR"));
  expect(screen.getByTestId("range")).toHaveTextContent("full sensitive.sql");
  expect(localStorage.getItem(key)).not.toContain(latest);
  fireEvent.click(screen.getByText(record));
  expect(localStorage.getItem(key)).toContain(latest);
  act(() => selectWorkspaceGeneration("new"));
  expect(screen.getByText(record)).toBeVisible();
});

it("keeps reverted deletions and renamed paths visible only in the selected range", async () => {
  const move = harness();
  move({ ...full, files: [] });
  files.mockResolvedValueOnce({ ...delta, files: [
    { ...entry, status: "deleted" }, { ...entry, status: "renamed", previousPath: "old.sql", path: "renamed.sql" },
  ] });
  fireEvent.click(screen.getByText(since));
  await screen.findByText(/Read-only comparison/);
  expect(screen.getByTestId("range")).toHaveTextContent("delta sensitive.sql,renamed.sql");
  fireEvent.click(screen.getByText("Full PR"));
  expect(screen.getByTestId("range")).toHaveTextContent(/^full$/);
});

it("protects the old marker during refresh, workspace reset uncertainty and concurrent replacement", () => {
  const move = harness();
  move(full, "checkout", 42, true);
  expect(screen.queryByText(record)).toBeNull();
  act(() => selectWorkspaceGeneration(undefined));
  move();
  expect(screen.queryByText(record)).toBeNull();
  expect(screen.getByText(/Cannot access the local/)).toBeVisible();
  act(() => selectWorkspaceGeneration(null));
  const button = screen.getByText(record);
  const replacement = JSON.stringify({ baseSha, mergeBaseSha, headSha: "e".repeat(40) });
  workspaceStorage.setItem(key, replacement);
  fireEvent.click(button);
  expect(workspaceStorage.getItem(key)).toBe(replacement);
  expect(screen.getByText(/eeeeeeee/)).toBeVisible();
});

it.each([
  [null, /Cannot verify the previous head/],
  [{ ...delta, mergeBaseSha }, /History changed/],
  [{ ...delta, totalFiles: 5 }, /complete range/],
  [{ ...delta, limited: true }, /complete range/],
  [{ ...delta, headSha: reviewed }, /complete range/],
] as const)("falls back to full for unavailable or mismatched ancestry %j", async (response, reason) => {
  const move = harness();
  move();
  if (response) files.mockResolvedValueOnce(response);
  else files.mockRejectedValueOnce(new Error("missing"));
  fireEvent.click(screen.getByText(since));
  await screen.findByText(reason);
  expect(screen.getByTestId("range")).toHaveTextContent("full sensitive.sql");
  expect(localStorage.getItem(key)).not.toContain(latest);
});

it("does not reuse an older request, a changed base, a limited full range or a failed write", async () => {
  const move = harness();
  move();
  let finish!: (value: PrDiffSummary) => void;
  files.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByText(since));
  move({ ...full, headSha: "e".repeat(40) });
  await act(() => Promise.resolve().then(() => finish(delta)));
  expect(screen.getByTestId("range")).toHaveTextContent("full sensitive.sql");
  move({ ...full, mergeBaseSha: baseSha });
  expect(screen.getByText(/The base changed/)).toBeVisible();
  expect(screen.queryByText(since)).toBeNull();
  move({ ...full, limited: true });
  expect(screen.queryByText(record)).toBeNull();
  move();
  vi.spyOn(workspaceStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
  fireEvent.click(screen.getByText(record));
  expect(screen.getByText(/Cannot access the local/)).toBeVisible();
  expect(localStorage.getItem(key)).not.toContain(latest);
});
