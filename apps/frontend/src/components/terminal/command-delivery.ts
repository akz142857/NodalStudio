import type { TerminalPaneController, TerminalPaneModel } from "./terminal-types";

export type PendingCommand = {
  requestId: number;
  paneId: string;
  command: string;
  cwd?: string;
  review?: { copyOnly?: boolean; sessionId: string; revision?: number; cwd?: string };
};

// Untrusted programs can print shell markers. Only a matching local session
// is eligible, and a stale review cannot authorize a later input revision.
export function commandDestination(request: PendingCommand, pane?: TerminalPaneModel, controller?: TerminalPaneController) {
  const cwd = pane?.cwd ?? pane?.requestedCwd;
  if (!pane || request.paneId !== pane.paneId || pane.status !== "running" || !pane.sessionId
    || pane.sshHostId || pane.sessionKind === "ssh" || !controller || controller.hasPendingInput?.()
    || controller.isCommandRunning?.() || controller.isInputPaused?.()) return "cancel";
  if (request.review && (pane.sessionId !== request.review.sessionId || controller.inputRevision?.() !== request.review.revision
    || request.review.cwd !== cwd)) return "cancel";
  if (request.command.includes("\n") && !controller.isBracketedPasteEnabled?.()) return "copy";
  if (!request.review) return "review";
  return "insert";
}
