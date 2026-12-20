import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { TerminalQuickCommandsBar } from "./TerminalQuickCommandsBar";
import { DEFAULT_QUICK_COMMANDS, loadQuickCommands, saveQuickCommands, type QuickCommand } from "./terminal-quick-commands";

function openManager(initial = DEFAULT_QUICK_COMMANDS) {
  const persist = vi.fn<(next: QuickCommand[]) => boolean>().mockReturnValue(true);
  const execute = vi.fn();
  function TestBar() {
    const [commands, setCommands] = useState(initial);
    return <TerminalQuickCommandsBar commands={commands} context={{ protocol: "local" }}
      tags={[{ id: "prod", name: "Production", icon: "server", color: "red" }]} prepare={() => ({ send: execute, classify: vi.fn() })}
      onSaveCommands={next => {
        if (!persist(next)) return false;
        setCommands(next);
        return true;
      }} />;
  }
  render(<TestBar />);
  const manage = screen.getByRole("button", { name: "Manage" });
  fireEvent.click(manage);
  return { manage, persist, execute };
}

const dialog = () => within(screen.getByRole("dialog"));
const click = (name: string | RegExp) => fireEvent.click(dialog().getByRole("button", { name }));
const change = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const escape = () => fireEvent.keyDown(document.activeElement!, { key: "Escape" });

