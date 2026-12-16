import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TerminalDiagnosticsHud } from "./TerminalDiagnosticsHud";
import type { TerminalPaneModel } from "./terminal-types";

describe("TerminalDiagnosticsHud", () => {
  it("does not poll diagnostics while collapsed and exports strictly sanitized numeric JSON when opened", async () => {
    const getDiagnostics = vi.fn().mockResolvedValue({
      unackedBytes: 4096,
      highWatermarkBytes: 262144,
      lowWatermarkBytes: 65536,
      bytesRead: 102400,
      bytesWritten: 2048,
      backpressureWaits: 2,
      backpressureWaitMs: 14,
      closed: false,
      reaped: false,
    });
    const onCopyReport = vi.fn();
    const pane: TerminalPaneModel = {
      paneId: "pane-1",
      sessionId: "sess-1",
      shellName: "zsh",
      cwd: "/Users/secret/private-project",
      sshHostName: "secret-prod-host.internal",
      sessionKind: "ssh",
      status: "running",
      connectionState: "active",
      restartNonce: 0,
    };

    const { container } = render(
      <TerminalDiagnosticsHud
        api={{ getDiagnostics }}
        pane={pane}
        visible
        onCopyReport={onCopyReport}
      />,
    );

    expect(getDiagnostics).not.toHaveBeenCalled();

    const details = container.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));

    await waitFor(() => expect(getDiagnostics).toHaveBeenCalledWith("sess-1"));
    expect(await screen.findByText(/4\.0 KiB \/ 256\.0 KiB/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy JSON metrics" }));
    expect(onCopyReport).toHaveBeenCalledTimes(1);
    const json = onCopyReport.mock.calls[0]?.[0] as string;
    expect(json).toContain("\"backpressureWaits\": 2");
    expect(json).not.toContain("private-project");
    expect(json).not.toContain("secret-prod-host.internal");
  });
});
