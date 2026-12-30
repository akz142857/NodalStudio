import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { CodeReviewPlatform, SystemFile } from "../../platform/code-review";
import type { TerminalRemoteDrop } from "../../platform/terminal";
import { CodeReviewWorkspace } from "./CodeReviewWorkspace";
import { useSystemFiles } from "./use-system-files";

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
});
afterAll(() => {
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

function setup(project = false, initial: SystemFile[] = [], webviewDrop = false, finder = false) {
  let nativeOpen!: () => void;
  let drop!: (event: TerminalRemoteDrop) => void;
  const native = vi.fn().mockResolvedValue({ added: 1, skipped: 0 });
  const previewPaste = vi.fn().mockResolvedValue({ names: ["Pasted Image.png"], changeCount: 10 });
  const show = vi.fn();
  const take = vi.fn<NonNullable<CodeReviewPlatform["systemFiles"]>["take"]>().mockResolvedValueOnce(initial);
  const choose = vi.fn();
  const saveEdit = vi.fn();
  const file = vi.fn().mockResolvedValue({ editVersion: "v1", before: null, after: { state: "text", text: "project text" }, indexOnly: false });
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project ? { id: "p", key: "p", git: "folder", name: "project", baseline: null } : null),
    choose,
    saveEdit,
    file,
    finder: finder ? { act: native, previewPaste, addProjects: vi.fn() } : undefined,
    directory: (_, path) => Promise.resolve({ entries: finder && !path
      ? [{ name: "assets", path: "assets", directory: true, compactSegments: ["icons"] }]
      : finder && path === "assets/icons" ? [{ name: "logo.png", path: "assets/icons/logo.png", directory: false }]
      : [], limited: false }),
    changes: () => Promise.resolve({ files: [], limited: false }),
    resolveFilePath: vi.fn((_: string, path: string) => Promise.resolve(path === "/project/main.ts" ? "main.ts" : null)),
    systemFiles: {
      take,
      listen: (onOpen) => { nativeOpen = onOpen; return Promise.resolve(vi.fn()); },
      listenDrop: webviewDrop ? undefined : (onDrop) => { drop = onDrop; return Promise.resolve(vi.fn()); },
    },
  };
  const client = new QueryClient();
  function Workspace({ visible }: { visible: boolean }) {
    const requests = useSystemFiles(api, visible, show);
    return <QueryClientProvider client={client}>
      <CodeReviewWorkspace api={api} allowFinder={finder} sidebarId="sidebar" sidebarOpen setSidebarOpen={vi.fn()}
        outlineId="outline" outlineOpen={false} {...requests} />
    </QueryClientProvider>;
  }
  const result = render(<Workspace visible />);
  return { file, saveEdit, choose, take, show, open: () => nativeOpen(), native, previewPaste,
    drag: (event: TerminalRemoteDrop) => drop(event),
    drop: () => drop({ type: "drop", x: 18, y: 32, token: "token" }),
    hide: () => result.rerender(<Workspace visible={false} />) };
}

it("opens startup and subsequent Finder events without a project, refreshing the same tab", async () => {
  const path = "/tmp/中文 file.ts";
  const { file, choose, take, show, open } = setup(false, [{ path, text: "first" }]);
  expect(await screen.findByText("Read-only preview")).toBeVisible();
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("first"));
  take.mockResolvedValueOnce([{ path, text: "updated" }]);
  act(open);
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("updated"));
  expect(document.querySelectorAll(".code-review-tab")).toHaveLength(1);
  expect(show).toHaveBeenCalledTimes(2);
  expect(choose).not.toHaveBeenCalled();
  expect(file).not.toHaveBeenCalled();
});

it("consumes a native drop only in Code and routes project and unrelated files independently", async () => {
  const { file, choose, take, show, drop, hide } = setup(true);
  await waitFor(() => expect(take).toHaveBeenCalledOnce());
  take.mockResolvedValueOnce([{ path: "/project/main.ts", text: "snapshot" }, { path: "/tmp/other.ts", text: "other" }]);
  act(drop);
  await screen.findByText("Read-only preview");
  expect(take).toHaveBeenLastCalledWith("token");
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("other"));
  expect(document.querySelectorAll(".code-review-tab")).toHaveLength(2);
  expect(file).toHaveBeenCalledWith("p", "main.ts", false);
  expect(file).toHaveBeenCalledTimes(1);
  expect(choose).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
  hide();
  act(drop);
  expect(take).toHaveBeenCalledTimes(2);
});

