import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useFinderPaste } from "./use-finder-paste";

afterEach(() => localStorage.clear());

it("cancels late previews and open prompts when the destination changes", async () => {
  const clipboard = { names: ["Pasted Image.png"], changeCount: 33 };
  let release!: (value: typeof clipboard) => void;
  const pending = new Promise<typeof clipboard>(resolve => { release = resolve; });
  const preview = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(clipboard);
  const write = vi.fn().mockResolvedValue({ added: 1, skipped: 0 });
  function Workspace({ root }: { root?: string }) {
    const finder = useFinderPaste(root);
    return <><button onClick={() => void finder.paste(root ?? "", preview, write)}>Import</button>{finder.dialog}</>;
  }
  const { rerender } = render(<Workspace root="A" />);
  fireEvent.click(screen.getByText("Import"));
  rerender(<Workspace root="B" />);
  await act(async () => {
    release(clipboard);
    await pending;
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByText("Import"));
  expect(await screen.findByText("Destination: B")).toBeVisible();
  rerender(<Workspace />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(write).not.toHaveBeenCalled();
  rerender(<Workspace root="C" />);
  fireEvent.click(screen.getByText("Import"));
  fireEvent.click(await screen.findByRole("button", { name: "Paste" }));
  await waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith(33));
});

it("shares the confirmation setting between mounted workspaces", () => {
  function Option({ mode }: { mode: string }) {
    const { preference } = useFinderPaste(mode);
    return <button aria-pressed={preference.checked} onClick={preference.toggle}>{mode}</button>;
  }
  render(<><Option mode="Code" /><Option mode="Docs" /></>);
  fireEvent.click(screen.getByText("Docs"));
  expect(screen.getByText("Code")).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(screen.getByText("Code"));
  expect(screen.getByText("Docs")).toHaveAttribute("aria-pressed", "true");
});
