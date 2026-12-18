import type { Monaco } from "./monaco-runtime";

export const MONACO_LAB_THEME = "nodal-lab";

let probe: CanvasRenderingContext2D | null | undefined;

/**
 * Resolves any CSS color (hex, color-mix, system colors) to `#rrggbbaa` by
 * painting it, because Monaco themes only accept hex strings.
 */
function cssColorToHex(value: string, fallback: string): string {
  if (!value) return fallback;
  if (probe === undefined) {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    probe = canvas.getContext("2d", { willReadFrequently: true });
  }
  if (!probe) return fallback;
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = fallback;
  probe.fillStyle = value;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}${hex(a)}`;
}

function luminance(hex: string) {
  const channel = (offset: number) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/**
 * Approximates the app's current light/dark tokens (the same `--ds-*` values
 * the CodeMirror source theme uses). Re-run after the theme attribute changes.
 */
export function applyAppTheme(monaco: Monaco): "light" | "dark" {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => cssColorToHex(style.getPropertyValue(name).trim(), fallback);
  const surface = token("--ds-surface", "#ffffff");
  const dark = luminance(surface) < 0.5;
  const text = token("--ds-text", dark ? "#e0e0e0" : "#202020");
  const tertiary = token("--ds-tertiary", dark ? "#8a8a8a" : "#6b6b6b");
  const accent = token("--ds-accent", dark ? "#4c9aff" : "#005fcc");
  monaco.editor.defineTheme(MONACO_LAB_THEME, {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": surface,
      "editor.foreground": text,
      "editorGutter.background": surface,
      "editorLineNumber.foreground": tertiary,
      "editorLineNumber.activeForeground": text,
      "editorCursor.foreground": accent,
      "editor.selectionBackground": token("--ds-editor-selection", dark ? "#4c9aff44" : "#005fcc38"),
      "editor.inactiveSelectionBackground": token("--ds-editor-selection-inactive", dark ? "#ffffff1f" : "#2020201f"),
      "editorWidget.background": token("--ds-control", surface),
      "editorWidget.border": token("--ds-border", tertiary),
      "focusBorder": token("--ds-focus-color", accent),
    },
  });
  monaco.editor.setTheme(MONACO_LAB_THEME);
  return dark ? "dark" : "light";
}
