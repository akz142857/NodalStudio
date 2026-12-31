import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { I18nProvider, useI18n } from "../../i18n";
import type { SshHostProfile } from "../../platform/ops";
import { sshReconnectTarget } from "./terminal-ssh-reconnect";
import { SshReconnectCountdown } from "./TerminalSshRecovery";
import { recentTerminalOutput } from "./terminal-xterm-core";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("invalidates SSH retry on an edited or removed ProxyJump and a changed shell startup policy", () => {
  const target: SshHostProfile = {
    id: "main", host: "app", username: "user", port: 22, name: "app", proxyJumpHostId: "jump",
    auth: "agent", tagIds: [], tunnels: [], autoReconnectShell: true, autoReconnect: false,
    pinned: false, autoConnectTunnels: false, notifyOnStatusChange: false,
  };
  const jump = { ...target, id: "jump", host: "gateway", proxyJumpHostId: undefined };
  const hosts = new Map([[jump.id, jump]]);
  const expected = sshReconnectTarget(target, hosts);
  expect(expected).toBeTruthy();
  expect(sshReconnectTarget({ ...target, autoReconnect: true }, hosts)).toBe(expected);
  expect(sshReconnectTarget({ ...target, remoteShellIntegration: "sessionOnly" }, hosts)).not.toBe(expected);
  hosts.set(jump.id, { ...jump, host: "other" });
  expect(sshReconnectTarget(target, hosts)).not.toBe(expected);
  expect(sshReconnectTarget(target, new Map())).toBeUndefined();
});

it("keeps the last SSH lines above a tall blank viewport and still bounds the tail", () => {
  const term = (lines: number) => ({
    rows: 250,
    buffer: { active: {
      length: 250, baseY: 0,
      getLine: (i: number) => ({ isWrapped: false, translateToString: () => i < lines ? String(i) : "" }),
    } },
  } as unknown as Terminal);
  expect(recentTerminalOutput(term(2))).toBe("0\n1");
  expect(recentTerminalOutput(term(0))).toBe("");
  const tail = recentTerminalOutput(term(150)).split("\n");
  expect(tail).toHaveLength(120);
  expect(tail[0]).toBe("30");
  expect(tail.at(-1)).toBe("149");
});

function Countdown(props: Parameters<typeof SshReconnectCountdown>[0]) {
  const i18n = useI18n("en");
  return <I18nProvider value={i18n}><SshReconnectCountdown {...props} /></I18nProvider>;
}

it("does not restart the 30s window after the old terminal takes time to drain", () => {
  vi.useFakeTimers();
  const deadline = Date.now() + 30_000;
  const retry = vi.fn();
  const cancel = vi.fn();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  vi.advanceTimersByTime(29_000);
  render(<Countdown deadline={deadline} onRetry={retry} onCancel={cancel} />);
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(cancel).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
});

it("retains a cancellation window when the network returns just before expiry", () => {
  vi.useFakeTimers();
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const retry = vi.fn();
  const cancel = vi.fn();
  const view = render(<Countdown deadline={Date.now() + 30_000} onRetry={retry} onCancel={cancel} />);
  act(() => { vi.advanceTimersByTime(29_000); });
  online.mockReturnValue(true);
  fireEvent(window, new Event("online"));
  act(() => { vi.advanceTimersByTime(2_000); });
  expect(retry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel reconnect" }));
  view.unmount();
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(cancel).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
});
