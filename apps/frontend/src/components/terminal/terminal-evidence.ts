import { buildTerminalAttachment } from "../agents/agent-draft-attachments";
import type { TerminalCommandSummary } from "./terminal-command-history";
import type { TerminalPaneModel } from "./terminal-types";

/** Keep the source shown in the draft separate from the local checkout used to route it. */
export function terminalEvidence(pane: TerminalPaneModel, input: {
  rawText: string;
  titleFallback: string;
  preTruncated?: boolean;
} & (
  | { kind: "terminal_command"; command?: TerminalCommandSummary }
  | { kind: "terminal_selection"; selectionCwd?: string }
)) {
  const isRemote = Boolean(pane.sshHostId || pane.sessionKind === "ssh");
  const command = input.kind === "terminal_command" ? input.command : undefined;
  // A later cd or a missing OSC 7 report must not relabel older output.
  const cwd = input.kind === "terminal_selection" ? input.selectionCwd : command?.cwd;
  const attachment = buildTerminalAttachment({
    kind: input.kind,
    rawText: input.rawText,
    paneId: pane.paneId,
    commandId: command?.id,
    commandText: command?.commandText,
    startedAt: command?.startedAt,
    exitCode: command ? command.exitCode : input.kind === "terminal_command" ? pane.lastCommandExitCode : undefined,
    cwd,
    isRemote,
    sshHostName: isRemote ? pane.sshHostName || pane.shellName : undefined,
    titleFallback: input.titleFallback,
    preTruncated: input.preTruncated,
  });
  return { attachment, cwd: isRemote ? undefined : cwd };
}
