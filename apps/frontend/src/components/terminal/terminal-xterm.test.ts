import { SearchAddon } from "@xterm/addon-search";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as WorkspaceTerminal } from "@xterm/xterm";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen as ui, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { createElement, createRef } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import type { CodeReviewPlatform } from "../../platform/code-review";
import type { TerminalPlatform, TerminalStreamEvent } from "../../platform/terminal";
import { formatAttachmentsForPrompt } from "../agents/agent-draft-attachments";
import { mergeAttachments } from "../agents/agent-handoff";
import type { TerminalCodeNavigation } from "./TerminalPane";
import { TerminalWorkspace, type TerminalWorkspaceProps } from "./TerminalWorkspace";
import { clearSavedTerminalWorkspaceLayout } from "./terminal-persistence";
import { createTerminalCommandHistory } from "./terminal-command-history";
import { createTerminalCopyMode } from "./terminal-copy-mode";
import { createTerminalInputWriter, listenForTerminalInput, terminalCompositionKeyResult } from "./terminal-input";
import { attachTerminalInputPerf } from "./terminal-input-perf";
import { terminalPathAtPoint, terminalPathAtText } from "./terminal-paths";
import { terminalCompositionAnchor } from "./terminal-xterm-core";
import { saveQuickBarVisible, saveQuickCommands, type QuickCommand } from "./terminal-quick-commands";
import { parseOsc7Path } from "./terminal-tree";

function key(target: HTMLTextAreaElement, type: "keydown" | "keypress" | "keyup", key: string, keyCode: number, modifiers?: KeyboardEventInit) {
  const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true, composed: true, ...modifiers });
  Object.defineProperty(event, "keyCode", { value: keyCode });
  target.dispatchEvent(event);
}

function didInput(target: HTMLTextAreaElement, inputType: string, data: string | null, isComposing = false) {
  target.dispatchEvent(new InputEvent("input", {
    inputType, data, isComposing, bubbles: true, cancelable: true, composed: true,
  }));
}

function commitText(target: HTMLTextAreaElement, data: string) {
  target.value += data;
  didInput(target, "insertText", data);
}

function composition(target: HTMLTextAreaElement, type: string, data = "") {
  target.dispatchEvent(new CompositionEvent(type, { data, bubbles: true, composed: true }));
}

function configureTerminalTestEnvironment(apple: boolean) {
  if (apple) {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    // The default WKWebView user agent has no Safari token.
    vi.spyOn(window.navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)");
  }
  // jsdom has no canvas. xterm uses a single pixel canvas to validate theme colors.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
    fillStyle: "",
    fillRect() {},
    clearRect() {},
    getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) }),
  }) as unknown as ReturnType<HTMLCanvasElement["getContext"]>);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }));
}

async function openTerminal(apple = false) {
  configureTerminalTestEnvironment(apple);
  // Exercise the ESM bundle Vite embeds in the desktop app.
  // @ts-expect-error xterm publishes its types at the package root only.
  const { Terminal } = await import("@xterm/xterm/lib/xterm.mjs") as typeof import("@xterm/xterm");
  const host = document.createElement("div");
  document.body.append(host);
  const term = new Terminal({ allowProposedApi: true });
  term.open(host);
  const data: string[] = [];
  listenForTerminalInput(term, apple, (text) => data.push(text));
  return { term, data, textarea: term.textarea! };
}

afterEach(() => {
  cleanup();
  clearSavedTerminalWorkspaceLayout();
  document.body.replaceChildren();
  // jsdom 28 keeps the sheets of nested <style> nodes when xterm removes
  // their parent. Release detached sheets before the next test's role queries.
  for (const { ownerNode } of Array.from(document.styleSheets)) {
    if (ownerNode?.nodeName === "STYLE" && !ownerNode.isConnected) ownerNode.textContent = "";
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([false, true])("keeps ordinary candidate keys out of the PTY during active preedit (WebKit: %s)", async (apple) => {
  const { term, textarea, data } = await openTerminal(apple);
  try {
    term.attachCustomKeyEventHandler((event) => terminalCompositionKeyResult(event) ?? true);
    composition(textarea, "compositionstart");
    composition(textarea, "compositionupdate", "zhong wen");
    textarea.value = "zhong wen";
    for (const [candidateKey, keyCode] of [["1", 49], ["ArrowDown", 40], ["Enter", 13], ["Escape", 27]] as const) {
      for (const type of ["keydown", "keypress", "keyup"] as const) {
        key(textarea, type, candidateKey, keyCode, { isComposing: false });
      }
    }
    expect(data).toEqual([]);
    expect(term.element!.querySelector(".composition-view.active")).toHaveTextContent("zhong wen");
    textarea.value = "中文";
    composition(textarea, "compositionend", "中文");
    await waitFor(() => expect(data).toEqual(["中文"]));
    expect(term.element!.querySelector(".composition-view.active")).toBeNull();
    key(textarea, "keydown", "Enter", 13, { shiftKey: true });
    expect(data).toEqual(["中文", "\x1b\r"]);
  } finally {
    term.dispose();
  }
});

it("keeps WebKit preedit anchored while terminal output moves the cursor", async () => {
  const { term, textarea, data } = await openTerminal(true);
  const root = term.element!;
  const preedit = root.querySelector<HTMLElement>(".composition-view")!;
  try {
    textarea.addEventListener("compositionstart", () => {
      preedit.style.left = "48px";
      preedit.style.top = "120px";
    });
    term.loadAddon(terminalCompositionAnchor());
    composition(textarea, "compositionstart");
    composition(textarea, "compositionupdate", "zhong");
    expect(root).toHaveAttribute("data-terminal-ime-anchor");
    // xterm can update these inline coordinates when a burst moves the cursor.
    preedit.style.left = "420px";
    preedit.style.top = "138px";
    composition(textarea, "compositionupdate", "zhong guo");
    expect(root.style.getPropertyValue("--terminal-ime-left")).toBe("48px");
    expect(root.style.getPropertyValue("--terminal-ime-top")).toBe("120px");

    composition(textarea, "compositionend");
    expect(root).not.toHaveAttribute("data-terminal-ime-anchor");
    expect(root.style.getPropertyValue("--terminal-ime-left")).toBe("");
    expect(data).toEqual([]);
  } finally {
    term.dispose();
  }
});

it("counts only a negotiated local probe echoed with its own nonce and subsequently rendered", async () => {
  const textarea = document.createElement("textarea");
  document.body.append(textarea);
  textarea.focus();
  let handleOsc!: (data: string) => boolean;
  let renderFrame!: () => void;
  const terminal = {
    textarea,
    parser: {
      registerOscHandler: (_: number, handler: (data: string) => boolean) => {
        handleOsc = handler;
        return { dispose() {} };
      },
    },
    onRender: (handler: () => void) => {
      renderFrame = handler;
      return { dispose() {} };
    },
  } as WorkspaceTerminal;
  const writeProbe = vi.fn<(data: string) => boolean>(() => true);
  const instrumentation = attachTerminalInputPerf(terminal, writeProbe);
  const perf = window.__nodalTerminalPerf!;
  try {
    perf.reset();
    perf.enable();
    expect(perf.probeLocalEcho()).toBe(false);
    handleOsc("nodal-perf;ready");
    expect(perf.probeLocalEcho()).toBe(true);
    expect(writeProbe.mock.calls[0][0]).toMatch(/^NODAL[\da-f]{32}$/);

    await instrumentation.measureWrite(() => Promise.resolve());
    renderFrame();
    handleOsc("nodal-perf;echo;NODALwrong");
    renderFrame();
    expect(perf.report().writeToIpcDoneMs.count).toBe(1);
    expect(perf.report().probeToRenderMs.count).toBe(0);

    handleOsc(`nodal-perf;echo;${writeProbe.mock.calls[0][0]}`);
    expect(perf.report().probeToRenderMs.count).toBe(0);
    renderFrame();
    renderFrame();
    expect(perf.report().probeToRenderMs.count).toBe(1);
  } finally {
    instrumentation.dispose();
    perf.disable();
    perf.reset();
  }
});

it("measures a synchronous WebKit commit after its own queued bytes complete IPC", async () => {
  const { term, textarea } = await openTerminal(true);
  const perfBinding = attachTerminalInputPerf(term);
  const perf = window.__nodalTerminalPerf!;
  let finishFirst!: () => void;
  let finishCommit!: () => void;
  const first = new Promise<void>((resolve) => { finishFirst = resolve; });
  const commit = new Promise<void>((resolve) => { finishCommit = resolve; });
  const send = vi.fn<(bytes: Uint8Array) => Promise<void>>().mockReturnValueOnce(first).mockReturnValueOnce(commit);
  const writer = createTerminalInputWriter(send, () => {});
  const input = listenForTerminalInput(term, true, (data) => { writer.write(data, perfBinding.synchronousCommitSample()); });
  try {
    perf.reset();
    perf.enable();
    writer.write("a");
    composition(textarea, "compositionstart");
    composition(textarea, "compositionupdate", "zhong wen");
    composition(textarea, "compositionend", "中文");
    expect(send).toHaveBeenCalledOnce();

    finishFirst();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(new TextDecoder().decode(send.mock.calls[1][0])).toBe("中文");
    expect(perf.report().commitToIpcDoneMs.count).toBe(0);

    finishCommit();
    await waitFor(() => expect(perf.report().commitToIpcDoneMs.count).toBe(1));
    expect(perf.report().probeToRenderMs.count).toBe(0);
  } finally {
    input.dispose();
    writer.dispose();
    perfBinding.dispose();
    perf.disable();
    perf.reset();
    term.dispose();
  }
});

it.each(["terminal-xterm-host", "agent-session-xterm"])("keeps xterm's input geometry outside form styles in %s", async (surface) => {
  const { term, textarea } = await openTerminal();
  const styles = document.createElement("style");
  styles.textContent = readFileSync("src/design-system/controls.css", "utf8");
  document.head.append(styles);
  try {
    const host = term.element!.parentElement!;
    host.classList.add("ds-surface", surface);
    const search = document.createElement("textarea");
    host.append(search);
    expect(getComputedStyle(search).maxWidth).toBe("100%");
    expect(getComputedStyle(textarea).maxWidth).not.toBe("100%");
  } finally {
    styles.remove();
    term.dispose();
  }
});

it.each([0.85, 1, 1.1, 1.25, 1.5])("selects and copies the exact terminal path at %s× zoom", async (scale) => {
  // Supply layout dimensions for xterm's DOM renderer, then expose a scaled viewport rect.
  vi.stubGlobal("OffscreenCanvas", undefined);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? 320 : Number.parseFloat(this.style.width) || 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? 16 : Number.parseFloat(this.style.height) || 0;
  });
  const { term, textarea, data } = await openTerminal(true);
  try {
    const path = "/Users/tester/Code/workspace/project-ui";
    const pathRow = 15;
    const prefix = "cwd: ";
    const lines = Array.from({ length: 21 }, (_, row) => row === pathRow ? prefix + path : `sentinel row ${row}`);
    await new Promise<void>((resolve) => term.write(lines.join("\r\n"), resolve));
    const screen = term.element!.querySelector<HTMLElement>(".xterm-screen")!;
    const bounds = new DOMRect(24, 40, screen.offsetWidth * scale, screen.offsetHeight * scale);
    vi.spyOn(screen, "getBoundingClientRect").mockReturnValue(bounds);
    const pointer = (type: string, column: number, options: MouseEventInit) => {
      screen.dispatchEvent(new MouseEvent(type, {
        clientX: bounds.left + (column + 0.2) * bounds.width / term.cols,
        clientY: bounds.top + (pathRow + 0.5) * bounds.height / term.rows,
        bubbles: true,
        cancelable: true,
        ...options,
      }));
    };

    const start = prefix.length;
    const end = start + path.length;
    for (const [first, last] of [[start, end], [end, start]]) {
      pointer("mousedown", first, { detail: 1, button: 0, buttons: 1 });
      pointer("mousemove", last, { buttons: 1 });
      pointer("mouseup", last, { button: 0 });
      expect(term.getSelection()).toBe(path);
    }

    term.clearSelection();
    pointer("mousedown", start + 12, { detail: 2, button: 0, buttons: 1 });
    pointer("mouseup", start + 12, { button: 0 });
    expect(term.getSelection()).toBe(path);

    term.clearSelection();
    term.options.rightClickSelectsWord = true;
    pointer("contextmenu", start + 12, { button: 2 });
    expect(term.getSelection()).toBe(path);
    const setData = vi.fn();
    const copy = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copy, "clipboardData", { value: { setData } });
    textarea.dispatchEvent(copy);
    expect(setData).toHaveBeenCalledWith("text/plain", path);

    // Full-screen CLI apps receive the same coordinates when terminal mouse tracking is on.
    await new Promise<void>((resolve) => term.write("\x1b[?1000h\x1b[?1006h", resolve));
    pointer("mousedown", start + 12, { button: 0, buttons: 1 });
    pointer("mouseup", start + 12, { button: 0 });
    expect(data).toEqual(["\x1b[<0;18;16M", "\x1b[<0;18;16m"]);
  } finally {
    term.dispose();
  }
});

