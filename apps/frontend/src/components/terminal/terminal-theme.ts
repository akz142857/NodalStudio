import type { ITheme } from "@xterm/xterm";
import type { TerminalPalette } from "../../platform/settings-types";

const terminalPalettes = {
  // Palette sources and licenses are listed in docs/legal/BUNDLED_TERMINAL_THEME_NOTICES.txt.
  nord: {
    background: "#2e3440", foreground: "#d8dee9", cursor: "#d8dee9", cursorAccent: "#2e3440", selectionBackground: "#434c5ecc",
    black: "#3b4252", red: "#bf616a", green: "#a3be8c", yellow: "#ebcb8b",
    blue: "#81a1c1", magenta: "#b48ead", cyan: "#88c0d0", white: "#e5e9f0",
    brightBlack: "#4c566a", brightRed: "#bf616a", brightGreen: "#a3be8c", brightYellow: "#ebcb8b",
    brightBlue: "#81a1c1", brightMagenta: "#b48ead", brightCyan: "#8fbcbb", brightWhite: "#eceff4",
  },
  solarizedLight: {
    background: "#fdf6e3", foreground: "#657b83", cursor: "#657b83", cursorAccent: "#fdf6e3", selectionBackground: "#eee8d5",
    black: "#073642", red: "#dc322f", green: "#859900", yellow: "#b58900",
    blue: "#268bd2", magenta: "#d33682", cyan: "#2aa198", white: "#eee8d5",
    brightBlack: "#002b36", brightRed: "#cb4b16", brightGreen: "#586e75", brightYellow: "#657b83",
    brightBlue: "#839496", brightMagenta: "#6c71c4", brightCyan: "#93a1a1", brightWhite: "#fdf6e3",
  },
} satisfies Record<Exclude<TerminalPalette, "application">, ITheme>;

export function terminalPresetTheme(palette?: TerminalPalette): ITheme | undefined {
  return palette && palette !== "application" ? terminalPalettes[palette] : undefined;
}

function readToken(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = styles.getPropertyValue(name).trim();
  return value || fallback;
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function applyCursorOverrides(theme: ITheme, overrides?: { cursorColor?: string; cursorTextColor?: string }): ITheme {
  const cursor = overrides?.cursorColor && HEX_COLOR.test(overrides.cursorColor) ? overrides.cursorColor : undefined;
  const cursorAccent = overrides?.cursorTextColor && HEX_COLOR.test(overrides.cursorTextColor) ? overrides.cursorTextColor : undefined;
  if (!cursor && !cursorAccent) return theme;
  return {
    ...theme,
    ...(cursor ? { cursor } : {}),
    ...(cursorAccent ? { cursorAccent } : {}),
  };
}

export function readTerminalTheme(
  palette?: TerminalPalette,
  overrides?: { cursorColor?: string; cursorTextColor?: string },
): ITheme {
  const preset = terminalPresetTheme(palette);
  if (preset) return applyCursorOverrides(preset, overrides);
  if (typeof window === "undefined") {
    return applyCursorOverrides({
      background: "#15181e",
      foreground: "#e6e9ef",
      cursor: "#e6e9ef",
      cursorAccent: "#15181e",
      selectionBackground: "#334e73",
    }, overrides);
  }
  const styles = getComputedStyle(document.documentElement);
  return applyCursorOverrides({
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
  }, overrides);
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