it("lets only the visible Docs tree consume a native drop and never opens an outside drop in Code", async () => {
  let dispatch!: (event: TerminalRemoteDrop) => void;
  const take = vi.fn().mockResolvedValue([]);
  const show = vi.fn();
  const api = {
    current: vi.fn(), choose: vi.fn(), changes: vi.fn(), directory: vi.fn(), file: vi.fn(),
    systemFiles: {
      take, listen: () => Promise.resolve(() => {}),
      listenDrop: (callback) => { dispatch = callback; return Promise.resolve(() => {}); },
    },
  } satisfies CodeReviewPlatform;
  const { result, rerender } = renderHook((mode: string) => useSystemFiles(api, mode === "code", show, mode === "docs"),
    { initialProps: "docs" });
  await waitFor(() => expect(take).toHaveBeenCalledOnce());
  const receive = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  result.current.treeDrop!.current = receive;
  const event = { type: "drop" as const, x: 5, y: 10, token: "docs" };
  act(() => dispatch(event));
  expect(receive).toHaveBeenCalledExactlyOnceWith(event);
  act(() => dispatch({ ...event, token: "outside" }));
  rerender("terminal");
  act(() => dispatch({ ...event, token: "terminal" }));
  expect(receive).toHaveBeenLastCalledWith({ type: "leave" });
  expect(take).toHaveBeenCalledOnce();
  expect(show).not.toHaveBeenCalled();
  rerender("code");
  act(() => dispatch({ ...event, token: "code" }));
  expect(take).toHaveBeenLastCalledWith("code");
});

it("routes Finder drops to the exact compact folder or root, never taking the token for text too", async ({ onTestFinished }) => {
  const { take, native, previewPaste, drag, drop, file } = setup(true, [], false, true);
  const row = await screen.findByRole("button", { name: "assets / icons" });
  const segment = row.querySelector('[data-code-folder-path="assets"]')!;
  const list = row.closest(".code-review-file-list")!;
  const hit = vi.fn().mockReturnValue(segment);
  const previous = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  onTestFinished(() => {
    if (previous) Object.defineProperty(document, "elementFromPoint", previous);
    else Reflect.deleteProperty(document, "elementFromPoint");
  });
  act(() => drag({ type: "over", x: 20, y: 30 }));
  expect(segment).toHaveAttribute("data-tree-drop-active");
  act(() => drag({ type: "leave" }));
  expect(segment).not.toHaveAttribute("data-tree-drop-active");
  act(drop);
  expect(hit).toHaveBeenLastCalledWith(18, 32);
  expect(native).toHaveBeenCalledExactlyOnceWith({ kind: "entry", projectId: "p", path: "assets" }, { drop: { token: "token" } });
  expect(await screen.findByText("Items copied: 1 · skipped: 0")).toBeVisible();
  await waitFor(() => expect(row).toHaveAttribute("aria-expanded", "true"));
  hit.mockReturnValue(list);
  act(() => drag({ type: "drop", x: 0, y: 1, token: "root" }));
  expect(native).toHaveBeenLastCalledWith({ kind: "entry", projectId: "p", path: "" }, { drop: { token: "root" } });
  act(() => drag({ type: "drop", x: 0, y: 1, token: null }));
  expect(native).toHaveBeenCalledTimes(2);
  expect(previewPaste).not.toHaveBeenCalled();
  expect(take).toHaveBeenCalledOnce();
  expect(file).not.toHaveBeenCalled();
  hit.mockReturnValue(document.body);
  take.mockResolvedValueOnce([{ path: "/tmp/note.txt", text: "outside" }]);
  act(() => drag({ type: "drop", x: 500, y: 50, token: "editor" }));
  expect(take).toHaveBeenLastCalledWith("editor");
  expect(await screen.findByText("Read-only preview")).toBeVisible();
  expect(native).toHaveBeenCalledTimes(2);
});

it("imports drops on a nested file and between rows without reading PNGs as UTF-8", async ({ onTestFinished }) => {
  const { take, native, drop } = setup(true, [], false, true);
  fireEvent.click(await screen.findByRole("button", { name: "assets / icons" }));
  const row = await screen.findByRole("button", { name: "logo.png" });
  const hit = vi.fn().mockReturnValue(row.querySelector("svg"));
  const previous = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  onTestFinished(() => {
    if (previous) Object.defineProperty(document, "elementFromPoint", previous);
    else Reflect.deleteProperty(document, "elementFromPoint");
  });
  act(drop);
  hit.mockReturnValue(row.parentElement);
  act(drop);
  expect(native).toHaveBeenCalledTimes(2);
  for (const [target, action] of native.mock.calls) {
    expect(target).toEqual({ kind: "entry", projectId: "p", path: "assets/icons" });
    expect(action).toEqual({ drop: { token: "token" } });
  }
  expect(take).toHaveBeenCalledOnce();
});