it.each([
  ['"/tmp/My Project/main.ts":42:7', "/tmp/My Project/main.ts", true, 42, 7],
  [String.raw`'/tmp/My Project/O'\''Brien.ts':42:7`, "/tmp/My Project/O'Brien.ts", true, 42, 7],
  ["./My\\ Project/main.ts:9", "./My Project/main.ts", false, 9, undefined],
  ["src/main.ts:42:7:", "src/main.ts", false, 42, 7],
  ["src/main.ts:", "src/main.ts", false, undefined, undefined],
  ["/Users/tester/project:", "/Users/tester/project", true, undefined, undefined],
  ["'源 代码/main.ts'", "源 代码/main.ts", false, undefined, undefined],
  ["main.ts:42", "main.ts", false, 42, undefined],
  ["README.md", "README.md", false, undefined, undefined],
  ["docs/计划.md。", "docs/计划.md", false, undefined, undefined],
  [String.raw`C:\Project\src\main.ts:42:7`, String.raw`C:\Project\src\main.ts`, true, 42, 7],
  [String.raw`src\main.rs:42:7`, String.raw`src\main.rs`, false, 42, 7],
  [String.raw`C:\src\(third-party)\main.ts:42:7`, String.raw`C:\src\(third-party)\main.ts`, true, 42, 7],
])("recognizes file locations in %s", (text, path, absolute, line, column) => {
  const match = terminalPathAtText(`error (${text})`, 7 + Math.floor(text.length / 2));
  expect(match).toMatchObject({ path, absolute, line, column });
});

it.each(["https://example.com/other/file.ts", "https://example.com/(nested/path)", "file:///tmp/file", "task completed"])(
  "leaves URLs and ordinary text to xterm in %s", (text) => {
    expect(terminalPathAtText(text, 12)).toBeUndefined();
  },
);

it("selects the exact soft-wrapped location when clicking the second cell of a wide glyph", async () => {
  const { term } = await openTerminal(true);
  try {
    term.resize(12, 5);
    const path = "/abc/里/file.ts";
    const position = `${path}:42:7`;
    await new Promise<void>((resolve) => term.write(`中文: ${position}\r\n`, resolve));
    const screen = term.element!.querySelector<HTMLElement>(".xterm-screen")!;
    vi.spyOn(screen, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 30, 120, 100));
    const hit = terminalPathAtPoint(term, screen, { clientX: 35, clientY: 60 });
    expect(hit?.path).toEqual({ path, absolute: true, line: 42, column: 7 });
    term.select(hit!.column, hit!.row, hit!.length);
    expect(term.getSelection()).toBe(position);
    await new Promise<void>((resolve) => term.write("\x1b[?1000h", resolve));
    expect(terminalPathAtPoint(term, screen, { clientX: 35, clientY: 60 })).toBeUndefined();
  } finally {
    term.dispose();
  }
});

it("expands a real search result across Chinese wide characters in either direction", async () => {
  const { term, data } = await openTerminal(true);
  try {
    const search = new SearchAddon();
    term.loadAddon(search);
    await new Promise<void>((resolve) => term.write("前猫后", resolve));
    expect(search.findNext("猫")).toBe(true);
    const toLeft = createTerminalCopyMode(term, true)!;
    expect(toLeft.selectedText()).toBe("猫");
    toLeft.move("ArrowLeft", true);
    expect(toLeft.selectedText()).toBe("前猫");
    toLeft.move("ArrowRight", true);
    expect(toLeft.selectedText()).toBe("猫");
    toLeft.dispose();

    term.select(2, 0, 2);
    const toRight = createTerminalCopyMode(term, true)!;
    toRight.move("ArrowRight", true);
    expect(toRight.selectedText()).toBe("猫后");
    toRight.dispose();
    expect(data).toEqual([]);
  } finally { term.dispose(); }
});

it("moves across a wrapped line without adding a line break and rejects stale selections after trim or reflow", async () => {
  const { term } = await openTerminal(true);
  try {
    term.resize(6, 4);
    term.options.scrollback = 2;
    const write = (text: string) => new Promise<void>((resolve) => term.write(text, resolve));
    await write("ab猫cdEF\r\nnext");
    term.select(4, 0, 2);
    const wrapped = createTerminalCopyMode(term, true)!;
    wrapped.move("ArrowRight", true);
    expect(wrapped.selectedText()).toBe("cdE");
    wrapped.move("ArrowDown", true);
    expect(wrapped.selectedText()).toBe("cdEF\nn");
    await write("\r\ntrim".repeat(12));
    expect(wrapped.isValid()).toBe(false);
    expect(wrapped.selectedText()).toBe("");
    wrapped.dispose();

    const resized = createTerminalCopyMode(term, false)!;
    term.resize(6, 5);
    expect(resized.isValid()).toBe(false);
    resized.dispose();
    await write("\x1b[?1049h");
    expect(createTerminalCopyMode(term, false)).toBeUndefined();
  } finally { term.dispose(); }
});

it("programmatic ranges do not inherit rectangular mouse selection", async () => {
  vi.stubGlobal("OffscreenCanvas", undefined);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? 320 : Number.parseFloat(this.style.width) || 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? 16 : Number.parseFloat(this.style.height) || 0;
  });
  const { term } = await openTerminal(true);
  try {
    term.resize(10, 4);
    await new Promise<void>((resolve) => term.write("abcdefghij\r\nklmnopqrst", resolve));
    const screen = term.element!.querySelector<HTMLElement>(".xterm-screen")!;
    const bounds = new DOMRect(0, 0, screen.offsetWidth, screen.offsetHeight);
    vi.spyOn(screen, "getBoundingClientRect").mockReturnValue(bounds);
    const mouse = (type: string, column: number, row: number, buttons: number) => {
      screen.dispatchEvent(new MouseEvent(type, { button: 0, buttons, detail: 1, altKey: true, bubbles: true, cancelable: true,
        clientX: bounds.width * (column + 0.2) / term.cols, clientY: bounds.height * (row + 0.5) / term.rows }));
    };
    mouse("mousedown", 2, 0, 1);
    mouse("mousemove", 3, 1, 1);
    mouse("mouseup", 3, 1, 0);
    expect(term.getSelection()).toBe("c\nm");
    const copyMode = createTerminalCopyMode(term, true)!;
    expect(copyMode.selectedText()).toBe("c\nm");
    copyMode.dispose();
    term.select(2, 0, 11);
    expect(term.getSelection()).toBe("cdefghij\nklm");
  } finally { term.dispose(); }
});

const osc133 = (marker: string) => `\x1b]133;${marker}\x07`;
const osc7 = (uri: string) => `\x1b]7;file://${uri}\x07`;

function TerminalWorkspaceHarness(props: TerminalWorkspaceProps) {
  return createElement(I18nProvider, { value: useI18n("en"), children: createElement(TerminalWorkspace, props) });
}

