import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CodeReviewWorkspace } from "../components/code-view/CodeReviewWorkspace";
import type { CodeReviewPlatform } from "../platform/code-review";

// Opt-in. Measure synchronous input handling through the React commit.
// Disk I/O, asynchronous directory fetches and browser paint are excluded.
it.runIf(import.meta.env.VITE_WORKSPACE_BENCH === "1")("measures editing and file navigation with large expanded trees", async ({ onTestFinished }) => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
  onTestFinished(() => {
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  });
  const project = { id: "benchmark", key: "benchmark", name: "Benchmark", git: "folder", baseline: null } as const;
  const files = (prefix: string) => Array.from({ length: 1800 }, (_, i) => ({
    name: i + ".txt", path: prefix + i + ".txt", directory: false,
  }));
  const entries = [...["src", "target"].map(name => ({ name, path: name, directory: true })), ...files("")];
  const nested = files("src/");
  const text = "some code in a moderately long line of text\n".repeat(10_000);
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project), choose: vi.fn(), changes: () => Promise.resolve({ files: [], limited: false }),
    directory: (_, path) => Promise.resolve({ limited: false, entries: path === "src" ? nested : path ? [] : entries }),
    file: () => Promise.resolve({ editVersion: "v1", before: null, after: { state: "text", text }, evidence: null, indexOnly: false }),
    saveEdit: vi.fn(), moveEntry: vi.fn(),
  };
  const client = new QueryClient();
  const { unmount } = render(<QueryClientProvider client={client}>
    <CodeReviewWorkspace api={api} sidebarId="sidebar" sidebarOpen setSidebarOpen={vi.fn()} outlineId="outline" outlineOpen={false} />
  </QueryClientProvider>);
  const row = (path: string) => document.querySelector<HTMLButtonElement>(`button[data-code-row][title="${path}"]`)!;
  await waitFor(() => expect(row("0.txt")).toBeTruthy());
  fireEvent.click(row("0.txt"));
  await waitFor(() => expect(document.querySelector(".cm-content")).toBeTruthy());
  const editor = EditorView.findFromDOM(document.querySelector(".cm-content")!)!;
  const source = row("0.txt");
  const folder = row("target");
  for (const count of [1800, 3600]) {
    if (count === 3600) {
      fireEvent.click(row("src"));
      await waitFor(() => expect(row("src/1799.txt")).toBeTruthy(), { timeout: 10_000 });
    }
    function measure(label: string, run: (i: number) => void) {
      const ms: number[] = [];
      for (let i = 0; i < 12; i++) {
        const start = performance.now();
        run(i);
        if (i >= 2) ms.push(performance.now() - start);
      }
      ms.sort((a, b) => a - b);
      process.stdout.write(`${count} ${label} median ms ${((ms[4] + ms[5]) / 2).toFixed(3)}\n`);
    }
    measure("clean/dirty", i => act(() => editor.dispatch({
      changes: i % 2 ? { from: 0, to: 1 } : { from: 0, insert: "x" }, selection: { anchor: i % 2 ? 0 : 1 },
    })));
    expect(editor.state.doc.length).toBe(text.length);
    act(() => source.focus());
    measure("navigate", i => { fireEvent.keyDown(document.activeElement!, { key: i % 2 ? "ArrowUp" : "ArrowDown" }); });
    expect(source).toHaveFocus();
    measure("toggle", () => { fireEvent.click(folder); });
    expect(folder).toHaveAttribute("aria-expanded", "false");
    act(() => editor.dispatch({ changes: { from: 0, insert: "x" } }));
    measure("typing", i => act(() => editor.dispatch({ changes: { from: i + 1, insert: "x" }, selection: { anchor: i + 2 } })));
    act(() => editor.dispatch({ changes: { from: 0, to: 13 } }));
    expect(editor.state.doc.toString()).toBe(text);
  }
  unmount();
  client.clear();
}, 120_000);
