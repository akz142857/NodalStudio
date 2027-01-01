import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CodeFileHistoryApi, CodeHistoryPage, CodeReviewVersion } from "../../platform/code-review";
import { CodeFileHistory } from "./CodeFileHistory";

vi.mock("./CodeReviewReader", () => ({
  CodeReviewReader: ({ text, original, lineCommentsEnabled, arrival, edit }: {
    text: string; original?: string; lineCommentsEnabled: boolean; arrival?: { position: { line: number } }; edit?: unknown;
  }) => <pre data-testid="revision" data-line={arrival?.position.line} data-readonly={!edit && !lineCommentsEnabled}>
    {original === undefined ? text : original + " → " + text}
  </pre>,
}));

const latest = { oid: "a".repeat(40), summary: "Handle refunds", author: "Ann", time: 1700000000, deleted: false };
const first = { ...latest, oid: "b".repeat(40), summary: "Create orders", author: "Bea" };
const scope = { branch: "feature/demo", head: latest.oid };
const page: CodeHistoryPage = { scope, entries: [latest, first], next: null, limited: false };
const text = (value: string): CodeReviewVersion => ({ state: "text", text: value });

function setup() {
  const list = vi.fn<CodeFileHistoryApi["list"]>().mockResolvedValue(page);
  const read = vi.fn<CodeFileHistoryApi["read"]>().mockImplementation((_project, _path, _scope, oid) =>
    Promise.resolve(text(oid === latest.oid ? "one\r\ntwo\r\n" : "old")));
  const blame = vi.fn<CodeFileHistoryApi["blame"]>().mockResolvedValue({
    commits: [latest, first], lines: [0, 1], limited: false,
  });
  const api = { list, read, blame };
  const client = new QueryClient();
  render(<QueryClientProvider client={client}>
    <CodeFileHistory api={api} path="orders.sql" projectId="p" onCopy={vi.fn()} />
  </QueryClientProvider>);
  const trigger = screen.getByRole("button", { name: "File history" });
  return { list, read, blame, trigger, open() { fireEvent.click(trigger); } };
}

afterEach(cleanup);

it("keeps the window position through a refresh but drops it on close", async () => {
  const view = setup();
  const grip = () => screen.getByRole("button", { name: "Resize window" });
  const panel = () => grip().parentElement!;
  view.open();
  await screen.findByTestId("revision");
  expect(panel().querySelectorAll("[data-resize-corner]")).toHaveLength(4);
  vi.spyOn(panel(), "getBoundingClientRect").mockReturnValue(new DOMRect(120, 80, 640, 440));
  fireEvent.keyDown(grip(), { key: "ArrowLeft", shiftKey: true });
  expect(panel().style.getPropertyValue("--dialog-left")).toBe("104px");
  fireEvent.click(screen.getByText("Refresh history"));
  await screen.findByTestId("revision");
  expect(panel().style.getPropertyValue("--dialog-left")).toBe("104px");
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  view.open();
  expect(panel()).not.toHaveAttribute("data-dialog-placed");
});

it("loads nothing until requested and compares any two immutable revisions in either direction", async () => {
  const view = setup();
  expect(view.list).not.toHaveBeenCalled();
  view.open();
  expect(await screen.findByTestId("revision")).toHaveAttribute("data-readonly", "true");
  expect(view.list).toHaveBeenCalledWith("p", "orders.sql", undefined, 0);
  expect(view.read).toHaveBeenCalledWith("p", "orders.sql", scope, latest.oid);
  fireEvent.change(screen.getByLabelText("Compare against"), { target: { value: first.oid } });
  await waitFor(() => expect(screen.getByTestId("revision")).toHaveTextContent("old → one two"));
  fireEvent.click(screen.getByRole("button", { name: /Create orders/ }));
  fireEvent.change(screen.getByLabelText("Compare against"), { target: { value: latest.oid } });
  await waitFor(() => expect(screen.getByTestId("revision")).toHaveTextContent("one two → old"));
  expect(view.blame).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(view.trigger).toHaveFocus();
});

it("uses the selected commit for line origins and returns to the exact line in its read-only reader", async () => {
  const view = setup();
  view.open();
  fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
  const second = await screen.findByTitle("Open line 2 in this version");
  expect(view.blame).toHaveBeenCalledWith("p", "orders.sql", scope, latest.oid);
  expect(second).toHaveTextContent("Bea");
  expect(second).toHaveTextContent("Create orders");
  expect(second).toHaveTextContent("two");
  fireEvent.click(second);
  expect(await screen.findByTestId("revision")).toHaveAttribute("data-line", "1");
});

it("paginates with the original scope, stops on drift and starts fresh only after a manual refresh", async () => {
  const view = setup();
  view.list.mockResolvedValueOnce({ ...page, entries: [latest], next: 50 }).mockRejectedValueOnce("codeReviewStale");
  view.open();
  fireEvent.click(await screen.findByText("Load earlier history"));
  expect(await screen.findByRole("alert")).toHaveTextContent("HEAD changed");
  expect(view.list).toHaveBeenLastCalledWith("p", "orders.sql", scope, 50);
  expect(screen.queryByTestId("revision")).toBeNull();
  fireEvent.click(screen.getByText("Refresh history"));
  expect(await screen.findByTestId("revision")).toBeVisible();
  expect(view.list).toHaveBeenLastCalledWith("p", "orders.sql", undefined, 0);
  expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(view.trigger).toHaveFocus();
});

it("does not let a delayed version replace the current selection", async () => {
  const view = setup();
  let finish!: (value: CodeReviewVersion) => void;
  view.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  view.open();
  fireEvent.click(await screen.findByRole("button", { name: /Create orders/ }));
  expect(await screen.findByTestId("revision")).toHaveTextContent("old");
  await act(async () => { finish(text("late")); await Promise.resolve(); });
  expect(screen.getByTestId("revision")).toHaveTextContent("old");
});

it("does not silently substitute the current file for unavailable or deleted contents", async () => {
  const view = setup();
  view.list.mockResolvedValueOnce({ ...page, limited: true, entries: [{ ...latest, deleted: true }, first] });
  view.read.mockResolvedValueOnce({ state: "missing" }).mockResolvedValueOnce({ state: "binary" });
  view.open();
  expect(await screen.findByText(/Deleted here/)).toBeVisible();
  expect(screen.getByText(/Only part of the history/)).toBeVisible();
  fireEvent.change(screen.getByLabelText("Compare against"), { target: { value: first.oid } });
  expect(await screen.findByText(/Binary file/)).toBeVisible();
  expect(screen.queryByTestId("revision")).toBeNull();
  expect(screen.queryByText("Blame")).toBeNull();
});

it("bounds the origin rows and labels incomplete attribution", async () => {
  const view = setup();
  view.read.mockResolvedValue(text("n\n".repeat(101)));
  view.blame.mockResolvedValue({ commits: [first], lines: [...Array.from({ length: 100 }, () => 0), null], limited: true });
  view.open();
  fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
  expect(await screen.findByText(/Some origins/)).toBeVisible();
  expect(screen.getAllByTitle(/Open line/)).toHaveLength(100);
  fireEvent.click(screen.getByText("Next lines"));
  const last = screen.getByTitle("Open line 101 in this version");
  expect(within(last).getByText("Origin unavailable")).toBeVisible();
  expect(screen.getAllByTitle(/Open line/)).toHaveLength(1);
});