describe("quick command manager", () => {
  it("keeps the panel in place while editing, but remembers only its size after closing", () => {
    const { manage } = openManager();
    const panel = () => dialog().getByRole("button", { name: "Resize window" }).parentElement!;
    const original = panel();
    vi.spyOn(original, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 60, 560, 400));
    fireEvent.keyDown(dialog().getByRole("button", { name: "Resize window" }), { key: "ArrowLeft" });
    click(/Git Status/);
    expect(panel().style.getPropertyValue("--dialog-left")).toBe("64px");
    expect(panel().style.getPropertyValue("--dialog-width")).toBe("576px");
    click("Cancel");
    expect(panel().style.getPropertyValue("--dialog-left")).toBe("64px");
    escape();
    fireEvent.click(manage);
    expect(panel().style.getPropertyValue("--dialog-left")).toBe(Math.round((window.innerWidth - 576) / 2) + "px");
    expect(panel().style.getPropertyValue("--dialog-width")).toBe("576px");
    fireEvent.doubleClick(dialog().getByRole("button", { name: "Resize window" }));
    expect(panel()).not.toHaveAttribute("data-dialog-placed");
  });

  it("keeps the bar clear after unpinning the last command but still lets its group reveal it", () => {
    const { manage } = openManager([DEFAULT_QUICK_COMMANDS[0]]);
    click(/Git Status/);
    fireEvent.click(dialog().getByRole("checkbox", { name: "Pin to Quick Bar" }));
    click("Save");
    escape();
    const bar = within(screen.getByRole("toolbar"));
    expect(bar.queryByText("Git Status")).toBeNull();
    expect(manage).toHaveFocus();
    change(bar.getByRole("combobox"), "Git");
    expect(bar.getByText("Git Status")).toBeVisible();
  });

  it("filters without executing, returns focus to the edited row, and preserves execution safeguards", () => {
    const command = { ...DEFAULT_QUICK_COMMANDS[4], confirmAlways: true };
    const { manage, persist, execute } = openManager([command]);
    const search = dialog().getByRole("searchbox");
    expect(search).toHaveFocus();
    change(search, "no match");
    expect(dialog().getByText("No matching commands")).toBeVisible();
    escape();
    expect(search).toHaveValue("");
    change(search, "JOURNALCTL -u");
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "Enter" });
    const name = dialog().getByLabelText("Name");
    expect(name).toHaveFocus();
    change(name, "Log tail");
    fireEvent.keyDown(name, { key: "Enter", metaKey: true });
    expect(persist).toHaveBeenCalledWith([{ ...command, name: "Log tail" }]);
    expect(dialog().getByRole("searchbox")).toHaveValue("JOURNALCTL -u");
    expect(dialog().getByRole("button", { name: /Log tail/ })).toHaveFocus();
    escape();
    expect(manage).toHaveFocus();
    expect(execute).not.toHaveBeenCalled();
  });

  it("checks required fields, preserves comma input and scopes a new command to SSH", () => {
    const { persist } = openManager([]);
    click("Add Quick Command");
    click("Save");
    expect(dialog().getByLabelText("Name")).toHaveFocus();
    change(dialog().getByLabelText("Name"), "Tail");
    click("Save");
    const template = dialog().getByLabelText("Command template");
    expect(template).toHaveFocus();
    change(template, "tail {{param.log|sh}} {{param.log}} {{ctx.host}} \\{{param.literal}}");
    expect(dialog().getAllByLabelText("Parameter name")).toHaveLength(1);
    change(dialog().getByLabelText("Parameter type"), "choice");
    const values = dialog().getByLabelText("Choices, separated by commas");
    change(values, "one,");
    expect(values).toHaveValue("one,");
    change(values, "one, two");
    fireEvent.click(dialog().getByText("SSH host restrictions"));
    change(dialog().getByLabelText(/Host patterns/), "api-*, *.dev");
    click("Production");
    click("Save");
    expect(persist).toHaveBeenCalledWith([expect.objectContaining({
      name: "Tail", category: "Ops", sendEnter: false, pinned: true,
      availability: { hostPatterns: ["api-*", "*.dev"], tagIds: ["prod"] },
      parameters: [{ name: "log", label: "log", kind: "choice", choices: ["one", "two"], defaultValue: "one", required: true }],
    })]);
    expect(dialog().getByText("Command saved")).toBeVisible();
    expect(within(screen.getByRole("toolbar")).queryByText("Tail")).toBeNull();
  });

  it("guards dirty drafts and destructive actions, and allows retry after storage failure", () => {
    const { persist, manage } = openManager();
    click(/Git Status/);
    change(dialog().getByLabelText("Name"), "Edited");
    escape();
    const discard = screen.getByRole("dialog", { name: "Discard unsaved changes?" });
    expect(within(discard).getByRole("button", { name: "Cancel" })).toHaveFocus();
    escape();
    expect(dialog().getByLabelText("Name")).toHaveValue("Edited");
    click("Cancel");
    fireEvent.click(screen.getByRole("button", { name: "Discard Changes" }));
    expect(persist).not.toHaveBeenCalled();
    click(/Git Status/);
    persist.mockReturnValueOnce(false);
    change(dialog().getByLabelText("Name"), "Updated");
    click("Save");
    expect(dialog().getByRole("alert")).toHaveTextContent("local storage");
    expect(dialog().getByLabelText("Name")).toHaveValue("Updated");
    click("Save");
    click(/Updated/);
    click("Delete");
    escape();
    expect(dialog().getByRole("button", { name: "Delete" })).toHaveFocus();
    expect(persist).toHaveBeenCalledTimes(2);
    click("Delete");
    const confirmation = screen.getByRole("dialog", { name: /Delete “Updated”/ });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Delete" }));
    expect(persist).toHaveBeenLastCalledWith(DEFAULT_QUICK_COMMANDS.slice(1));
    expect(dialog().getByText("Command deleted")).toBeVisible();
    escape();
    expect(manage).toHaveFocus();
  });

  it("reports failed writes without overwriting the last saved commands", () => {
    const storage = vi.spyOn(window.localStorage, "setItem");
    try {
      expect(saveQuickCommands([])).toBe(true);
      storage.mockImplementationOnce(() => { throw new DOMException("Quota exceeded"); });
      expect(saveQuickCommands(DEFAULT_QUICK_COMMANDS)).toBe(false);
      expect(loadQuickCommands()).toEqual([]);
    } finally {
      storage.mockRestore();
      window.localStorage.removeItem("nodalstudio:terminal:quick-commands-v1");
    }
  });
});

it("skips malformed templates without losing valid entries or treating string flags as consent", () => {
  const key = "nodalstudio:terminal:quick-commands-v1";
  const valid = DEFAULT_QUICK_COMMANDS[0];
  const saved = localStorage.getItem(key);
  try {
    localStorage.setItem(key, JSON.stringify([valid, { ...valid, sendEnter: "false" },
      { ...valid, parameters: [null] }, { ...valid, availability: { tagIds: 4 } }]));
    expect(loadQuickCommands()).toEqual([valid]);
  } finally {
    if (saved === null) localStorage.removeItem(key);
    else localStorage.setItem(key, saved);
  }
});

it("lets the owner clear a legacy secret without exposing its stored value", () => {
  const { persist } = openManager([{ ...DEFAULT_QUICK_COMMANDS[0], command: "echo {{param.token}}",
    parameters: [{ kind: "secret", name: "token", label: "Token", defaultValue: "test-only" }] }]);
  click(/Git Status/);
  expect(dialog().queryByDisplayValue("test-only")).toBeNull();
  click("Clear saved secret");
  click("Save");
  expect(persist.mock.calls[0][0][0].parameters[0]).toMatchObject({ defaultValue: undefined, required: true });
});
