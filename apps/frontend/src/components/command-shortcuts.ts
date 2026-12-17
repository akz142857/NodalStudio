export const WORKSPACE_SHORTCUTS = [
  ["navigation.openCode", "Mod+1"],
  ["navigation.openAgents", "Mod+2"],
  ["navigation.openTerminal", "Mod+3"],
  ["navigation.openModel", "Mod+4"],
  ["navigation.openDatabase", "Mod+5"],
  ["docs.title", "Mod+6"],
] as const;
export const GLOBAL_NOTE_SHORTCUT = "Mod+Alt+N";
export const DESKTOP_SHORTCUTS = [...WORKSPACE_SHORTCUTS, ["globalNote.title", GLOBAL_NOTE_SHORTCUT]] as const;
export const DOUBLE_TAP_MAX_HOLD_MS = 240;
export const DOUBLE_TAP_MAX_INTERVAL_MS = 350;

export function isRightShiftKeyEvent(event: KeyboardEvent): boolean {
  return event.key === "Shift"
    && (event.code === "ShiftRight" || event.location === KeyboardEvent.DOM_KEY_LOCATION_RIGHT);
}

export function shortcutBindingId(binding: string) {
  return binding.trim().toLowerCase().split("+").sort().join("+");
}

export function matchesGlobalNoteShortcut(event: KeyboardEvent, apple: boolean) {
  if (event.isComposing || event.keyCode === 229 || event.getModifierState("AltGraph")) return false;
  // Option-N can produce a dead key or a layout-specific character on macOS.
  return matchesCodeShortcut(event, GLOBAL_NOTE_SHORTCUT, apple, apple ? "KeyN" : undefined);
}

export const QUERY_SAVE_SHORTCUT = "Mod+S";
export const terminalNewTabShortcut = (apple: boolean) => apple ? "Mod+T" : "Ctrl+Shift+T";
export const databaseNewTabShortcut = () => "Mod+T";
export const databaseNewSqlShortcut = () => "Mod+N";
export const databaseNewSqlShortcuts = () => ["Mod+N", "Mod+T"] as const;
export function matchesDatabaseNewSqlShortcut(event: KeyboardEvent, mac: boolean): boolean {
  return databaseNewSqlShortcuts().some((binding) => matchesCodeShortcut(event, binding, mac));
}
export const CODE_SHORTCUTS = {
  "new-draft": "Mod+N",
  "close-tab": "Mod+W",
  "close-all-tabs": "Mod+K Mod+W",
  "reopen-tab": "Mod+Shift+T",
  "next-tab": "Ctrl+Tab",
  "previous-tab": "Ctrl+Shift+Tab",
  "project-search": "Mod+Shift+F",
  files: "Mod+Shift+E",
  changes: "Ctrl+Shift+G",
  checks: "Mod+Shift+M",
  extensions: "Mod+Shift+X",
  "debug-panel": "Mod+Shift+D",
  "debug-start": "F5",
  "debug-stop": "Shift+F5",
  "debug-breakpoint": "F9",
  "debug-step-over": "F10",
  "debug-step-in": "F11",
  "debug-step-out": "Shift+F11",
  "go-to-line": "Ctrl+G",
  "definition-back": "Ctrl+-",
  "word-wrap": "Alt+Z",
} as const;

export type CodeShortcut = keyof typeof CODE_SHORTCUTS;
export const codeShortcutEvent = (shortcut: CodeShortcut) => `nodalstudio:code-${shortcut}`;

export function matchesCodeShortcut(event: KeyboardEvent, binding: string, mac: boolean, fallbackCode?: string) {
  const parts = binding.trim().toLowerCase().split("+");
  const key = parts.pop();
  const mod = parts.includes("mod");
  const matchesKey = event.key.toLowerCase() === key
    || (fallbackCode !== undefined && event.code === fallbackCode)
    || (mac && event.altKey && key === "z" && event.code === "KeyZ");
  return matchesKey
    && event.metaKey === (mac && mod)
    && event.ctrlKey === (parts.includes("ctrl") || (!mac && mod))
    && event.altKey === parts.includes("alt")
    && event.shiftKey === parts.includes("shift");
}

export function usesAppleKeyboard() {
  return /Mac|iPhone|iPad/i.test(navigator.platform);
}

export const tabIndexShortcutBinding = (apple = usesAppleKeyboard()) =>
  apple ? "Mod+Alt+1–9" : "Alt+1–9";

export function tabIndexShortcutDigit(event: KeyboardEvent, apple = usesAppleKeyboard()): number | null {
  if (event.getModifierState?.("AltGraph")) return null;
  const matchesModifier = apple
    ? event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey
    : event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  return matchesModifier ? shortcutDigit(event) : null;
}

export function shortcutDigit(event: KeyboardEvent): number | null {
  if (/^[1-9]$/.test(event.key)) return Number(event.key);
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? Number(match[1]) : null;
}

export function tabCycleBracketDirection(event: KeyboardEvent, apple = usesAppleKeyboard()): -1 | 1 | null {
  return event.shiftKey ? commandBracketDirection(event, apple) : null;
}

export function commandBracketDirection(event: KeyboardEvent, apple = usesAppleKeyboard()): -1 | 1 | null {
  if (!apple || !event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.getModifierState?.("AltGraph")) return null;
  if (event.code === "BracketLeft" || event.key === "[" || event.key === "{") return -1;
  if (event.code === "BracketRight" || event.key === "]" || event.key === "}") return 1;
  return null;
}

export function formatCommandShortcut(binding: string, mac = usesAppleKeyboard()): string {
  if (binding.includes(" ")) return binding.trim().split(/\s+/).map((part) => formatCommandShortcut(part, mac)).join(" ");
  const parts = binding.trim().toLowerCase().split("+");
  const key = parts.pop();
  if (!key) return "";
  const modifiers = mac
    ? [parts.includes("ctrl") && "⌃", parts.includes("alt") && "⌥", parts.includes("shift") && "⇧", parts.includes("mod") && "⌘"]
    : [(parts.includes("mod") || parts.includes("ctrl")) && "Ctrl", parts.includes("alt") && "Alt", parts.includes("shift") && "Shift"];
  const keyNames: Record<string, string> = mac
    ? { enter: "↵", escape: "⎋", arrowup: "↑", arrowdown: "↓", arrowleft: "←", arrowright: "→" }
    : { enter: "Enter", escape: "Esc", arrowup: "↑", arrowdown: "↓", arrowleft: "←", arrowright: "→" };
  return [...modifiers.filter(Boolean), keyNames[key] ?? (key.length === 1 || /^f\d+$/.test(key) ? key.toUpperCase() : key === "tab" ? "Tab" : key)].join(mac ? "" : "+");
}
