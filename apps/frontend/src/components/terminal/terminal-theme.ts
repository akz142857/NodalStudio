import type { ITheme } from "@xterm/xterm";

function readToken(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = styles.getPropertyValue(name).trim();
  return value || fallback;
}

export function readTerminalTheme(): ITheme {
  if (typeof window === "undefined") {
    return {
      background: "#15181e",
      foreground: "#e6e9ef",
      cursor: "#e6e9ef",
      cursorAccent: "#15181e",
      selectionBackground: "#334e73",
    };
  }
  const styles = getComputedStyle(document.documentElement);
  return {
    background: readToken(styles, "--ds-terminal-bg", "#15181e"),
    foreground: readToken(styles, "--ds-terminal-fg", "#e6e9ef"),
    cursor: readToken(styles, "--ds-terminal-cursor", "#e6e9ef"),
    cursorAccent: readToken(styles, "--ds-terminal-cursor-accent", "#15181e"),
    selectionBackground: readToken(styles, "--ds-terminal-selection", "#334e73"),
    black: readToken(styles, "--ds-terminal-ansi-black", "#1e222a"),
    red: readToken(styles, "--ds-terminal-ansi-red", "#f7768e"),
    green: readToken(styles, "--ds-terminal-ansi-green", "#73daca"),
    yellow: readToken(styles, "--ds-terminal-ansi-yellow", "#e0af68"),
    blue: readToken(styles, "--ds-terminal-ansi-blue", "#7aa2f7"),
    magenta: readToken(styles, "--ds-terminal-ansi-magenta", "#bb9af7"),
    cyan: readToken(styles, "--ds-terminal-ansi-cyan", "#7dcfff"),
    white: readToken(styles, "--ds-terminal-ansi-white", "#c0caf5"),
    brightBlack: readToken(styles, "--ds-terminal-ansi-bright-black", "#565f89"),
    brightRed: readToken(styles, "--ds-terminal-ansi-bright-red", "#ff899d"),
    brightGreen: readToken(styles, "--ds-terminal-ansi-bright-green", "#9ece6a"),
    brightYellow: readToken(styles, "--ds-terminal-ansi-bright-yellow", "#f0c674"),
    brightBlue: readToken(styles, "--ds-terminal-ansi-bright-blue", "#8db5ff"),
    brightMagenta: readToken(styles, "--ds-terminal-ansi-bright-magenta", "#d2b4ff"),
    brightCyan: readToken(styles, "--ds-terminal-ansi-bright-cyan", "#94e2d5"),
    brightWhite: readToken(styles, "--ds-terminal-ansi-bright-white", "#f0f1f4"),
  };
}

export function readTerminalFontFamily(customFamily?: string): string {
  const trimmed = customFamily?.trim();
  if (trimmed) return trimmed;
  if (typeof window === "undefined") {
    return "ui-monospace, SFMono-Regular, Menlo, monospace";
  }
  const token = getComputedStyle(document.documentElement).getPropertyValue("--ds-font-mono").trim();
  return token || "ui-monospace, SFMono-Regular, Menlo, monospace";
}