it("confirms a clipboard image in the selected folder and blocks drops while confirming", async () => {
  const { take, native, drop } = setup(true, [], false, true);
  const row = await screen.findByRole("button", { name: "assets / icons" });
  fireEvent.paste(row);
  expect(await screen.findByRole("dialog", { name: "Paste “Pasted Image.png”?" })).toBeVisible();
  expect(screen.getByText("Destination: project/assets/icons")).toBeVisible();
  act(drop);
  expect(native).not.toHaveBeenCalled();
  expect(take).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Paste" }));
  await waitFor(() => expect(native).toHaveBeenCalledExactlyOnceWith({ kind: "entry", projectId: "p", path: "assets/icons" }, "paste", 10));
});

it("keeps the current text visible when an unreadable file is dropped", async () => {
  const { take, drop } = setup(false, [{ path: "/tmp/note.txt", text: "original" }]);
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("original"));
  take.mockResolvedValueOnce([{ path: "/tmp/binary.bin", error: "encoding" }]);
  act(drop);
  expect(await screen.findByText(/binary.bin.*UTF-8/)).toBeVisible();
  expect(document.querySelector(".cm-content")).toHaveTextContent("original");
  expect(document.querySelectorAll(".code-review-tab")).toHaveLength(1);
});

it("opens different WebView2 drops with identical basenames without assuming either belongs to the project", async () => {
  const { take, file } = setup(true, [], true);
  await waitFor(() => expect(take).toHaveBeenCalledOnce());
  for (const text of ["alpha", "beta"]) {
    const bytes = new TextEncoder().encode(text);
    const item = { name: "same.txt", size: bytes.length, arrayBuffer: () => Promise.resolve(bytes.buffer) };
    fireEvent.drop(window, { dataTransfer: { types: ["Files"], files: [item] } });
    await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent(text));
  }
  expect(document.querySelectorAll(".code-review-tab")).toHaveLength(2);
  expect(file).not.toHaveBeenCalled();
});

it("keeps both drops in gesture order when the second file finishes first", async () => {
  const { take, drop } = setup();
  await waitFor(() => expect(take).toHaveBeenCalledOnce());
  let finish!: (files: SystemFile[]) => void;
  take.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce([{ path: "/tmp/second.ts", text: "second" }]);
  act(() => { drop(); drop(); });
  act(() => finish([{ path: "/tmp/first.ts", text: "first" }]));
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("second"));
  expect(document.querySelectorAll(".code-review-tab")).toHaveLength(2);
});

it("refreshes an already active project file on Open With", async () => {
  const path = "/project/main.ts";
  const { file, take, open } = setup(true, [{ path, text: "first" }]);
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("project text"));
  const editor = EditorView.findFromDOM(screen.getByRole("textbox", { name: "main.ts" }))!;
  act(() => editor.dispatch({ changes: { from: 0, insert: "!" } }));
  act(() => editor.dispatch({ changes: { from: 0, to: 1 } }));
  file.mockResolvedValue({ editVersion: "v2", before: null, after: { state: "text", text: "new text" }, indexOnly: false });
  take.mockResolvedValueOnce([{ path, text: "new text" }]);
  act(open);
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("new text"));
  expect(document.querySelectorAll(".code-review-tab")).toHaveLength(1);
});

it("previews valid text above the project editor limit and respects refused file grants", async () => {
  const path = "/project/main.ts";
  const { file, take, open } = setup(true, [{ path, text: "valid", bytes: 512 * 1024 + 1 }]);
  expect(await screen.findByText("Read-only preview")).toBeVisible();
  take.mockResolvedValueOnce([{ path, error: "access" }]);
  act(open);
  expect(await screen.findByText(/main.ts.*Could not open/)).toBeVisible();
  expect(file).not.toHaveBeenCalled();
});

it("keeps dirty project edits when the file on disk grows beyond the editor limit", async ({ onTestFinished }) => {
  const key = "nodalstudio:code-review:auto-save";
  localStorage.setItem(key, "false");
  onTestFinished(() => localStorage.removeItem(key));
  const path = "/project/main.ts";
  const { file, saveEdit, take, open } = setup(true, [{ path, text: "first" }]);
  const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "main.ts" }))!;
  act(() => editor.dispatch({ changes: { from: 0, insert: "local " } }));
  take.mockResolvedValueOnce([{ path: "/tmp/other.ts", text: "other" }]);
  act(open);
  expect(await screen.findByText("Read-only preview")).toBeVisible();
  file.mockResolvedValue({ before: null, after: { state: "tooLarge" }, indexOnly: false });
  take.mockResolvedValueOnce([{ path, text: "changed", bytes: 512 * 1024 + 1 }]);
  act(open);
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("local project text"));
  expect(document.querySelector(".code-review-tab[data-dirty]")).toHaveTextContent("main.ts");
  expect(document.querySelectorAll(".code-review-tab")).toHaveLength(2);
  expect(saveEdit).not.toHaveBeenCalled();
});