async function openLiveTerminal(buffer: "normal" | "alternate" = "normal", {
  verifyCursor = false, previewInlineAiCommand, suggestInlineAiCommand, classifyCommand, sessionKind = "local", onSendAttachmentToAgent,
}: {
  verifyCursor?: boolean;
  classifyCommand?: TerminalPlatform["classifyCommand"];
  previewInlineAiCommand?: TerminalPlatform["previewInlineAiCommand"];
  suggestInlineAiCommand?: TerminalPlatform["suggestInlineAiCommand"];
  sessionKind?: "local" | "ssh";
  onSendAttachmentToAgent?: TerminalWorkspaceProps["onSendAttachmentToAgent"];
} = {}) {
  configureTerminalTestEnvironment(true);
  vi.stubGlobal("OffscreenCanvas", undefined);
  vi.spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? 320 : Number.parseFloat(this.style.width) || 640;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? 16 : Number.parseFloat(this.style.height) || 240;
  });
  const terminalOpen = vi.spyOn(WorkspaceTerminal.prototype, "open");
  let stream: ((event: TerminalStreamEvent) => void) | undefined;
  const spawn = vi.fn<TerminalPlatform["spawn"]>((_, onEvent) => {
    stream = onEvent;
    const index = terminalOpen.mock.contexts.length;
    return Promise.resolve({ sessionId: index === 1 ? "running-cli" : `pane-${index}`,
      shellName: sessionKind === "ssh" ? "Staging Alias" : "zsh", initialCwd: "/project", pid: 1000, sessionKind });
  });
  const writeToPty = vi.fn<TerminalPlatform["write"]>().mockResolvedValue(undefined);
  const writeClipboardText = vi.fn<NonNullable<TerminalPlatform["writeClipboardText"]>>().mockResolvedValue(undefined);
  const kill = vi.fn<TerminalPlatform["kill"]>().mockResolvedValue(undefined);
  const openUrl = vi.fn<TerminalPlatform["openUrl"]>().mockResolvedValue(undefined);
  const openLocalPath = vi.fn<NonNullable<TerminalPlatform["openLocalPath"]>>().mockResolvedValue(undefined);
  const resolveLocalPath = vi.fn<NonNullable<TerminalPlatform["resolveLocalPath"]>>((_, path, cwd) => {
    if (path === "missing.pdf") return Promise.resolve(null);
    const absolute = path.startsWith("file://") ? decodeURI(new URL(path).pathname) : `${cwd}/${path}`;
    const kind = absolute.endsWith(".html") ? "html" : path === "reports/" ? "directory" : "file";
    return Promise.resolve({ path: absolute.replace(/\/$/u, ""), kind });
  });
  const api: TerminalPlatform = {
    listProfiles: vi.fn<TerminalPlatform["listProfiles"]>().mockResolvedValue([]),
    spawn,
    write: writeToPty,
    writeClipboardText,
    resize: vi.fn<TerminalPlatform["resize"]>().mockResolvedValue(undefined),
    kill,
    ack: vi.fn<TerminalPlatform["ack"]>().mockResolvedValue(undefined),
    openUrl,
    openLocalPath,
    resolveLocalPath,
    previewInlineAiCommand,
    suggestInlineAiCommand,
    classifyCommand,
    getCwd: vi.fn<TerminalPlatform["getCwd"]>().mockResolvedValue("/project"),
  };
  const openInCode = vi.fn();
  const resolve = vi.fn<TerminalCodeNavigation["resolve"]>(({ path, line, column }) => Promise.resolve({
    projectId: "project", path: path.replace(/^\/project\//u, ""),
    position: line === undefined ? undefined : { line: line - 1, character: (column ?? 1) - 1 },
  }));
  const file = vi.fn<CodeReviewPlatform["file"]>().mockResolvedValue({
    before: null, after: { state: "text", text: "# Draft design\n\n| Stage | Status |\n| --- | --- |\n| Review | Ready |" },
    evidence: null, indexOnly: false,
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  if (verifyCursor) {
    const styles = document.createElement("style");
    styles.textContent = readFileSync("src/styles/terminal.css", "utf8");
    document.head.append(styles);
    onTestFinished(() => styles.remove());
  }
  const reveal = createRef<(paneId: string, commandId: string) => boolean>();
  const workspace = (detailsOpen: boolean) => createElement(QueryClientProvider, { client: queryClient, children: createElement(TerminalWorkspaceHarness, {
    api, visible: true, detailsOpen, revealCommandRef: reveal, onSendAttachmentToAgent, codeReview: { file }, codeNavigation: { projectId: "project", resolve, open: openInCode },
  }) });
  const { unmount, rerender } = render(workspace(false));
  const details = (open: boolean) => rerender(workspace(open));
  onTestFinished(() => {
    unmount();
    queryClient.clear();
  });
  await waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  const term = terminalOpen.mock.contexts[0] as WorkspaceTerminal;
  act(() => term.resize(28, 10));
  const write = (text: string) => act(async () => {
    stream?.({ kind: "data", bytes: Array.from(new TextEncoder().encode(text)) });
    const current = terminalOpen.mock.contexts.at(-1) as WorkspaceTerminal;
    await new Promise<void>((done) => current.write("", done));
  });
  const isAlternate = buffer === "alternate";
  await write(`${osc133("A")}project> cli\r\n${osc7("localhost/project/analysis")}${osc133("C")}${isAlternate ? "\x1b[?1049h" : "history\r\n".repeat(20)}\x1b[?1000h\x1b[?1006h`);
  expect(term.buffer.active.type).toBe(buffer);
  const element = term.element!.querySelector<HTMLElement>(".xterm-screen")!;
  const bounds = new DOMRect(20, 30, 280, 200);
  element.style.padding = "0px";
  vi.spyOn(term.element!, "offsetWidth", "get").mockReturnValue(bounds.width);
  vi.spyOn(term.element!, "offsetHeight", "get").mockReturnValue(bounds.height);
  vi.spyOn(term.element!, "getBoundingClientRect").mockReturnValue(bounds);
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(bounds);
  const pointAt = (text: string) => {
    const row = Array.from({ length: term.rows }, (_, index) => index).find((index) =>
      term.buffer.active.getLine(term.buffer.active.viewportY + index)?.translateToString().includes(text));
    expect(row).toBeDefined();
    return { clientX: 20 + 80, clientY: 30 + (row! + 0.5) * 20 };
  };
  const click = (point: ReturnType<typeof pointAt>, metaKey: boolean) => {
    fireEvent.mouseDown(element, { ...point, button: 0, buttons: 1, metaKey });
    fireEvent.mouseUp(element, { ...point, button: 0, metaKey });
  };
  const hover = async (point: ReturnType<typeof pointAt>) => {
    fireEvent.mouseMove(element, point);
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    await waitFor(() => expect(element).toHaveAttribute("data-terminal-link"));
    if (verifyCursor) expect(getComputedStyle(element).cursor).toBe("pointer");
  };
  const release = () => {
    fireEvent.keyUp(window, { key: "Meta", metaKey: false });
    expect(element).not.toHaveAttribute("data-terminal-link");
    if (verifyCursor) expect(getComputedStyle(element).cursor).not.toBe("pointer");
  };

  return { term, details, reveal, terminals: terminalOpen.mock.contexts, element, write, pointAt, click, hover, release, openUrl, openLocalPath, resolveLocalPath, openInCode, file, spawn, kill, writeToPty, writeClipboardText };
}

const programSelection = (text: string) => `\x1b]52;c;${btoa(String.fromCharCode(...new TextEncoder().encode(text)))}\x07`;

it.each(["local", "ssh"] as const)("copies a foreground program selection once with Command+C in %s", async (sessionKind) => {
  const { term, write, writeToPty, writeClipboardText } = await openLiveTerminal("alternate", { sessionKind });
  const input = term.textarea!;
  term.focus();
  await write(programSelection("older") + programSelection("当前分支\nworktree"));
  expect(writeClipboardText).not.toHaveBeenCalled();
  expect(ui.queryByText(/Right-click and choose Copy Program Selection/)).toBeNull();
  const copy = { key: "c", code: "KeyC", metaKey: true, keyCode: 67 };
  expect(fireEvent.keyDown(input, copy)).toBe(false);
  fireEvent.keyDown(input, copy);
  await act(() => Promise.resolve());
  fireEvent.keyDown(input, copy);
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("当前分支\nworktree");
  expect(writeToPty).not.toHaveBeenCalled();
  expect(input).toHaveFocus();
  fireEvent.keyDown(input, { key: "c", keyCode: 67, ctrlKey: true });
  expect(writeToPty).toHaveBeenCalledExactlyOnceWith("running-cli", new Uint8Array([3]));
});

it("handles native Copy once without a second write through the desktop bridge", async () => {
  const { term, write, writeClipboardText } = await openLiveTerminal("alternate");
  term.focus();
  await write(programSelection("program text"));
  const clipboardData = { setData: vi.fn() };
  expect(fireEvent.copy(term.textarea!, { clipboardData })).toBe(false);
  expect(fireEvent.copy(term.textarea!, { clipboardData })).toBe(true);
  expect(clipboardData.setData).toHaveBeenCalledExactlyOnceWith("text/plain", "program text");
  expect(writeClipboardText).not.toHaveBeenCalled();
});

it("allows retry after clipboard failure and keeps newer program selections during an in-flight copy", async () => {
  const { term, write, writeClipboardText } = await openLiveTerminal("alternate");
  const copy = () => fireEvent.keyDown(term.textarea!, { key: "Process", code: "KeyC", metaKey: true, keyCode: 229 });
  term.focus();
  writeClipboardText.mockRejectedValueOnce(new Error("unavailable"));
  await write(programSelection("first"));
  copy();
  expect(await ui.findByText("Could not copy to the clipboard")).toBeVisible();
  let finish!: () => void;
  writeClipboardText.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
  copy();
  await write(programSelection("second"));
  finish();
  await act(() => Promise.resolve());
  copy();
  expect(writeClipboardText.mock.calls).toEqual([["first"], ["first"], ["second"]]);
});

it("prioritizes the terminal selection and never copies stale or replaced program text", async () => {
  const { term, write, writeClipboardText } = await openLiveTerminal();
  const input = term.textarea!;
  const copy = { key: "c", code: "KeyC", metaKey: true, keyCode: 67 };
  term.focus();
  await write("\r\nlocal" + programSelection("remote"));
  term.select(0, term.buffer.active.baseY + term.buffer.active.cursorY, 5);
  fireEvent.keyDown(input, copy);
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("local");
  term.clearSelection();
  fireEvent.keyDown(input, copy);
  expect(writeClipboardText).toHaveBeenCalledTimes(1);
  await write(programSelection("expired"));
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
  fireEvent.keyDown(input, copy);
  expect(writeClipboardText).toHaveBeenCalledTimes(1);
});

it.each([
  ["normal", "Tab", 9],
  ["normal", "Tab", 229],
  ["alternate", "Process", 229],
  ["alternate", "Tab", 0],
] as const)("sends one completion Tab to the SSH CLI (%s, %s, %i)", async (buffer, key, keyCode) => {
  const { term, write, writeToPty } = await openLiveTerminal(buffer, { sessionKind: "ssh" });
  await write("\x1b[?2004h> \x1b[2msuggestion\x1b[0m");
  const textarea = term.textarea!;
  term.focus();
  const options = { key, code: "Tab", keyCode };
  const allowDefault = fireEvent.keyDown(textarea, options);
  fireEvent.keyPress(textarea, { key: "Tab", code: "Tab", charCode: 9 });
  fireEvent.keyUp(textarea, options);
  // Let any duplicate queued behind the first asynchronous write drain.
  await Promise.resolve();
  expect(writeToPty).toHaveBeenCalledExactlyOnceWith("running-cli", new Uint8Array([9]));
  expect(allowDefault).toBe(false);
  expect(textarea).toHaveFocus();
});

it("leaves Tab to active IME candidates and preserves Ctrl+Tab and Shift+Tab", async () => {
  const { term, writeToPty } = await openLiveTerminal("normal", { sessionKind: "ssh" });
  const textarea = term.textarea!;
  const tab = { key: "Tab", code: "Tab", keyCode: 9 };
  fireEvent.compositionStart(textarea);
  fireEvent.compositionUpdate(textarea, { data: "zhong" });
  fireEvent.keyDown(textarea, { ...tab, keyCode: 229 });
  fireEvent.compositionEnd(textarea, { data: "" });
  expect(fireEvent.keyDown(textarea, { ...tab, ctrlKey: true })).toBe(false);
  expect(writeToPty).not.toHaveBeenCalled();
  fireEvent.keyDown(textarea, { ...tab, shiftKey: true });
  expect(writeToPty).toHaveBeenCalledExactlyOnceWith("running-cli", new Uint8Array([27, 91, 90]));
});

describe("terminal input boundaries", () => {
  const safe = { level: "readOnly", categories: [], reasons: [], requiresExplicitConfirmation: false } as const;
  async function setup(overrides: Partial<QuickCommand> = {}, split = false) {
    saveQuickCommands([{ id: "fixture", name: "Fixture", category: "Test", command: "echo test", sendEnter: true, parameters: [], ...overrides }]);
    saveQuickBarVisible(true);
    onTestFinished(() => {
      localStorage.removeItem("nodalstudio:terminal:quick-commands-v1");
      localStorage.removeItem("nodalstudio:terminal:quick-bar-visible-v1");
    });
    const classify = vi.fn<NonNullable<TerminalPlatform["classifyCommand"]>>().mockResolvedValue({ ...safe, categories: [], reasons: [] });
    const { term, spawn, write, writeToPty, terminals } = await openLiveTerminal("normal", { classifyCommand: classify });
    await write(`\x1b[?1000l\x1b[?1006l${osc133("D;0")}${osc133("A")}project> `);
    if (split) {
      fireEvent.keyDown(term.textarea!, { key: "d", code: "KeyD", keyCode: 68, metaKey: true });
      await waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
      fireEvent.click(ui.getByRole("button", { name: /Toggle Broadcast Sync/ }));
    }
    const active = terminals.at(-1) as WorkspaceTerminal;
    writeToPty.mockClear();
    const writes = () => writeToPty.mock.calls.map(([id, data]) =>
      [id, typeof data === "string" ? data : new TextDecoder().decode(data)]);
    const chip = () => fireEvent.click(ui.getByRole("button", { name: "Fixture" }));
    return { active, first: term, classify, chip, writes, writeToPty, spawn };
  }

  it.each(["Insert only", "Run command"])("keeps a secret in the source pane for %s", async (action) => {
    const { chip, writes, classify } = await setup({
      command: "echo {{param.note}}", parameters: [{ name: "note", label: "Note", kind: "secret", required: true }],
    }, true);
    chip();
    fireEvent.change(ui.getByLabelText(/Note/), { target: { value: "fixture-only" } });
    fireEvent.click(ui.getByRole("button", { name: action }));
    await waitFor(() => expect(writes()).toEqual([["pane-2", "echo fixture-only" + (action === "Run command" ? "\r" : "")]]));
    if (action === "Run command") expect(classify).toHaveBeenCalledWith("echo fixture-only", false, false);
    else {
      expect(classify).not.toHaveBeenCalled();
      expect(ui.getByText("Isolated (not syncing)")).toBeVisible();
    }
  });

  it("sends a non-secret command once to each pane after the source acknowledges it", async () => {
    const { chip, writes, writeToPty } = await setup({}, true);
    let finish!: () => void;
    writeToPty.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    chip();
    await waitFor(() => expect(writes()).toEqual([["pane-2", "echo test\r"]]));
    finish();
    await waitFor(() => expect(writes()).toEqual([["pane-2", "echo test\r"], ["running-cli", "echo test\r"]]));
  });

  it("stops broadcast if a quick command recipient reaches a password prompt before source acknowledgement", async () => {
    const { chip, first, writes, writeToPty } = await setup({}, true);
    let finish!: () => void;
    writeToPty.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    chip();
    await waitFor(() => expect(writes()).toEqual([["pane-2", "echo test\r"]]));
    await act(() => new Promise<void>(done => first.write("\r\nPassword: ", done)));
    await act(() => { finish(); return Promise.resolve(); });
    expect(ui.getByRole("button", { name: /Toggle Broadcast Sync/ })).toHaveAttribute("aria-pressed", "false");
    expect(writes()).toEqual([["pane-2", "echo test\r"]]);
  });

  it("invalidates the previous risk decision after editing a parameter", async () => {
    const { chip, classify, writes } = await setup({
      command: "echo {{param.note}}", parameters: [{ name: "note", label: "Note", kind: "text", defaultValue: "before" }],
    });
    classify.mockResolvedValueOnce({ level: "highRisk", requiresExplicitConfirmation: true, reasons: [], categories: [] });
    chip();
    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name: "Run command" }));
      await classify.mock.results[0].value;
    });
    expect(ui.getByRole("button", { name: "Confirm execution" })).toBeVisible();
    expect(writes()).toEqual([]);
    fireEvent.change(ui.getByLabelText("Note"), { target: { value: "after" } });
    expect(ui.queryByRole("button", { name: "Confirm execution" })).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "Run command" }));
    await waitFor(() => expect(writes()).toEqual([["running-cli", "echo after\r"]]));
    expect(classify.mock.calls.map(([command]) => command)).toEqual(["echo before", "echo after"]);
  });

  it("cancels a pending check when the selected terminal changes", async () => {
    const { classify, chip, spawn, writes } = await setup();
    let finish!: () => void;
    classify.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ ...safe, categories: [], reasons: [] });
    }));
    chip();
    expect(classify).toHaveBeenCalledOnce();
    fireEvent.click(ui.getByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    await act(() => { finish(); return Promise.resolve(); });
    expect(writes()).toEqual([]);
  });

  it("keeps a draft intact and never submits a failed assessment", async () => {
    const { classify, chip, writes, active } = await setup();
    classify.mockRejectedValueOnce(new Error("offline"));
    chip();
    expect(await ui.findByText(/Could not check command risk/)).toBeVisible();
    expect(writes()).toEqual([]);
    fireEvent.click(ui.getByRole("button", { name: "Cancel" }));
    await act(() => { commitText(active.textarea!, "draft"); return Promise.resolve(); });
    chip();
    expect(await ui.findByText(/draft present/)).toBeVisible();
    expect(writes()).toEqual([["running-cli", "draft"]]);
  });

  it("respects confirmation and risk checks from the palette", async () => {
    const { active, classify, writes } = await setup({ confirmAlways: true });
    classify.mockResolvedValue({ level: "highRisk", requiresExplicitConfirmation: true, reasons: ["Review fixture"], categories: [] });
    fireEvent.keyDown(active.textarea!, { key: "p", keyCode: 80, metaKey: true, shiftKey: true });
    const palette = ui.getByRole("textbox", { name: "Terminal Command Palette" });
    fireEvent.change(palette, { target: { value: "!Fixture" } });
    fireEvent.keyDown(palette, { key: "Enter", keyCode: 13 });
    expect(writes()).toEqual([]);
    fireEvent.click(ui.getByRole("button", { name: "Run command" }));
    expect(await ui.findByText("Review fixture")).toBeVisible();
    expect(writes()).toEqual([]);
    fireEvent.click(ui.getByRole("button", { name: "Confirm execution" }));
    expect(writes()).toEqual([["running-cli", "echo test\r"]]);
  });

  it("requires bracketed paste for Insert only with a line break", async () => {
    const { active, chip, writes } = await setup({ command: "echo one\r\necho two", sendEnter: false });
    chip();
    expect(ui.getByText(/cannot safely insert/)).toBeVisible();
    expect(writes()).toEqual([]);
    await act(() => new Promise<void>((done) => active.write("\x1b[?2004h", done)));
    fireEvent.click(ui.getByRole("button", { name: "Insert only" }));
    expect(writes()).toEqual([["running-cli", "\x1b[200~echo one\recho two\x1b[201~"]]);
  });

  it("mirrors Mac editing keys but keeps automatic cursor replies in their originating pane", async () => {
    const { active, writes } = await setup({}, true);
    await act(() => new Promise<void>((done) => active.write("\x1b[6n", done)));
    expect(writes()).toEqual([["pane-2", "\x1b[1;1R"]]);
    for (const [key, mods] of [["ArrowLeft", { altKey: true }], ["Backspace", { metaKey: true }]] as const) {
      fireEvent.keyDown(active.textarea!, { key, ...mods });
      await act(() => Promise.resolve());
    }
    expect(writes().slice(1)).toEqual([["pane-2", "\x1bb"], ["running-cli", "\x1bb"], ["pane-2", "\x15"], ["running-cli", "\x15"]]);
  });

  it("keeps reviewed pastes and follow-up keys out of sibling shells", async () => {
    const { active, writes } = await setup({}, true);
    await act(async () => {
      fireEvent.paste(active.textarea!, { clipboardData: { getData: () => "one\ntwo", items: [], files: [] } });
      await Promise.resolve();
    });
    const review = within(ui.getByRole("dialog", { name: "Review terminal paste" }));
    const paste = review.getByRole("button", { name: "Paste text" });
    await waitFor(() => expect(paste).toBeEnabled());
    fireEvent.click(paste);
    await waitFor(() => expect(ui.getByText("Isolated (not syncing)")).toBeVisible());
    fireEvent.keyDown(active.textarea!, { key: "Enter", keyCode: 13 });
    await act(() => Promise.resolve());
    expect(writes()).toEqual([["pane-2", "one\rtwo"], ["pane-2", "\r"]]);
  });

  it("preserves a draft at a secondary prompt until the next primary prompt", async () => {
    const { active, chip, writes } = await setup();
    await act(() => { commitText(active.textarea!, "echo partial"); return Promise.resolve(); });
    await act(() => new Promise<void>(done => active.write("\r\n" + osc133("A;k=s") + "continue> ", done)));
    chip();
    expect(await ui.findByText(/draft present/)).toBeVisible();
    expect(writes()).toEqual([["running-cli", "echo partial"]]);
    fireEvent.click(ui.getByRole("button", { name: "Cancel" }));
    await act(() => new Promise<void>(done => active.write("\r\n" + osc133("A") + "project> ", done)));
    chip();
    await waitFor(() => expect(writes().at(-1)).toEqual(["running-cli", "echo test\r"]));
  });

  it.each(["prompt", "edit", "sensitive"] as const)("checks the next line after a fast integrated shell response (%s)", async (mode) => {
    const { active, writes, writeToPty } = await setup();
    let finish!: () => void;
    writeToPty.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    await act(async () => {
      fireEvent.paste(active.textarea!, { clipboardData: { getData: () => "echo one\necho two", items: [], files: [] } });
      await Promise.resolve();
    });
    const line = ui.getByRole("button", { name: "Send line by line" });
    await waitFor(() => expect(line).toBeEnabled());
    fireEvent.click(line);
    await waitFor(() => expect(writes()).toEqual([["running-cli", "echo one\r"]]));
    // The first program can finish and print the next prompt before the write ACK.
    const prompt = mode === "sensitive" ? "Password: " : "project> ";
    await act(() => new Promise<void>(done => active.write(
      osc133("C") + "one\r\n" + osc133("D;0") + osc133("A") + prompt, done)));
    if (mode === "edit") act(() => commitText(active.textarea!, "manual"));
    await act(async () => { finish(); await new Promise(resolve => setTimeout(resolve, 150)); });
    const expected = [["running-cli", "echo one\r"]];
    if (mode !== "sensitive") expected.push(["running-cli", mode === "edit" ? "manual" : "echo two"]);
    expect(writes()).toEqual(expected);
  });

  it("stops a slow line sender when the user leaves the pane before the first ACK", async () => {
    const { active, writes, writeToPty, spawn } = await setup();
    let finish!: () => void;
    writeToPty.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    await act(async () => {
      fireEvent.paste(active.textarea!, { clipboardData: { getData: () => "first\nsecond", items: [], files: [] } });
      await Promise.resolve();
    });
    const review = within(ui.getByRole("dialog", { name: "Review terminal paste" }));
    const line = review.getByRole("button", { name: "Send line by line" });
    await waitFor(() => expect(line).toBeEnabled());
    fireEvent.click(line);
    await waitFor(() => expect(writes()).toEqual([["running-cli", "first\r"]]));
    fireEvent.click(ui.getByRole("button", { name: "New Terminal" }));
    await waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    await act(async () => { finish(); await new Promise(resolve => setTimeout(resolve, 130)); });
    expect(writes()).toEqual([["running-cli", "first\r"]]);
  });

  it("never broadcasts a queued or subsequent Return after the source fails", async () => {
    const { active, writeToPty, writes } = await setup({}, true);
    writeToPty.mockRejectedValueOnce(new Error("fixture"));
    const enter = () => fireEvent.keyDown(active.textarea!, { key: "Enter", keyCode: 13 });
    fireEvent.keyDown(active.textarea!, { key: "a", keyCode: 65 });
    enter();
    await act(() => Promise.resolve());
    enter();
    expect(writes()).toEqual([["pane-2", "a"]]);
  });

  it.each([229, 0])("recovers idle IME keys with code %i but preserves candidate selection", async (keyCode) => {
    const { term, writeToPty, write } = await openLiveTerminal("alternate", { sessionKind: "ssh" });
    const field = term.textarea!;
    const press = (code: string, shiftKey = false) => fireEvent.keyDown(field, { key: "Process", code, keyCode, shiftKey });
    fireEvent.compositionStart(field);
    fireEvent.compositionUpdate(field, { data: "pin" });
    for (const code of ["Tab", "ArrowDown", "Escape"]) press(code, code === "Tab");
    fireEvent.compositionEnd(field, { data: "" });
    press("Enter");
    expect(writeToPty).not.toHaveBeenCalled();
    press("Tab", true);
    for (const code of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape"]) press(code);
    await write("\x1b[?1h");
    press("ArrowUp");
    await act(() => Promise.resolve());
    expect(writeToPty.mock.calls.map(([, bytes]) => typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)).join(""))
      .toBe("\x1b[Z\x1b[A\x1b[B\x1b[D\x1b[C\x1b\x1bOA");
  });
});

