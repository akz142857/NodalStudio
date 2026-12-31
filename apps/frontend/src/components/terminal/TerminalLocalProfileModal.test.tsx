import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { TerminalLocalProfileModal } from "./TerminalLocalProfileModal";
import type { SavedLocalTerminalProfile } from "./terminal-local-profiles";

const profile: SavedLocalTerminalProfile = {
  id: "test", name: "Studio", shell: "/custom/zsh", cwd: "/workspace", startupCommand: "pnpm dev", color: "purple",
};

function openProfiles(initial: SavedLocalTerminalProfile[] = []) {
  const save = vi.fn();
  const close = vi.fn();
  const launch = vi.fn();
  function Profiles() {
    const [profiles, setProfiles] = useState(initial);
    return <TerminalLocalProfileModal profiles={profiles} shells={[]} onClose={close} onLaunch={launch}
      onSave={(next) => { save(next); setProfiles(next); }} />;
  }
  render(<Profiles />);
  const name = screen.getByRole("textbox", { name: /Name/ });
  return { save, close, launch, name };
}

const button = (name: string) => screen.getByRole("button", { name });

describe("local terminal profiles", () => {
  it("keeps a single action footer and saves a named profile with the selected tab color", () => {
    const { name, save, launch, close } = openProfiles();
    expect(name).toHaveFocus();
    expect(name).toBeRequired();
    expect(button("Save").closest("footer")).toContainElement(button("Cancel"));
    expect(button("Close").closest("header")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close search" })).toBeNull();
    fireEvent.change(name, { target: { value: "   " } });
    expect(button("Save")).toBeDisabled();
    fireEvent.change(name, { target: { value: "  Studio  " } });
    fireEvent.click(screen.getByRole("radio", { name: "Blue" }));
    fireEvent.click(button("Save"));
    expect(save).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ name: "Studio", color: "blue" })]);
    expect(screen.getByRole("radio", { name: "No color" })).toBeChecked();
    expect(name).toHaveValue("");
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(button("Open"));
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "Studio", color: "blue" }));
    expect(close).toHaveBeenCalledOnce();
  });

  it("cancels an edit without closing and preserves a saved shell missing from the current list", () => {
    const { name, save, close } = openProfiles([profile]);
    fireEvent.click(button("Edit"));
    expect(name).toHaveFocus();
    expect(screen.getByRole("combobox")).toHaveValue(profile.shell);
    fireEvent.change(name, { target: { value: "Discard" } });
    fireEvent.click(button("Cancel"));
    expect(save).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(name).toHaveValue("");
    fireEvent.click(button("Edit"));
    expect(name).toHaveValue(profile.name);
    fireEvent.change(name, { target: { value: "Updated" } });
    fireEvent.click(button("Save"));
    expect(save).toHaveBeenCalledExactlyOnceWith([{ ...profile, name: "Updated" }]);
    fireEvent.click(button("Cancel"));
    expect(close).toHaveBeenCalledOnce();
  });

  it("clears the active draft when its profile is deleted", () => {
    const { name, save } = openProfiles([profile]);
    fireEvent.click(button("Edit"));
    fireEvent.click(button("Delete"));
    expect(save).toHaveBeenCalledExactlyOnceWith([]);
    expect(name).toHaveValue("");
    expect(button("Save")).toBeDisabled();
  });
});
