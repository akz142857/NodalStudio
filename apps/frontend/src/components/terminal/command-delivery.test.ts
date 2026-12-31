import { expect, it, vi } from "vitest";
import { commandDestination } from "./command-delivery";
import { createTerminalInputWriter, MAX_PENDING_INPUT_BYTES } from "./terminal-input";
import type { TerminalPaneController, TerminalPaneModel } from "./terminal-types";

it("rejects a whole UTF-8 paste and any following Return when an IPC write is stuck", async () => {
  let release!: () => void;
  const first = new Promise<void>((resolve) => { release = resolve; });
  const send = vi.fn<(data: Uint8Array) => Promise<void>>().mockResolvedValue(undefined).mockReturnValueOnce(first);
  const pause = vi.fn();
  const writer = createTerminalInputWriter(send, pause);
  expect(writer.write("a")).toBe(true);
  expect(writer.write(new Uint8Array(MAX_PENDING_INPUT_BYTES - 2))).toBe(true);
  expect(writer.write("中")).toBe(false);
  expect(writer.write("\r")).toBe(false);
  expect(pause).toHaveBeenCalledExactlyOnceWith("overflow");
  release();
  await vi.waitFor(() => expect(send.mock.calls.reduce((n, [bytes]) => n + bytes.length, 0)).toBe(MAX_PENDING_INPUT_BYTES - 1));
  expect(writer.resume()).toBe(true);
  expect(writer.write("ok")).toBe(true);
});

it("finishes a started paste but skips a revoked broadcast between direct inputs", async () => {
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn<(data: Uint8Array) => Promise<void>>().mockResolvedValue(undefined).mockReturnValueOnce(first);
  const writer = createTerminalInputWriter(send, vi.fn());
  const paste = "\x1b[200~" + "中".repeat(12_000) + "\x1b[201~";
  const pasted = vi.fn();
  const skipped = vi.fn();
  let enabled = true;
  const member = () => enabled;
  writer.write(paste, pasted, member);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0].length).toBeLessThan(new TextEncoder().encode(paste).length);
  writer.write("before");
  writer.write("\r", skipped, member);
  writer.write("after");
  enabled = false;
  release();
  await vi.waitFor(() => expect(writer.idle).toBe(true));
  const bytes = Uint8Array.from(send.mock.calls.flatMap(([chunk]) => Array.from(chunk)));
  expect(new TextDecoder().decode(bytes)).toBe(paste + "beforeafter");
  expect(pasted).toHaveBeenCalledOnce();
  expect(skipped).not.toHaveBeenCalled();
  expect(writer.write("\r", skipped, member)).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
  expect(writer.idle).toBe(true);
});

it("requires approval for an unknown shell and binds it to the same pane, session, directory and edit", () => {
  const request = { requestId: 1, paneId: "p", command: "echo x" };
  const pane: TerminalPaneModel = { paneId: "p", shellName: "zsh", restartNonce: 0, status: "running", sessionId: "s", cwd: "/work" };
  const controller: TerminalPaneController = {
    inputRevision: () => 1, selectAll: vi.fn(), openSearch: vi.fn(), focus: vi.fn(), fit: vi.fn(), clear: vi.fn(), copySelection: vi.fn(), pasteText: vi.fn(),
  };
  expect(commandDestination(request, pane, controller)).toBe("review");
  expect(commandDestination(request, pane, { ...controller, isAtShellPrompt: () => true })).toBe("review");
  const reviewed = { ...request, review: { cwd: "/work", sessionId: "s", revision: 1 } };
  expect(commandDestination(reviewed, pane, controller)).toBe("insert");
  for (const patch of [{ paneId: "q" }, { sessionId: "new" }, { cwd: "/new" }, { sshHostId: "remote" }]) {
    expect(commandDestination(reviewed, { ...pane, ...patch }, controller)).toBe("cancel");
  }
  expect(commandDestination(reviewed, pane, { ...controller, inputRevision: () => 2 })).toBe("cancel");
  expect(commandDestination({ ...reviewed, command: "a\nb" }, pane, controller)).toBe("copy");
});
