import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type ITerminalOptions } from "@xterm/xterm";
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
  term.options.theme = readTerminalTheme(settings.palette, {
    cursorColor: settings.cursorColor,
    cursorTextColor: settings.cursorTextColor,
  });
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