it("keeps an inline AI insertion and the next Return in its original pane during broadcast", async () => {
  const { term, spawn, terminals, writeToPty } = await openLiveTerminal("normal", {
    previewInlineAiCommand: ({ prompt }) => Promise.resolve({
      origin: "https://fixture.example", model: "fixture", userPrompt: prompt, reviewKey: "confirmed",
    }),
    suggestInlineAiCommand: () => Promise.resolve({
      command: "pwd", explanation: "Print the working directory", model: "fixture",
      risk: { level: "readOnly", requiresExplicitConfirmation: false, reasons: [], categories: [] },
    }),
  });
  fireEvent.keyDown(term.textarea!, { key: "d", code: "KeyD", keyCode: 68, metaKey: true });
  await waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  fireEvent.click(ui.getByRole("button", { name: /Toggle Broadcast Sync/ }));
  const active = terminals.at(-1) as WorkspaceTerminal;
  act(() => key(active.textarea!, "keydown", "i", 73, { metaKey: true }));
  fireEvent.change(await ui.findByRole("textbox", { name: /Describe a command/ }), { target: { value: "Show my directory" } });
  fireEvent.click(ui.getByRole("button", { name: "Preview request" }));
  fireEvent.click(await ui.findByRole("button", { name: "Generate" }));
  writeToPty.mockClear();
  fireEvent.click(await ui.findByRole("button", { name: "Insert in terminal" }));
  expect(await ui.findByText("Isolated (not syncing)")).toBeVisible();
  fireEvent.keyDown(active.textarea!, { key: "Enter", keyCode: 13 });
  await act(() => Promise.resolve());
  expect(writeToPty.mock.calls.map(([session, data]) =>
    [session, typeof data === "string" ? data : new TextDecoder().decode(data)])).toEqual([["pane-2", "pwd"], ["pane-2", "\r"]]);
});

it("runs an inline AI command only into the original terminal at a confirmed empty prompt", async () => {
  const suggest = vi.fn<NonNullable<TerminalPlatform["suggestInlineAiCommand"]>>().mockResolvedValue({
    command: "pwd", explanation: "Print the working directory", model: "fixture",
    risk: { level: "readOnly", requiresExplicitConfirmation: false, reasons: [], categories: [] },
  });
  const { term, write, writeToPty } = await openLiveTerminal("normal", {
    previewInlineAiCommand: ({ prompt }) => Promise.resolve({
      origin: "https://fixture.example", model: "fixture", userPrompt: prompt, reviewKey: "confirmed",
    }),
    suggestInlineAiCommand: suggest,
  });
  act(() => key(term.textarea!, "keydown", "i", 73, { metaKey: true }));
  const prompt = await ui.findByRole("textbox", { name: /Describe a command/ });
  fireEvent.change(prompt, { target: { value: "Show my directory" } });
  fireEvent.click(ui.getByRole("button", { name: "Preview request" }));
  fireEvent.click(await ui.findByRole("button", { name: "Generate" }));
  const run = await ui.findByRole("button", { name: "Run" });
  const writes = writeToPty.mock.calls.length;
  fireEvent.click(run);
  expect(ui.getByRole("alert")).toHaveTextContent("requires an empty shell prompt");
  expect(writeToPty).toHaveBeenCalledTimes(writes);
  await write(`\x1b[?1000l\x1b[?1006l${osc133("D;0")}${osc133("A")}project> `);
  fireEvent.click(run);
  await waitFor(() => expect(writeToPty.mock.calls.slice(writes).map(([session, data]) =>
    [session, typeof data === "string" ? data : new TextDecoder().decode(Uint8Array.from(data))])).toEqual([["running-cli", "pwd\r"]]));
  expect(ui.queryByRole("dialog", { name: "Inline Terminal AI" })).toBeNull();
});

it.each([
  {
    name: "a plain HTTP URL",
    output: "http://localhost:1420/",
    label: "http://localhost",
    url: "http://localhost:1420/",
  },
  {
    name: "an OSC 8 link with a filename as its label",
    output: "\x1b]8;;https://example.test/hidden\x07guide.md\x1b]8;;\x07",
    label: "guide.md",
    url: "https://example.test/hidden",
  },
])("opens $name as a URL from a live CLI", async ({ output, label, url }) => {
  const { write, pointAt, click, hover, release, openUrl, resolveLocalPath } = await openLiveTerminal();
  await write("中文 " + output + "\r\n");
  const point = pointAt(label);
  click(point, false);
  expect(openUrl).not.toHaveBeenCalled();
  await hover(point);
  click(point, true);
  await waitFor(() => expect(openUrl).toHaveBeenCalledExactlyOnceWith(url));
  expect(resolveLocalPath).not.toHaveBeenCalled();
  release();
});

