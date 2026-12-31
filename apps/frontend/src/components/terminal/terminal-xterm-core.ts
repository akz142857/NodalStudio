import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type ITerminalAddon, type ITerminalOptions, type ITheme } from "@xterm/xterm";
import type { TerminalSettings } from "../../platform/settings-types";
import { usesAppleKeyboard } from "../command-shortcuts";
import { readTerminalFontFamily, readTerminalTheme } from "./terminal-theme";

export function openExternalTerminalLink(event: MouseEvent, uri: string) {
  const apple = usesAppleKeyboard();
  const modifierHeld = apple ? event.metaKey : event.ctrlKey;
  if (!modifierHeld) return;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      window.open(uri, "_blank", "noopener,noreferrer");
    }
  } catch {
    // ignore malformed URLs
  }
}

export function clampTerminalFontSize(baseFontSize: number, delta: number) {
  return Math.min(28, Math.max(10, baseFontSize + delta));
}

export function recentTerminalOutput(term: Terminal) {
  const buffer = term.buffer.active;
  // xterm fills the unused part of a tall viewport with blank rows. Do not
  // let those rows consume the entire 120-line disconnect snapshot.
  let end = Math.min(buffer.length, buffer.baseY + term.rows);
  while (end > buffer.baseY && !buffer.getLine(end - 1)?.translateToString(true)) end--;
  const start = Math.max(0, end - 120);
  const parts: string[] = [];
  for (let row = start; row < end; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    if (row > start && !line.isWrapped) parts.push("\n");
    parts.push(line.translateToString(!buffer.getLine(row + 1)?.isWrapped));
  }
  return parts.join("").replace(/\n+$/u, "");
}

export function buildTerminalOptions(
  settings: TerminalSettings,
  fontSizeDelta = 0,
  onOpenLink: (event: MouseEvent, uri: string) => void = openExternalTerminalLink,
): ITerminalOptions {
  return {
    allowProposedApi: true,
    cursorStyle: settings.cursorStyle,
    cursorWidth: settings.cursorWidth ?? 1,
    cursorBlink: settings.cursorBlink,
    cursorInactiveStyle: settings.cursorInactiveStyle ?? "outline",
    fontFamily: readTerminalFontFamily(settings.fontFamily),
    fontSize: clampTerminalFontSize(settings.fontSize, fontSizeDelta),
    lineHeight: 1.25,
    scrollback: settings.scrollback,
    macOptionIsMeta: Boolean(settings.optionAsMeta),
    macOptionClickForcesSelection: true,
    rightClickSelectsWord: false,
    // Apply to ANSI and true-color foregrounds against each cell's background.
    minimumContrastRatio: 4.5,
    theme: readTerminalTheme(settings.palette, {
      cursorColor: settings.cursorColor,
      cursorTextColor: settings.cursorTextColor,
    }),
    linkHandler: {
      activate: onOpenLink,
    },
  };
}

