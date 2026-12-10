import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TerminalRemoteFilesPanel } from "./TerminalRemoteFilesPanel";

const content = vi.hoisted(() => {
  let resolve: () => void = () => {};
  const ready = new Promise<void>((finish) => { resolve = finish; });
  return { ready, resolve };
});

vi.mock("./TerminalRemoteFiles", async () => {
  await content.ready;
  return { TerminalRemoteFiles: () => <div>Directory browser ready</div> };
});

it("reserves the panel and divider at their saved size while the file browser loads", async () => {
  const widthKey = "nodalstudio:terminal:remote-files-width";
  localStorage.setItem(widthKey, "730");
  try {
    render(<TerminalRemoteFilesPanel id="remote-panel" sessionId="ssh" host="Dev" visible focusPathOnOpen={false}
      readPath={vi.fn()} onCopy={vi.fn()} onClose={vi.fn()} />);
    const panel = screen.getByRole("complementary", { name: "Remote files" });
    const divider = screen.getByRole("separator", { name: "Resize Remote files" });
    expect(panel).toHaveStyle({ width: "730px", maxWidth: "78%" });
    expect(divider).toHaveAttribute("aria-controls", panel.id);
    expect(screen.getByRole("button", { name: "Close remote files" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Reading remote path");

    await act(async () => { content.resolve(); await content.ready; });
    expect(await screen.findByText("Directory browser ready")).toBeVisible();
    expect(screen.getByRole("complementary", { name: "Remote files" })).toBe(panel);
    expect(screen.getByRole("separator", { name: "Resize Remote files" })).toBe(divider);
    expect(panel).toHaveStyle({ width: "730px", maxWidth: "78%" });
  } finally {
    localStorage.removeItem(widthKey);
  }
});