it.each([
  { output: '"build report.html"', label: "build report", input: "build report.html", path: "build report.html", cwd: "/project/analysis" },
  { output: "reports/", label: "reports/", input: "reports/", path: "reports", cwd: "/project/analysis" },
  { output: "draft.pdf", label: "draft.pdf", input: "draft.pdf", path: "draft.pdf", cwd: "/project/analysis" },
  {
    output: "file:///project/analysis/docs/report%20full.html",
    label: "file:///",
    input: "file:///project/analysis/docs/report%20full.html",
    path: "docs/report full.html",
    cwd: undefined,
  },
])("opens $output through the system from a live CLI", async ({ output, label, input, path, cwd }) => {
  const { write, pointAt, click, hover, release, openLocalPath, resolveLocalPath } = await openLiveTerminal();
  await write("中文 " + output + "\r\n");
  const point = pointAt(label);
  await hover(point);
  click(point, true);
  await waitFor(() => expect(openLocalPath).toHaveBeenCalledExactlyOnceWith("running-cli", "/project/analysis/" + path));
  expect(resolveLocalPath).toHaveBeenCalledWith("running-cli", input, cwd);
  release();
});

it("opens a relative code path at its reported line and column", async () => {
  const { write, pointAt, click, hover, release, openInCode, resolveLocalPath } = await openLiveTerminal();
  await write("中文 src/main.ts:42:7\r\n");
  const point = pointAt("src/main.ts");
  await hover(point);
  click(point, true);
  await waitFor(() => expect(openInCode).toHaveBeenCalledExactlyOnceWith({
    projectId: "project", path: "analysis/src/main.ts", position: { line: 41, character: 6 },
  }));
  expect(resolveLocalPath).toHaveBeenCalledWith("running-cli", "src/main.ts", "/project/analysis");
  release();
});

it("leaves a missing file without a link", async () => {
  const { write, pointAt, element, release, resolveLocalPath, openLocalPath } = await openLiveTerminal();
  await write("中文 missing.pdf\r\n");
  fireEvent.mouseMove(element, { ...pointAt("missing.pdf"), metaKey: true });
  await waitFor(() => expect(resolveLocalPath).toHaveBeenCalledWith("running-cli", "missing.pdf", "/project/analysis"));
  expect(element).not.toHaveAttribute("data-terminal-link");
  expect(openLocalPath).not.toHaveBeenCalled();
  release();
});

it.each(["normal", "alternate"] as const)("opens Markdown from the live %s buffer and restores the terminal viewport", async (buffer) => {
  const { term, element, write, pointAt, click, hover, release, resolveLocalPath, openInCode, file, spawn, kill, writeToPty } =
    await openLiveTerminal(buffer, { verifyCursor: true });
  await write("中文 docs/development/plan.md\r\n");
  const viewport = term.buffer.active.viewportY;
  const point = pointAt("docs/development/");
  click(point, false);
  expect(ui.getAllByRole("tab")).toHaveLength(1);
  await hover(point);
  expect(element.querySelectorAll(".terminal-link-decoration > span")).toHaveLength(2);
  expect(resolveLocalPath).toHaveBeenCalledWith("running-cli", "docs/development/plan.md", "/project/analysis");
  release();

  const writesBeforeOpen = writeToPty.mock.calls.length;
  click(point, true);
  expect(await ui.findByRole("heading", { name: "Draft design" })).toBeInTheDocument();
  expect(ui.getByRole("table")).toHaveTextContent("Review");
  expect(ui.getAllByRole("tab")).toHaveLength(2);
  expect(ui.getByRole("tab", { name: "plan.md" })).toHaveAttribute("aria-selected", "true");
  expect(file).toHaveBeenCalledWith("project", "analysis/docs/development/plan.md", false);
  expect(writeToPty).toHaveBeenCalledTimes(writesBeforeOpen);
  fireEvent.click(ui.getByRole("button", { name: "Open in Code" }));
  expect(openInCode).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project", path: "analysis/docs/development/plan.md" }));

  if (buffer === "normal") {
    await write("more output\r\n".repeat(12));
    expect(term.buffer.active.viewportY).toBeGreaterThan(viewport);
  }
  fireEvent.click(ui.getByRole("button", { name: "Close plan.md" }));
  await waitFor(() => expect(term.buffer.active.viewportY).toBe(viewport));
  expect(ui.getByRole("tab")).toHaveAttribute("aria-selected", "true");
  expect(term.element).toBe(element.closest(".xterm"));
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(kill).not.toHaveBeenCalled();
});

async function openHistory() {
  const { term } = await openTerminal(true);
  const onExit = vi.fn();
  const history = createTerminalCommandHistory(term, onExit);
  term.parser.registerOscHandler(133, (payload) => { history.accept(payload); return true; });
  term.parser.registerOscHandler(7, (payload) => { history.reportDirectory(parseOsc7Path(payload, true)); return true; });
  term.parser.registerEscHandler({ final: "c" }, () => { history.clear(); return false; });
  term.buffer.onBufferChange(history.changeBuffer);
  term.onResize(({ cols }) => history.resize(cols));
  const write = (text: string) => new Promise<void>((resolve) => term.write(text, resolve));
  return { history, onExit, term, write };
}

it("attaches an SSH failure at its original directory after cd, never routing it to a local checkout", async () => {
  const send = vi.fn<NonNullable<TerminalWorkspaceProps["onSendAttachmentToAgent"]>>();
  const { term, write, details, element, pointAt, resolveLocalPath } =
    await openLiveTerminal("normal", { sessionKind: "ssh", onSendAttachmentToAgent: send });
  await write(`\x1b[?1000l\x1b[?1006l${osc133("D;0")}${osc133("A")}$ pnpm test\r\n` +
    `${osc7("server.test/srv/A")}${osc133("C;cmd=pnpm%20test")}FAIL src/test.ts:12\r\n${osc133("D;1")}` +
    `${osc133("A")}$ cd /srv/B\r\n${osc7("server.test/srv/A")}${osc133("C;cmd=cd%20/srv/B")}${osc133("D;0")}` +
    `${osc7("server.test/srv/B")}${osc133("A")}$ inspect\r\n${osc7("server.test/srv/B")}${osc133("C;cmd=inspect")}next output\r\n${osc133("D;0")}`);
  details(true);
  const row = (await ui.findByText("pnpm test", { selector: ".terminal-command-history-label" })).closest("li")!;
  fireEvent.click(within(row).getByRole("button", { name: "Debug Command Output with Agent" }));
  const payload = send.mock.calls[0][0];
  expect(payload.cwd).toBeUndefined();
  const failure = payload.attachment!;
  expect(failure.meta).toMatchObject({ isRemote: true, cwd: "/srv/A", sshHostName: "Staging Alias",
    commandText: "pnpm test", exitCode: 1 });
  expect(failure.meta.startedAt).toBeTypeOf("string");
  expect(failure.excerpt).toBe("FAIL src/test.ts:12");
  expect(formatAttachmentsForPrompt([failure])).not.toMatch(/Staging Alias|\/srv\/B/);

  fireEvent.contextMenu(element, pointAt("FAIL src"));
  fireEvent.click(await ui.findByText("Add Command to Agent Draft"));
  expect(send.mock.calls[1][0]).toMatchObject({ attachment: { id: failure.id }, switchToWorkspace: false });
  expect(send.mock.calls[1][0].cwd).toBeUndefined();
  expect(resolveLocalPath).not.toHaveBeenCalled();

  const nextRow = term.buffer.active.baseY + term.buffer.active.cursorY - 1;
  act(() => term.select(0, nextRow, 11));
  act(() => key(term.textarea!, "keydown", "i", 73, { metaKey: true }));
  const prompt = await ui.findByRole("textbox", { name: /Describe a command/ });
  fireEvent.change(prompt, { target: { value: "Compare" } });
  fireEvent.click(ui.getByRole("button", { name: "Include latest error" }));
  fireEvent.click(ui.getByRole("button", { name: "Include selection" }));
  fireEvent.click(ui.getByRole("button", { name: "Continue in Agents" }));
  expect(send.mock.calls[2][0]).toMatchObject({
    prompt: "Compare",
    attachment: { id: failure.id, meta: { cwd: "/srv/A", exitCode: 1 } },
    additionalAttachment: { kind: "terminal_selection", excerpt: "next output", meta: { cwd: "/srv/B" } },
  });
  expect(send.mock.calls[2][0].cwd).toBeUndefined();
  expect(ui.getByText(/The current directory has changed/)).toBeVisible();
  fireEvent.click(ui.getByRole("button", { name: "Review agent draft" }));
  expect(send.mock.calls[3][0]).toMatchObject({ attachment: { id: failure.id }, switchToWorkspace: true });
  expect(send.mock.calls[3][0].cwd).toBeUndefined();
});

it("keeps unknown SSH origins unknown and distinguishes equal command numbers across reconnects", async () => {
  const send = vi.fn<NonNullable<TerminalWorkspaceProps["onSendAttachmentToAgent"]>>();
  const { details, write, spawn, reveal, writeToPty } = await openLiveTerminal("normal", { sessionKind: "ssh", onSendAttachmentToAgent: send });
  details(true);
  const sendFailure = async (text: string) => {
    await write(`${osc133("D;0")}${osc133("A")}$ verify\r\n${osc133("C;cmd=verify")}` +
      `${osc7("localhost/late")}${text}\r\n${osc133("D;2")}${osc7("localhost/current")}${osc133("A")}`);
    const row = (await ui.findByText("verify", { selector: ".terminal-command-history-label" })).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Debug Command Output with Agent" }));
    return send.mock.calls.at(-1)![0].attachment!;
  };
  const first = await sendFailure("first output");
  if (first.kind !== "terminal_command") throw new Error("Expected command evidence");
  const revealFirst = () => reveal.current!(first.meta.paneId, first.meta.commandId!);
  const writes = writeToPty.mock.calls.length;
  act(() => { expect(revealFirst()).toBe(true); });
  expect(writeToPty).toHaveBeenCalledTimes(writes);
  expect(first.meta.cwd).toBeUndefined();
  expect(formatAttachmentsForPrompt([first])).toContain("Source: SSH (remote)");
  expect(formatAttachmentsForPrompt([first])).toContain("Remote Directory: unknown");
  act(() => spawn.mock.calls[0][1]({ kind: "exit", exitCode: 255 }));
  fireEvent.click(await ui.findByRole("button", { name: "Reconnect" }));
  await waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  await write(`${osc133("A")}$ cli\r\n${osc133("C")}opened again\r\n`);
  const second = await sendFailure("second output");
  act(() => { expect(revealFirst()).toBe(false); });
  expect(second.meta.paneId).toBe(first.meta.paneId);
  expect(second.meta.commandId).not.toBe(first.meta.commandId);
  expect(mergeAttachments([first], [first, second])?.map(item => item.excerpt)).toEqual(["first output", "second output"]);
});

it("returns to the exact failed command across tabs without replaying it", async () => {
  const send = vi.fn<NonNullable<TerminalWorkspaceProps["onSendAttachmentToAgent"]>>();
  const { details, write, spawn, reveal, writeToPty, kill } = await openLiveTerminal("normal", { onSendAttachmentToAgent: send });
  await write(`${osc133("D;0")}${osc133("A")}$ first\r\n${osc133("C;cmd=first")}old failure\r\n${osc133("D;1")}`);
  details(true);
  fireEvent.click(await ui.findByRole("button", { name: "Review agent draft" }));
  const source = send.mock.calls[0][0].attachment!;
  if (source.kind !== "terminal_command") throw new Error("Expected command evidence");
  await write(`${osc133("A")}$ second\r\n${osc133("C;cmd=second")}new failure\r\n${osc133("D;2")}`);
  const card = await ui.findByRole("region", { name: "Failed command" });
  await waitFor(() => expect(card).toHaveTextContent("second"));
  const original = ui.getByRole("tab");
  fireEvent.click(ui.getByRole("button", { name: "New Terminal" }));
  await waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  const writes = writeToPty.mock.calls.length;
  act(() => { expect(reveal.current!(source.meta.paneId, "missing")).toBe(false); });
  expect(original).toHaveAttribute("aria-selected", "false");
  act(() => { expect(reveal.current!(source.meta.paneId, source.meta.commandId!)).toBe(true); });
  expect(original).toHaveAttribute("aria-selected", "true");
  expect(await ui.findByRole("region", { name: "Failed command" })).toHaveTextContent("first");
  expect(writeToPty).toHaveBeenCalledTimes(writes);
  expect(kill).not.toHaveBeenCalled();
});

