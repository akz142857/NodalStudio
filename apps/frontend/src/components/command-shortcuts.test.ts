import { describe, expect, it } from "vitest";
import {
  CODE_SHORTCUTS,
  databaseNewSqlShortcut,
  databaseNewTabShortcut,
  formatCommandShortcut,
  GLOBAL_NOTE_SHORTCUT,
  isRightShiftKeyEvent,
  matchesCodeShortcut,
  matchesDatabaseNewSqlShortcut,
  matchesGlobalNoteShortcut,
  shortcutBindingId,
  commandBracketDirection,
  tabCycleBracketDirection,
  tabIndexShortcutBinding,
  tabIndexShortcutDigit,
  terminalNewTabShortcut,
  WORKSPACE_SHORTCUTS,
} from "./command-shortcuts";

describe("command-shortcuts", () => {
  it("defines 6 orthogonal top-level workspace shortcuts (Mod+1 through Mod+6)", () => {
    expect(WORKSPACE_SHORTCUTS).toEqual([
      ["navigation.openCode", "Mod+1"],
      ["navigation.openAgents", "Mod+2"],
      ["navigation.openTerminal", "Mod+3"],
      ["navigation.openModel", "Mod+4"],
      ["navigation.openDatabase", "Mod+5"],
      ["docs.title", "Mod+6"],
    ]);
  });

  it("formats workspace and tab shortcuts for macOS and non-Apple keyboards without colliding with reopen-tab", () => {
    expect(formatCommandShortcut("Mod+2", true)).toBe("⌘2");
    expect(formatCommandShortcut("Mod+2", false)).toBe("Ctrl+2");
    expect(formatCommandShortcut("Mod+Shift+T", true)).toBe("⇧⌘T");
    expect(databaseNewTabShortcut()).toBe("Mod+T");
    expect(databaseNewTabShortcut()).not.toBe(CODE_SHORTCUTS["reopen-tab"]);
    expect(terminalNewTabShortcut(true)).toBe("Mod+T");

    const ctrlT = new KeyboardEvent("keydown", { key: "t", ctrlKey: true });
    const ctrlShiftT = new KeyboardEvent("keydown", { key: "t", ctrlKey: true, shiftKey: true });
    expect(matchesCodeShortcut(ctrlT, databaseNewTabShortcut(), false)).toBe(true);
    expect(matchesCodeShortcut(ctrlT, CODE_SHORTCUTS["reopen-tab"], false)).toBe(false);
    expect(matchesCodeShortcut(ctrlShiftT, databaseNewTabShortcut(), false)).toBe(false);
    expect(matchesCodeShortcut(ctrlShiftT, CODE_SHORTCUTS["reopen-tab"], false)).toBe(true);

    expect(databaseNewSqlShortcut()).toBe("Mod+N");
    const cmdN = new KeyboardEvent("keydown", { key: "n", metaKey: true });
    const cmdT = new KeyboardEvent("keydown", { key: "t", metaKey: true });
    const ctrlN = new KeyboardEvent("keydown", { key: "n", ctrlKey: true });
    expect(matchesDatabaseNewSqlShortcut(cmdN, true)).toBe(true);
    expect(matchesDatabaseNewSqlShortcut(cmdT, true)).toBe(true);
    expect(matchesDatabaseNewSqlShortcut(ctrlN, true)).toBe(false);
    expect(matchesDatabaseNewSqlShortcut(ctrlN, false)).toBe(true);
    expect(matchesDatabaseNewSqlShortcut(ctrlT, false)).toBe(true);
    expect(matchesDatabaseNewSqlShortcut(ctrlShiftT, false)).toBe(false);
  });

  it("recognizes tab index and bracket cycling shortcuts", () => {
    expect(formatCommandShortcut(tabIndexShortcutBinding(true), true)).toBe("⌥⌘1–9");
    expect(formatCommandShortcut(tabIndexShortcutBinding(false), false)).toBe("Alt+1–9");

    const optCmd2 = new KeyboardEvent("keydown", { key: "™", code: "Digit2", metaKey: true, altKey: true });
    expect(tabIndexShortcutDigit(optCmd2, true)).toBe(2);
    expect(tabIndexShortcutDigit(optCmd2, false)).toBeNull();

    const ctrl2 = new KeyboardEvent("keydown", { key: "2", code: "Digit2", ctrlKey: true });
    expect(tabIndexShortcutDigit(ctrl2, true)).toBeNull();
    expect(tabIndexShortcutDigit(ctrl2, false)).toBeNull();

    const cmd2 = new KeyboardEvent("keydown", { key: "2", code: "Digit2", metaKey: true });
    expect(tabIndexShortcutDigit(cmd2, true)).toBeNull();

    const alt3 = new KeyboardEvent("keydown", { key: "3", code: "Digit3", altKey: true });
    expect(tabIndexShortcutDigit(alt3, true)).toBeNull();
    expect(tabIndexShortcutDigit(alt3, false)).toBe(3);

    const altGraph3 = new KeyboardEvent("keydown", { key: "3", code: "Digit3", altKey: true, modifierAltGraph: true });
    expect(tabIndexShortcutDigit(altGraph3, false)).toBeNull();

    const prevBracket = new KeyboardEvent("keydown", { key: "[", code: "BracketLeft", metaKey: true, shiftKey: true });
    const nextBracket = new KeyboardEvent("keydown", { key: "]", code: "BracketRight", metaKey: true, shiftKey: true });
    expect(tabCycleBracketDirection(prevBracket, true)).toBe(-1);
    expect(tabCycleBracketDirection(nextBracket, true)).toBe(1);
    expect(matchesCodeShortcut(new KeyboardEvent("keydown", { key: "t", metaKey: true, shiftKey: true }), "Mod+Shift+T", true)).toBe(true);
  });

  it("opts in to plain Command brackets only on Apple keyboards", () => {
    const left = new KeyboardEvent("keydown", { key: "[", metaKey: true });
    expect(commandBracketDirection(left, true)).toBe(-1);
    expect(commandBracketDirection(left, false)).toBeNull();
    expect(tabCycleBracketDirection(left, true)).toBeNull();
    expect(commandBracketDirection(new KeyboardEvent("keydown", { code: "BracketRight", key: "】", metaKey: true }), true)).toBe(1);
    for (const extra of [{ ctrlKey: true }, { altKey: true }, { metaKey: false }, { isComposing: true }]) {
      expect(commandBracketDirection(new KeyboardEvent("keydown", { key: "]", metaKey: true, ...extra }), true)).toBeNull();
    }
  });

  it("recognizes the note shortcut across platforms without consuming IME or AltGr", () => {
    expect(formatCommandShortcut(GLOBAL_NOTE_SHORTCUT, true)).toBe("⌥⌘N");
    expect(formatCommandShortcut(GLOBAL_NOTE_SHORTCUT, false)).toBe("Ctrl+Alt+N");
    expect(shortcutBindingId("Alt+Mod+N")).toBe(shortcutBindingId(GLOBAL_NOTE_SHORTCUT));
    const mac = { code: "KeyN", key: "Dead", metaKey: true, altKey: true };
    expect(matchesGlobalNoteShortcut(new KeyboardEvent("keydown", mac), true)).toBe(true);
    expect(matchesGlobalNoteShortcut(new KeyboardEvent("keydown", { ...mac, key: "˜" }), true)).toBe(true);
    expect(matchesGlobalNoteShortcut(new KeyboardEvent("keydown", { ...mac, isComposing: true }), true)).toBe(false);
    expect(matchesGlobalNoteShortcut(new KeyboardEvent("keydown", { key: "n", metaKey: true }), true)).toBe(false);
    const windows = { code: "KeyN", key: "n", ctrlKey: true, altKey: true };
    expect(matchesGlobalNoteShortcut(new KeyboardEvent("keydown", windows), false)).toBe(true);
    expect(matchesGlobalNoteShortcut(new KeyboardEvent("keydown", { ...windows, modifierAltGraph: true }), false)).toBe(false);
  });

  it("matches only the right Shift key for double-tap search gestures", () => {
    expect(isRightShiftKeyEvent(new KeyboardEvent("keydown", { key: "Shift", code: "ShiftRight", shiftKey: true }))).toBe(true);
    expect(isRightShiftKeyEvent(new KeyboardEvent("keydown", { key: "Shift", location: KeyboardEvent.DOM_KEY_LOCATION_RIGHT, shiftKey: true }))).toBe(true);
    expect(isRightShiftKeyEvent(new KeyboardEvent("keydown", { key: "Shift", code: "ShiftLeft", shiftKey: true }))).toBe(false);
    expect(isRightShiftKeyEvent(new KeyboardEvent("keydown", { key: "A", code: "KeyA", shiftKey: true }))).toBe(false);
  });
});
