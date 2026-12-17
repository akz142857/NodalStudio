import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TerminalPrivilegeModal } from "./TerminalPrivilegeModal";

it("waits for confirmed keychain writes, preserves a rejected draft, and does not reread after saving", async () => {
  const has = vi.fn().mockResolvedValue({ hasSudo: false, hasTotp: true });
  const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const updated = vi.fn();
  render(<TerminalPrivilegeModal scopeId="local" targetLabel="Local · zsh" hasPrivilegeSecret={has}
    savePrivilegeSecret={save} deletePrivilegeSecret={vi.fn()} onClose={vi.fn()} onUpdated={updated} />);
  const input = await screen.findByLabelText("Sudo / su password");
  fireEvent.change(input, { target: { value: "fixture passphrase" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(input).toHaveValue("fixture passphrase");
  expect(updated).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Replace" })).toHaveLength(2));
  expect(save).toHaveBeenLastCalledWith("local", "sudo", "fixture passphrase");
  expect(updated).toHaveBeenCalledExactlyOnceWith({ hasSudo: true, hasTotp: true });
  expect(input).toHaveValue("");
  expect(has).toHaveBeenCalledTimes(1);
});

it("discards late status from a previous scope and makes a failed status lookup retryable", async () => {
  type Status = { hasSudo: boolean; hasTotp: boolean };
  let first!: (value: Status) => void;
  const pendingStatus = new Promise<Status>(resolve => { first = resolve; });
  const has = vi.fn<(scopeId: string) => Promise<Status>>().mockReturnValueOnce(pendingStatus).mockRejectedValueOnce(new Error("locked"))
    .mockResolvedValueOnce({ hasSudo: false, hasTotp: false });
  const props = { hasPrivilegeSecret: has, savePrivilegeSecret: vi.fn(), deletePrivilegeSecret: vi.fn(), onClose: vi.fn() };
  const view = render(<TerminalPrivilegeModal {...props} scopeId="first" targetLabel="First" />);
  view.rerender(<TerminalPrivilegeModal {...props} scopeId="second" targetLabel="Second" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not check the system keychain.");
  await act(() => { first({ hasSudo: true, hasTotp: true }); return pendingStatus; });
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findAllByText("Not saved")).toHaveLength(2);
  expect(has.mock.calls.map(([scope]) => scope)).toEqual(["first", "second", "second"]);
});

it("surfaces specific validation errors and ignores late writes after unmount", async () => {
  let resolveSave!: (ok: boolean) => void;
  const pendingSave = new Promise<boolean>((resolve) => { resolveSave = resolve; });
  const save = vi.fn()
    .mockRejectedValueOnce(new Error("Password cannot contain control characters."))
    .mockReturnValueOnce(pendingSave);
  const updated = vi.fn();
  const view = render(<TerminalPrivilegeModal scopeId="local" targetLabel="Local"
    hasPrivilegeSecret={vi.fn().mockResolvedValue({ hasSudo: false, hasTotp: false })}
    savePrivilegeSecret={save} deletePrivilegeSecret={vi.fn()} onClose={vi.fn()} onUpdated={updated} />);
  const input = await screen.findByLabelText("Sudo / su password");
  fireEvent.change(input, { target: { value: "bad" } });
  const sudoSave = screen.getAllByRole("button", { name: "Save" })[0];
  fireEvent.click(sudoSave);
  expect(await screen.findByRole("alert")).toHaveTextContent("Password cannot contain control characters.");
  fireEvent.click(sudoSave);
  view.unmount();
  await act(() => { resolveSave(true); return pendingSave; });
  expect(updated).not.toHaveBeenCalled();
});