it("marks only failed prompts without selecting, scrolling, or submitting anything", async () => {
  const { history, term, write } = await openHistory();
  const input = vi.fn();
  term.onData(input);
  const add = vi.spyOn(term, "registerDecoration");
  try {
    await write(`${osc133("A")}$ ok\r\n${osc133("C")}success\r\n${osc133("D;0")}`);
    term.select(0, 1, 7);
    await write(`${osc133("A")}$ test\r\n${osc133("C")}error\r\n${osc133("D;1")}`);
    await write(`${osc133("A")}$ unknown\r\n${osc133("C")}done\r\n${osc133("D")}`);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][0].marker.line).toBe(2);
    expect(add.mock.calls[0][0].layer).toBe("bottom");
    const selector = ".terminal-command-failure";
    await waitFor(() => expect(term.element?.querySelector(selector)).toHaveAttribute("aria-hidden", "true"));
    expect(term.getSelection()).toBe("success");
    expect(term.buffer.active.viewportY).toBe(0);
    expect(history.selectedCommand()).toBeUndefined();
    expect(input).not.toHaveBeenCalled();
    history.clear();
    expect(term.element?.querySelector(selector)).toBeNull();
  } finally { term.dispose(); }
});

it("caps failure decorations independently of command history and retires them with scrollback", async () => {
  const { history, term, write } = await openHistory();
  const add = vi.spyOn(term, "registerDecoration");
  try {
    await write((osc133("A") + "$ bad\r\n" + osc133("C") + "failure\r\n" + osc133("D;2")).repeat(24));
    const marks = add.mock.results.flatMap(result => result.type === "return" && result.value ? [result.value] : []);
    expect(marks).toHaveLength(24);
    expect(marks.filter(mark => !mark.isDisposed)).toHaveLength(12);
    expect(history.listCommands()).toHaveLength(24);
    expect(history.readCommandOutput(history.listCommands()[0].id).ok).toBe(true);
    await write("scroll\r\n".repeat(1100));
    expect(marks.every(mark => mark.isDisposed)).toBe(true);
  } finally { term.dispose(); }
});

it("uses the command directory for historical locations and skips remote or changed directories", async () => {
  const { history, onExit, term, write } = await openHistory();
  try {
    const diagnostic = "src/main.ts:42:7";
    await write(`${osc133("A")}shell> test\r\n${osc7("localhost/project/A%20space%23")}${osc133("C")}${diagnostic}\r\n${osc133("D;0")}`);
    await write(`${osc133("A")}shell> cd B && test\r\n${osc7("localhost/project/A%20space%23")}${osc133("C")}${osc7("localhost/project/B")}${diagnostic}\r\n${osc133("D;1")}`);
    await write(`${osc133("A;aid=42")}shell> nested remote\r\n${osc7("remote.example/project/A")}${osc133("C;aid=42")}${diagnostic}\r\n${osc133("D;5;aid=41")}${osc133("D;130;aid=42")}`);
    await write(`${osc133("A")}shell> cd -q B && test\r\n${osc7("localhost/project/A%20space%23")}${osc133("C")}${diagnostic}\r\n${osc7("localhost/project/B")}${osc133("D;2")}`);
    expect(history.cwdAt(1, 0, diagnostic.length)).toBe("/project/A space#");
    expect(history.cwdAt(0, 0, 6)).toBeUndefined();
    expect(history.cwdAt(3, 0, diagnostic.length)).toBe("/project/B");
    expect(history.cwdAt(5, 0, diagnostic.length)).toBeUndefined();
    expect(history.cwdAt(7, 0, diagnostic.length)).toBeUndefined();
    expect(onExit.mock.calls).toEqual([[0], [1], [130], [2]]);
  } finally { term.dispose(); }
});

it("retains per-command IDs, commandText, exitCode, and row-based lookup after newer commands run", async () => {
  const { history, term, write } = await openHistory();
  try {
    await write(`${osc133("A")}shell> pnpm test\r\n${osc7("localhost/repo/wt-a")}${osc133("C;cmd=pnpm%20test")}FAIL src/app.test.ts\r\n${osc133("D;1")}`);
    await write(`${osc133("A")}shell> git status\r\n${osc7("localhost/repo/wt-b")}${osc133("C;cmd=git%20status")}nothing to commit\r\n${osc133("D;0")}`);

    const list = history.listCommands();
    expect(list).toHaveLength(2);
    expect(history.latestFailedCommand()?.id).toBe(list[0].id);
    expect(list[0]).toMatchObject({
      commandText: "pnpm test",
      cwd: "/repo/wt-a",
      exitCode: 1,
      hasLiveOutput: true,
    });
    expect(list[1]).toMatchObject({
      commandText: "git status",
      cwd: "/repo/wt-b",
      exitCode: 0,
      hasLiveOutput: true,
    });

    const hitFirst = history.commandAtRow(1);
    expect(hitFirst?.id).toBe(list[0].id);
    const outFirst = history.readCommandOutput(list[0].id);
    expect(outFirst.ok).toBe(true);
    if (outFirst.ok) {
      expect(outFirst.text).toContain("FAIL src/app.test.ts");
      expect(outFirst.text).not.toContain("nothing to commit");
    }
  } finally { term.dispose(); }
});

it("extracts bounded head+tail command output in O(maxChars) while omitting middle rows", async () => {
  const { history, term, write } = await openHistory();
  try {
    term.options.scrollback = 5000;
    const middle = Array.from({ length: 1200 }, (_, i) => `middle noise line ${i}`).join("\r\n");
    await write(
      `${osc133("A")}shell> build\r\n${osc133("C;cmd=build")}` +
      `HEADER_BUILD_START\r\n${middle}\r\nTAIL_FATAL_ERROR: exit 2\r\n${osc133("D;2")}`,
    );
    const failed = history.latestFailedCommand();
    expect(failed).toBeDefined();
    const bounded = history.readCommandOutput(failed!.id, { maxChars: 2000 });
    expect(bounded.ok).toBe(true);
    if (bounded.ok) {
      expect(bounded.omittedLines).toBeGreaterThan(900);
      expect(bounded.text).toContain("HEADER_BUILD_START");
      expect(bounded.text).toContain("TAIL_FATAL_ERROR: exit 2");
      expect(bounded.text).toContain("lines omitted");
      expect(bounded.text).not.toContain("middle noise line 600");
    }
  } finally { term.dispose(); }
});

it("preserves output fitting a small budget and counts the omission marker against the limit", async () => {
  const { history, term, write } = await openHistory();
  try {
    const head = "first output";
    const output = head + "\nlast";
    await write(osc133("A") + "build\r\n" + osc133("C") + head + "\r\nlast" + osc133("D;0"));
    const id = history.latestCommand()!.id;
    expect(history.readCommandOutput(id, { maxChars: output.length })).toMatchObject({ ok: true, text: output });
    const short = history.readCommandOutput(id, { maxChars: output.length - 1 });
    if (!short.ok) throw Error(short.reason);
    expect(short.omittedLines).toBeGreaterThan(0);
    expect(short.text.length).toBeLessThan(output.length);
    expect(history.copyLastOutput()).toBe(output);
  } finally { term.dispose(); }
});

it("attributes selections to output segments without relabeling a command or the next prompt", async () => {
  const { history, term, write } = await openHistory();
  try {
    await write(osc133("A") + "build\r\n" + osc7("localhost/A") + osc133("C") +
      "first" + osc7("localhost/B") + "second" + osc133("D;0") + osc133("A") + "next> ");
    expect(history.latestCommand()?.cwd).toBe("/A");
    term.select(5, 1, 6);
    expect(history.commandForSelection()?.cwd).toBe("/B");
    term.select(4, 1, 2);
    expect(history.commandForSelection()?.cwd).toBeUndefined();
    term.select(11, 1, 4);
    expect(history.commandForSelection()).toBeUndefined();
    term.select(5, 1, 7);
    expect(history.commandForSelection()).toBeUndefined();
    expect(history.latestCommand()?.cwd).toBe("/A");
  } finally { term.dispose(); }
});

it("bounds repeated wrapped history lookups and remaps frozen rows after reflow and trim", async () => {
  const { history, term, write } = await openHistory();
  try {
    term.options.scrollback = 2000;
    const output = "a".repeat(term.cols * 30 - 1) + "界尾";
    await write((osc133("A") + "build\r\n" + osc133("C") + output + osc133("D;0") + "\r\n").repeat(12));
    const first = history.listCommands()[0];
    term.select(0, 1, 10);
    const reads = vi.spyOn(term.buffer.normal, "getLine");
    expect(history.listCommands().every(c => c.hasLiveOutput)).toBe(true);
    expect(history.commandForSelection()?.id).toBe(first.id);
    expect(reads.mock.calls.length).toBeLessThan(150);
    reads.mockRestore();
    term.resize(51, 18);
    expect(history.readCommandOutput(first.id)).toMatchObject({ ok: true, text: output });
    await write("trim\r\n".repeat(2050));
    expect(history.readCommandOutput(first.id)).toMatchObject({ ok: false, reason: "evicted" });
  } finally { term.dispose(); }
});

it("tracks cursor-anchored directory segments for multi-segment, in-flight, and alternate-screen cd reports", async () => {
  const { history, term, write } = await openHistory();
  try {
    // 1. Multi-segment completed command: ls && cd B && test
    await write(
      `${osc133("A")}shell> ls && cd B && test\r\n` +
      `${osc7("localhost/project/A")}${osc133("C")}a.ts\r\n` +
      `${osc7("localhost/project/B")}b.ts\r\n${osc133("D;0")}`,
    );
    expect(history.cwdAt(1, 0, 4)).toBe("/project/A");
    expect(history.cwdAt(2, 0, 4)).toBe("/project/B");

    // 2. Hooked segment preserved when a later unhooked `cd -q` reports at command end
    await write(
      `${osc133("A")}shell> ls && cd B && test && cd -q C\r\n` +
      `${osc7("localhost/project/A")}${osc133("C")}first.ts\r\n` +
      `${osc7("localhost/project/B")}second.ts\r\n` +
      `${osc7("localhost/project/C")}${osc133("D;0")}`,
    );
    expect(history.cwdAt(4, 0, 8)).toBe("/project/A");
    expect(history.cwdAt(5, 0, 9)).toBeUndefined();

    // 3. In-flight normal cd (liveCwdAt) and alternate-screen OSC 7 report
    await write(
      `${osc133("A")}shell> live-cli\r\n` +
      `${osc7("localhost/project/A")}${osc133("C")}before.ts\r\n` +
      `${osc7("localhost/project/B")}after.ts\r\n`,
    );
    expect(history.liveCwdAt(7, 0, 9)).toBe("/project/A");
    expect(history.liveCwdAt(8, 0, 8)).toBe("/project/B");

    // Enter alternate screen and emit OSC 7 -> updates alternate liveCwdAt without wiping normal segments
    await write(`\x1b[?1049h${osc7("localhost/project/alt")}alt.ts\r\n`);
    expect(term.buffer.active.type).toBe("alternate");
    expect(history.liveCwdAt(0, 0)).toBe("/project/alt");
    await write("\x1b[?1049l");
    expect(term.buffer.active.type).toBe("normal");
    expect(history.liveCwdAt(7, 0, 9)).toBe("/project/A");
    expect(history.liveCwdAt(8, 0, 8)).toBe("/project/B");
  } finally { term.dispose(); }
});

