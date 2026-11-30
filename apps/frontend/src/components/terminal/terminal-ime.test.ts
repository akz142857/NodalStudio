import { afterEach, describe, expect, it, vi } from "vitest";
import { listenForTerminalInput } from "./terminal-input";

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

async function openTerminal(apple = false) {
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
  }) as unknown as CanvasRenderingContext2D);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }));
  // Exercise the ESM bundle Vite embeds in the desktop app.
  // @ts-expect-error xterm publishes its types at the package root only.
  const { Terminal } = await import("@xterm/xterm/lib/xterm.mjs") as typeof import("@xterm/xterm");
  const host = document.createElement("div");
  document.body.append(host);
  const term = new Terminal();
  term.open(host);
  const data: string[] = [];
  listenForTerminalInput(term, apple, (text) => data.push(text));
  return { term, data, textarea: term.textarea! };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
