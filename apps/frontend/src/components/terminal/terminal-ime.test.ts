import { afterEach, describe, expect, it, vi } from "vitest";

function key(target: HTMLTextAreaElement, type: "keydown" | "keyup", key: string, keyCode: number) {
  const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true, composed: true });
  Object.defineProperty(event, "keyCode", { value: keyCode });
  target.dispatchEvent(event);
}

function commitText(target: HTMLTextAreaElement, data: string) {
  target.value += data;
  target.dispatchEvent(new InputEvent("input", {
    inputType: "insertText", data, bubbles: true, cancelable: true, composed: true,
  }));
}

async function openTerminal() {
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
  term.onData((text) => data.push(text));
  return { term, data, textarea: term.textarea! };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Terminal IME input", () => {
  it("accepts the first shifted punctuation when WebKit commits it before the character keydown", async () => {
    const { term, data, textarea } = await openTerminal();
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
    const { term, data, textarea } = await openTerminal();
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
});