it("only reuses the active terminal for openRequest commands when confirmed at an idle shell prompt", async () => {
  configureTerminalTestEnvironment(true);
  vi.stubGlobal("OffscreenCanvas", undefined);
  vi.spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? 320 : Number.parseFloat(this.style.width) || 640;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? 16 : Number.parseFloat(this.style.height) || 240;
  });
  const terminalOpen = vi.spyOn(WorkspaceTerminal.prototype, "open");
  const streams = new Map<string, (event: TerminalStreamEvent) => void>();
  let seq = 0;
  const spawn = vi.fn<TerminalPlatform["spawn"]>((input, onEvent) => {
    seq += 1;
    const sessionId = `prompt-guard-${seq}`;
    streams.set(sessionId, onEvent);
    return Promise.resolve({
      sessionId,
      shellName: "zsh",
      initialCwd: input.cwd ?? "/project",
      pid: 2000 + seq,
      sessionKind: "local",
    });
  });
  const writeToPty = vi.fn<TerminalPlatform["write"]>().mockResolvedValue(undefined);
  const api: TerminalPlatform = {
    listProfiles: vi.fn<TerminalPlatform["listProfiles"]>().mockResolvedValue([]),
    spawn,
    write: writeToPty,
    resize: vi.fn<TerminalPlatform["resize"]>().mockResolvedValue(undefined),
    kill: vi.fn<TerminalPlatform["kill"]>().mockResolvedValue(undefined),
    ack: vi.fn<TerminalPlatform["ack"]>().mockResolvedValue(undefined),
    openUrl: vi.fn<TerminalPlatform["openUrl"]>().mockResolvedValue(undefined),
    getCwd: vi.fn<TerminalPlatform["getCwd"]>().mockResolvedValue("/project"),
  };

  const renderProps = (openRequest?: TerminalWorkspaceProps["openRequest"]) =>
    createElement(TerminalWorkspaceHarness, { api, visible: true, openRequest });

  const { rerender, unmount } = render(renderProps());
  onTestFinished(() => unmount());
  await waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));

  const writeTo = async (sessionId: string, termIndex: number, text: string) => {
    const term = terminalOpen.mock.contexts[termIndex] as WorkspaceTerminal;
    await act(async () => {
      streams.get(sessionId)?.({ kind: "data", bytes: Array.from(new TextEncoder().encode(text)) });
      await new Promise<void>((done) => term.write("", done));
    });
  };
  const decodeWrite = (data: string | Uint8Array) => typeof data === "string" ? data : new TextDecoder().decode(data);

  const showCommandReview = async (request: TerminalWorkspaceProps["openRequest"], sessionCount: number) => {
    // Let the new session start before advancing the review timer.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(() => {
        rerender(renderProps(request));
        return Promise.resolve();
      });
      expect(spawn).toHaveBeenCalledTimes(sessionCount);
      await act(async () => {
        await vi.runOnlyPendingTimersAsync();
      });
      return ui.getByRole("button", { name: "Insert command" });
    } finally {
      vi.useRealTimers();
    }
  };

  // Case 1: An unconfirmed prompt opens a new tab and requires review.
  const firstReview = await showCommandReview({ id: 1, cwd: "/project", command: "echo no-osc133" }, 2);
  expect(ui.getAllByRole("tab")).toHaveLength(2);
  expect(writeToPty.mock.calls.some(([, data]) => decodeWrite(data) === "echo no-osc133")).toBe(false);
  fireEvent.click(firstReview);
  expect(writeToPty.mock.calls.some(([sid, data]) =>
    sid === "prompt-guard-2" && decodeWrite(data) === "echo no-osc133")).toBe(true);

  // Case 2: A fresh idle prompt lets the workspace reuse tab 2.
  await writeTo("prompt-guard-2", 1, `${osc133("C")}${osc133("D;0")}${osc133("A")}project> `);
  writeToPty.mockClear();
  rerender(renderProps({ id: 2, cwd: "/project", command: "echo idle-reuse" }));
  await waitFor(() => {
    expect(writeToPty.mock.calls.some(([sid, data]) => sid === "prompt-guard-2" && decodeWrite(data).includes("echo idle-reuse"))).toBe(true);
  });
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(ui.getAllByRole("tab")).toHaveLength(2);

  // Case 3: Active 133;C foreground CLI (even with ?2004h bracketed paste enabled) -> opens a new tab
  await writeTo("prompt-guard-2", 1, `${osc133("C")}\x1b[?2004hRunning foreground CLI...\r\n`);
  writeToPty.mockClear();
  rerender(renderProps({ id: 3, cwd: "/project", command: "echo running-cli" }));
  await waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
  expect(ui.getAllByRole("tab")).toHaveLength(3);
  expect(writeToPty.mock.calls.some(([sid]) => sid === "prompt-guard-2")).toBe(false);

  // Case 4: Alternate-screen TUI (\x1b[?1049h) -> opens a new tab even if it previously emitted 133;A
  await writeTo("prompt-guard-3", 2, `${osc133("A")}\x1b[?1049h`);
  writeToPty.mockClear();
  rerender(renderProps({ id: 4, cwd: "/project", command: "echo alt-screen\necho more" }));
  await waitFor(() => expect(spawn).toHaveBeenCalledTimes(4));
  expect(ui.getAllByRole("tab")).toHaveLength(4);
  expect(writeToPty.mock.calls.some(([sid]) => sid === "prompt-guard-3")).toBe(false);

  // An idle prompt with a partially composed line is not a blank destination.
  await writeTo("prompt-guard-4", 3, `${osc133("A")}project> `);
  const input = (terminalOpen.mock.contexts[3] as WorkspaceTerminal).textarea!;
  act(() => commitText(input, "draft"));
  // Only enable bracketed paste after the edit, so even a slow initial render
  // cannot deliver the multi-line snippet before the test has typed.
  await writeTo("prompt-guard-4", 3, "\x1b[?2004h");
  expect(await ui.findByText(/Paste cancelled because/)).toBeVisible();
  expect(writeToPty.mock.calls.some(([, data]) => decodeWrite(data).includes("echo alt-screen"))).toBe(false);
  const confirm = await showCommandReview({ id: 5, cwd: "/project", command: "echo safe" }, 5);
  expect(writeToPty.mock.calls.some(([, data]) => decodeWrite(data) === "echo safe")).toBe(false);
  fireEvent.click(confirm);
  expect(writeToPty.mock.calls.some(([sid, data]) =>
    sid === "prompt-guard-5" && decodeWrite(data) === "echo safe")).toBe(true);
});

it("copies long, wrapped and unterminated output without including commands or the following prompt", async () => {
  const { history, term, write } = await openHistory();
  try {
    term.resize(30, 12);
    const line = "01234567890123456789012345678里-after-wrap";
    const output = Array.from({ length: 301 }, (_, index) => `${index} ${line}`);
    await write(`${osc133("A")}shell> run\r\n${osc133("C")}${output.join("\r\n")}${osc133("D;0")}${osc133("A")}shell> `);
    expect(history.copyLastOutput()).toBe(output.join("\n"));
    // Write the next command on a different row so xterm can reflow the old cursor row.
    await write("\r\n");
    term.resize(18, 12);
    expect(history.copyLastOutput()).toBe(output.join("\n"));
    term.resize(64, 12);
    expect(history.copyLastOutput()).toBe(output.join("\n"));

    // Preserve spaces that fall at a soft-wrap boundary.
    term.resize(10, 12);
    await write(`${osc133("A")}shell> echo\r\n${osc133("C")}hello     world\r\n${osc133("D;0")}${osc133("A")}shell> `);
    expect(history.copyLastOutput()).toBe("hello     world\n");

    await write(`${osc133("C")}${osc133("D;0")}${osc133("A")}shell> `);
    expect(history.canCopy()).toBe(false);
    expect(history.copyLastOutput()).toBeUndefined();
  } finally { term.dispose(); }
});

it("does not copy prompt fragments after a resize of an unreflowed cursor line", async () => {
  const { history, term, write } = await openHistory();
  try {
    term.resize(30, 12);
    const output = "a".repeat(33);
    await write(`${osc133("A")}> go\r\n${osc133("C")}${output}${osc133("D;0")}${osc133("A")}> `);
    expect(history.copyLastOutput()).toBe(output);
    term.resize(18, 12);
    expect(history.copyLastOutput()).toBeUndefined();
    expect(history.canNavigate(-1)).toBe(true);
  } finally { term.dispose(); }
});

it("does not associate unmarked text with command history after a full terminal reset", async () => {
  const { history, term, write } = await openHistory();
  try {
    await write(`${osc133("A")}> run\r\n${osc7("localhost/project/old")}${osc133("C")}src/old\r\n${osc133("D;0")}`);
    expect(history.cwdAt(1, 0, 7)).toBe("/project/old");
    await write("\x1bcnew text\r\nsrc/new\r\n");
    expect(history.cwdAt(1, 0, 7)).toBeUndefined();
    expect(history.copyLastOutput()).toBeUndefined();
    expect(history.canNavigate(-1)).toBe(false);
  } finally { term.dispose(); }
});

it("navigates primary command marks and tracks the exit of an alternate-screen program", async () => {
  const { history, onExit, term, write } = await openHistory();
  try {
    await write(`${osc133("A;aid=1")}> first\r\n${osc133("A;k=s;aid=1")}> continuation\r\n${osc133("C;aid=1")}first\r\n${osc133("D;0;aid=1")}`);
    await write(`${osc133("A")}> second\r\n${osc133("C")}second\r\n${osc133("D;0")}`);
    const scroll = vi.spyOn(term, "scrollToLine");
    history.navigate(-1);
    history.navigate(-1);
    expect(scroll.mock.calls).toEqual([[3], [0]]);
    expect(history.canNavigate(-1)).toBe(false);
    history.navigate(1);
    expect(scroll).toHaveBeenLastCalledWith(3);
    expect(history.canNavigate(1)).toBe(false);
    await write(`${osc133("A;aid=3")}> tui\r\n${osc133("C;aid=3")}\x1b[?1049h${osc133("A")}${osc133("C")}alt${osc133("D;5")}\x1b[?1049l${osc133("D;9;aid=3")}`);
    expect(history.canCopy()).toBe(false);
    expect(history.copyLastOutput()).toBeUndefined();
    expect(onExit.mock.calls).toEqual([[0], [0], [9]]);

    term.options.scrollback = 2;
    await write("trim\r\n".repeat(60));
    expect(history.canNavigate(-1)).toBe(false);
    expect(history.canCopy()).toBe(false);
  } finally { term.dispose(); }
});

it("encodes modified Return distinctly while xterm continues to send Return and Ctrl+C normally", async () => {
  const { term, data, textarea } = await openTerminal(true);
  try {
    key(textarea, "keydown", "Enter", 13);
    key(textarea, "keyup", "Enter", 13);
    key(textarea, "keydown", "Enter", 13, { shiftKey: true });
    key(textarea, "keyup", "Enter", 13, { shiftKey: true });
    key(textarea, "keydown", "Enter", 13, { metaKey: true, shiftKey: true });
    key(textarea, "keyup", "Enter", 13, { metaKey: true, shiftKey: true });
    key(textarea, "keydown", "Enter", 13, { altKey: true });
    key(textarea, "keyup", "Enter", 13, { altKey: true });
    key(textarea, "keydown", "c", 67, { ctrlKey: true });
    expect(data).toEqual(["\r", "\x1b\r", "\x1b\r", "\x1b\r", "\x03"]);
    await new Promise<void>((resolve) => term.write("\x1b[?2004h", resolve));
    term.paste("系统\nnext");
    expect(data.at(-1)).toBe("\x1b[200~系统\rnext\x1b[201~");
  } finally {
    term.dispose();
  }
});