export function terminalCompositionAnchor(): ITerminalAddon {
  let detach: (() => void) | undefined;
  return {
    activate(term) {
      const { element, textarea } = term;
      const navigator = element?.ownerDocument.defaultView?.navigator;
      if (!element || !textarea || !navigator?.platform.startsWith("Mac")
        || !/AppleWebKit\//.test(navigator.userAgent) || /\b(?:Chrome|Chromium)\//.test(navigator.userAgent)) return;
      const preedit = element.querySelector<HTMLElement>(".composition-view");
      if (!preedit) return;

      let resizePending = false;
      const pin = () => {
        if (!preedit.style.left || !preedit.style.top) return;
        element.style.setProperty("--terminal-ime-left", preedit.style.left);
        element.style.setProperty("--terminal-ime-top", preedit.style.top);
        element.setAttribute("data-terminal-ime-anchor", "");
      };
      const clear = () => {
        resizePending = false;
        element.removeAttribute("data-terminal-ime-anchor");
        element.style.removeProperty("--terminal-ime-left");
        element.style.removeProperty("--terminal-ime-top");
      };
      // xterm positions both elements before this compositionstart listener.
      // Pin that position so output arriving between keys cannot move the preedit
      // away from the system candidate window.
      textarea.addEventListener("compositionstart", pin);
      textarea.addEventListener("compositionend", clear);
      textarea.addEventListener("blur", clear);
      const resize = term.onResize(() => {
        resizePending = element.hasAttribute("data-terminal-ime-anchor");
      });
      const render = term.onRender(() => {
        if (!resizePending) return;
        resizePending = false;
        pin();
      });
      detach = () => {
        clear();
        textarea.removeEventListener("compositionstart", pin);
        textarea.removeEventListener("compositionend", clear);
        textarea.removeEventListener("blur", clear);
        resize.dispose();
        render.dispose();
      };
    },
    dispose() { detach?.(); },
  };
}

export function createTerminalInstance(
  container: HTMLElement,
  settings: TerminalSettings,
  fontSizeDelta = 0,
  onOpenLink: (event: MouseEvent, uri: string) => void = openExternalTerminalLink,
  detectWebLinks = true,
) {
  const term = new Terminal(buildTerminalOptions(settings, fontSizeDelta, onOpenLink));
  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();
  const unicodeAddon = new Unicode11Addon();

  term.loadAddon(fitAddon);
  term.loadAddon(searchAddon);
  term.loadAddon(unicodeAddon);
  if (detectWebLinks) term.loadAddon(new WebLinksAddon(onOpenLink));
  term.unicode.activeVersion = "11";

  try {
    term.open(container);
    term.loadAddon(terminalCompositionAnchor());
    applyCompositionTheme(term, term.options.theme);
    try {
      fitAddon.fit();
    } catch {
      // Container may have zero size before becoming visible
    }
  } catch {
    // jsdom or headless environment without full canvas APIs
  }

  return { term, fitAddon, searchAddon };
}

export function applyTerminalTheme(term: Terminal, settings: TerminalSettings) {
  const theme = readTerminalTheme(settings.palette, {
    cursorColor: settings.cursorColor,
    cursorTextColor: settings.cursorTextColor,
  });
  term.options.theme = theme;
  applyCompositionTheme(term, theme);
}

function applyCompositionTheme(term: Terminal, theme: ITheme | undefined) {
  term.element?.style.setProperty("--terminal-composition-fg", theme?.foreground ?? "var(--ds-terminal-fg)");
  term.element?.style.setProperty("--terminal-composition-bg", theme?.background ?? "var(--ds-terminal-bg)");
}

export function applyTerminalSettings(
  term: Terminal,
  settings: TerminalSettings,
  fontSizeDelta = 0,
) {
  term.options.fontFamily = readTerminalFontFamily(settings.fontFamily);
  term.options.fontSize = clampTerminalFontSize(settings.fontSize, fontSizeDelta);
  term.options.cursorStyle = settings.cursorStyle;
  term.options.cursorWidth = settings.cursorWidth ?? 1;
  term.options.cursorBlink = settings.cursorBlink;
  term.options.cursorInactiveStyle = settings.cursorInactiveStyle ?? "outline";
  term.options.macOptionIsMeta = Boolean(settings.optionAsMeta);
  term.options.scrollback = settings.scrollback;
  if (typeof term.refresh === "function" && term.rows > 0) {
    term.refresh(0, term.rows - 1);
  }
}

export function attachTerminalWebgl(term: Terminal): { dispose: () => void } | null {
  try {
    const webgl = new WebglAddon();
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      webgl.dispose();
    };
    webgl.onContextLoss(dispose);
    term.loadAddon(webgl);
    return { dispose };
  } catch {
    // Fallback to xterm's standard renderer (e.g. jsdom or WebGL context limit)
    return null;
  }
}