describe("Terminal IME input", () => {
  it("sends a just-committed Chinese candidate before modified Return", async () => {
    const { term, data, textarea } = await openTerminal(true);
    try {
      textarea.dispatchEvent(new CompositionEvent("compositionstart"));
      textarea.value = "xitong";
      textarea.dispatchEvent(new CompositionEvent("compositionupdate", { data: "xitong" }));
      // The user is choosing a candidate while the composition range is already present.
      await new Promise((resolve) => setTimeout(resolve, 0));
      textarea.value = "系统";
      textarea.dispatchEvent(new CompositionEvent("compositionend", { data: "系统" }));
      key(textarea, "keydown", "Enter", 13, { metaKey: true, shiftKey: true });
      key(textarea, "keyup", "Enter", 13, { metaKey: true, shiftKey: true });

      await vi.waitFor(() => expect(data).toEqual(["系统", "\x1b\r"]));
    } finally {
      term.dispose();
    }
  });

  it("accepts the first shifted punctuation when WebKit commits it before the character keydown", async () => {
    const { term, data, textarea } = await openTerminal(true);
    try {
      key(textarea, "keydown", "Shift", 16);
      commitText(textarea, "？");
      key(textarea, "keydown", "？", 229);
      key(textarea, "keyup", "？", 191);
      await vi.waitFor(() => expect(data).toEqual(["？"]));
    } finally {
      term.dispose();
    }
  });

  it("keeps ordinary key input deduplicated when a modifier is pressed before input", async () => {
    const { term, data, textarea } = await openTerminal(true);
    try {
      key(textarea, "keydown", "a", 65);
      key(textarea, "keydown", "Shift", 16);
      commitText(textarea, "a");
      expect(data).toEqual(["a"]);
    } finally {
      term.dispose();
    }
  });

  it("commits the selected Chinese candidate before the next symbol", async () => {
    const { term, data, textarea } = await openTerminal();
    try {
      textarea.dispatchEvent(new CompositionEvent("compositionstart"));
      textarea.value = "xitong";
      textarea.dispatchEvent(new CompositionEvent("compositionupdate", { data: "xitong" }));
      textarea.value = "系统";
      textarea.dispatchEvent(new CompositionEvent("compositionend", { data: "系统" }));
      await vi.waitFor(() => expect(data).toEqual(["系统"]));
      key(textarea, "keydown", "Shift", 16);
      commitText(textarea, "！");
      expect(data).toEqual(["系统", "！"]);
    } finally {
      term.dispose();
    }
  });

  it("keeps marked pinyin out of the PTY even if candidate keys look like ordinary keys", async () => {
    const { term, data, textarea } = await openTerminal(true);
    try {
      composition(textarea, "compositionstart");
      composition(textarea, "compositionupdate", "ren wu");
      textarea.value = "ren wu";
      didInput(textarea, "insertCompositionText", "ren wu", true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      key(textarea, "keydown", "Meta", 91, { metaKey: true });
      key(textarea, "keyup", "Meta", 91);
      key(textarea, "keydown", " ", 32);
      key(textarea, "keypress", " ", 32, { charCode: 32 });
      expect(data).toEqual([]);

      textarea.value = "";
      didInput(textarea, "deleteCompositionText", null, true);
      textarea.value = "任务";
      didInput(textarea, "insertFromComposition", "任务", true);
      composition(textarea, "compositionend", "任务");
      key(textarea, "keydown", "Enter", 13);
      expect(data).toEqual(["任务", "\r"]);
    } finally {
      term.dispose();
    }
  });

  it("commits event data before Return even if the helper textarea still contains pinyin", async () => {
    const { term, data, textarea } = await openTerminal(true);
    try {
      composition(textarea, "compositionstart");
      composition(textarea, "compositionupdate", "ren wu");
      textarea.value = "ren wu";
      composition(textarea, "compositionend", "任务");
      key(textarea, "keydown", "Enter", 13);
      expect(data).toEqual(["任务", "\r"]);
    } finally {
      term.dispose();
    }
  });

  it("ignores a late WebKit replacement and accepts the next identical insertion", async () => {
    const { term, data, textarea } = await openTerminal(true);
    try {
      textarea.value = "previous ";
      composition(textarea, "compositionstart");
      composition(textarea, "compositionupdate", "ren wu");
      textarea.value += "ren wu";
      composition(textarea, "compositionend", "任务");
      key(textarea, "keydown", "Meta", 91, { metaKey: true });
      textarea.value = "previous 任务";
      didInput(textarea, "insertText", "任务");
      key(textarea, "keyup", "Meta", 91);
      expect(data).toEqual(["任务"]);

      commitText(textarea, "任务");
      expect(data).toEqual(["任务", "任务"]);
    } finally {
      term.dispose();
    }
  });

  it("drops cancelled composition and keeps consecutive identical commits", async () => {
    const { term, data, textarea } = await openTerminal(true);
    try {
      composition(textarea, "compositionstart");
      composition(textarea, "compositionupdate", "ren wu");
      textarea.value = "ren wu";
      composition(textarea, "compositionend");
      expect(data).toEqual([]);

      for (let index = 0; index < 2; index += 1) {
        composition(textarea, "compositionstart");
        composition(textarea, "compositionupdate", "ren wu");
        composition(textarea, "compositionend", "任务");
      }
      expect(data).toEqual(["任务", "任务"]);
    } finally {
      term.dispose();
    }
  });

  it("clears helper textarea after WebKit composition settles without dropping consecutive commits", async () => {
    const { term, data, textarea } = await openTerminal(true);
    try {
      composition(textarea, "compositionstart");
      composition(textarea, "compositionupdate", "zhong wen");
      textarea.value = "zhong wen";
      composition(textarea, "compositionend", "中文");
      textarea.value = "中文";
      await vi.waitFor(() => expect(textarea.value).toBe(""));

      composition(textarea, "compositionstart");
      composition(textarea, "compositionupdate", "shu ru");
      textarea.value = "shu ru";
      composition(textarea, "compositionend", "输入");
      expect(data).toEqual(["中文", "输入"]);
    } finally {
      term.dispose();
    }
  });

  it("updates WebKit marked text without measuring it or resizing the helper per keystroke", async () => {
    const { term, textarea, data } = await openTerminal(true);
    try {
      const compositionView = term.element!.querySelector<HTMLElement>(".composition-view")!;
      const measureSpy = vi.spyOn(compositionView, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 48, 16));
      composition(textarea, "compositionstart");
      composition(textarea, "compositionupdate", "ren wu");
      const width = textarea.style.width;
      expect(measureSpy).not.toHaveBeenCalled();
      expect(compositionView).toHaveTextContent("ren wu");

      // Unrelated terminal render frames while composing must not re-measure layout.
      term.refresh(0, term.rows - 1);
      term.refresh(0, term.rows - 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(measureSpy).not.toHaveBeenCalled();

      composition(textarea, "compositionupdate", "ren wu yi");
      expect(compositionView).toHaveTextContent("ren wu yi");
      expect(textarea.style.width).toBe(width);
      expect(measureSpy).not.toHaveBeenCalled();
      composition(textarea, "compositionend", "任务一");
      expect(data).toEqual(["任务一"]);
    } finally {
      term.dispose();
    }
  });

  it("sends each WebKit direct IME insertion once when 229 keydowns overlap", async () => {
    const { term, data, textarea } = await openTerminal(true);
    try {
      commitText(textarea, "j");
      key(textarea, "keydown", "j", 229);
      commitText(textarea, "k");
      key(textarea, "keydown", "k", 229);
      key(textarea, "keyup", "j", 74);
      key(textarea, "keyup", "k", 75);
      key(textarea, "keydown", "Backspace", 229);
      textarea.value = "j";
      didInput(textarea, "deleteContentBackward", null);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(data).toEqual(["j", "k", "\x7f"]);
    } finally {
      term.dispose();
    }
  });
});

it.runIf(process.env.NODAL_TERMINAL_BENCH)("measures history reads over 128 commands with 96 wrapped rows each", async () => {
  const { term, history, write } = await openHistory();
  try {
    term.options.scrollback = 16_000;
    const output = "x".repeat(term.cols * 96 - 1);
    await write((osc133("A") + "$ build\r\n" + osc7("localhost/project") + osc133("C;cmd=build")
      + output + osc133("D;0") + "\r\n").repeat(128));
    const commands = history.listCommands();
    expect(commands.filter(c => c.hasLiveOutput)).toHaveLength(128);
    term.select(0, 1, 10);
    expect(history.commandForSelection()?.id).toBe(commands[0].id);
    const cases: [string, () => number][] = [
      ["listCommands", () => history.listCommands().length],
      ["commandForSelection (oldest)", () => history.commandForSelection()!.seq],
      ["readCommandOutput (1000 chars)", () => {
        const result = history.readCommandOutput(commands[0].id, { maxChars: 1000 });
        if (!result.ok) throw Error(result.reason);
        return result.text.length;
      }],
    ];
    for (const [name, run] of cases) {
      let sink = run();
      const samples = Array.from({ length: 9 }, () => {
        let n = 0;
        const start = performance.now();
        do { sink += run(); n++; } while (performance.now() - start < 30);
        return (performance.now() - start) / n;
      });
      process.stdout.write(JSON.stringify({ name, samples, medianMs: [...samples].sort((a, b) => a - b)[4] }) + "\n");
      expect(sink).toBeGreaterThan(0);
    }
  } finally { term.dispose(); }
}, 60_000);

it.runIf(process.env.NODAL_TERMINAL_BENCH)("measures paste transforms and bounded history", async () => {
  const { collapsePasteToSingleLine, stripTrailingNewlines } = await import("./terminal-clipboard");
  const { term, history, write } = await openHistory();
  try {
    term.options.scrollback = 25000;
    await write(osc133("A") + "build\r\n" + osc133("C") + "HEADER\r\n" + "x".repeat(1_600_000)
      + "\r\nTAIL\r\n" + osc133("D;1"));
    const id = history.latestFailedCommand()!.id;
    const cases: [string, () => string][] = [
      ["single-line, 16k spaces", () => collapsePasteToSingleLine("a" + " ".repeat(16384) + "b\nc")],
      ["trim, 16k newlines", () => stripTrailingNewlines("a" + "\n".repeat(16384) + "b\n")],
      ["single-line, typical", () => collapsePasteToSingleLine("echo one\n  echo two\n".repeat(20))],
      ["8k excerpt, 20k wrapped rows", () => {
        const output = history.readCommandOutput(id, { maxChars: 8000 });
        if (!output.ok) throw Error(output.reason);
        return output.text;
      }],
    ];
    for (const [name, run] of cases) {
      let sink = 0;
      const result = run();
      const samples = Array.from({ length: 7 }, () => {
        let n = 0;
        const start = performance.now();
        do { sink += run().length; n++; } while (performance.now() - start < 10);
        return (performance.now() - start) / n;
      }).sort((a, b) => a - b);
      process.stdout.write(JSON.stringify({ name, medianMs: samples[3], length: result.length }) + "\n");
      expect(sink).toBeGreaterThan(0);
    }
  } finally { term.dispose(); }
}, 60_000);

it("omits a huge soft-wrapped logical line without leaking its tail or affecting full copy", async () => {
  const { term, history, write } = await openHistory();
  try {
    term.options.scrollback = 4000;
    const line = "PASSWORD=" + "z".repeat(100000);
    await write(osc133("A") + "test\r\n" + osc133("C") + "first\r\n" + line + "\r\nlast\r\n" + osc133("D;1"));
    const id = history.latestFailedCommand()!.id;
    const readLine = vi.spyOn(term.buffer.normal, "getLine");
    const output = history.readCommandOutput(id, { maxChars: 1000 });
    expect(readLine.mock.calls.length).toBeLessThan(100);
    if (!output.ok) throw Error(output.reason);
    expect(output.text).toMatch(/^first\n… .*lines omitted.*\nlast/);
    expect(output.text.length).toBeLessThanOrEqual(1000);
    expect(output.text).not.toContain("zzz");
    expect(history.copyLastOutput()).toContain(line);
  } finally { term.dispose(); }
});

it("reviews an embedded end-of-paste marker even when bracketed paste is enabled", async () => {
  const { term, write, writeToPty } = await openLiveTerminal("alternate", { sessionKind: "ssh" });
  await write("\x1b[?2004h");
  fireEvent.paste(term.textarea!, { clipboardData: { getData: () => "safe\x1b[201~\rnext", items: [], files: [] } });
  expect(await ui.findByText(/Hidden control characters/)).toBeVisible();
  expect(writeToPty).not.toHaveBeenCalled();
});

it.runIf(process.env.NODAL_TERMINAL_BENCH)("measures a live workspace parsing 500 short commands", async () => {
  const { term, write } = await openLiveTerminal();
  const batch = (osc133("A") + "$ echo ok\r\n" + osc133("C;cmd=echo%20ok") + "ok\r\n" + osc133("D;0")).repeat(500);
  await write(osc133("D;0") + batch);
  const samples: number[] = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    await write(batch);
    samples.push(performance.now() - start);
  }
  expect(term.buffer.active.getLine(term.buffer.active.baseY + term.buffer.active.cursorY - 1)?.translateToString(true)).toBe("ok");
  process.stdout.write(JSON.stringify({ name: "500 commands", medianMs: samples.sort((a, b) => a - b)[3] }) + "\n");
}, 60_000);

it("refreshes history when details reopens and never shows another tab's commands", async () => {
  const { details, write, spawn } = await openLiveTerminal();
  await write(osc133("D;0") + osc133("A") + "$ inspect\r\n" + osc133("C;cmd=inspect") + "hello\r\n" + osc133("D;0"));
  expect(ui.queryByText("inspect", { selector: ".terminal-command-history-label" })).toBeNull();
  details(true);
  expect(await ui.findByText("inspect", { selector: ".terminal-command-history-label" })).toBeVisible();
  fireEvent.click(ui.getByRole("button", { name: "New Terminal" }));
  await waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  expect(ui.queryByText("inspect", { selector: ".terminal-command-history-label" })).toBeNull();
  fireEvent.click(ui.getAllByRole("tab")[0]);
  expect(await ui.findByText("inspect", { selector: ".terminal-command-history-label" })).toBeVisible();
  details(false);
  expect(ui.queryByText("inspect", { selector: ".terminal-command-history-label" })).toBeNull();
});
