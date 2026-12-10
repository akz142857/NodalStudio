import { createStore } from "zustand/vanilla";
import type { TerminalRemoteTransferOutcome, TerminalRemoteTransferPlatform, TerminalRemoteTransferProgress, TerminalRemoteTransferRequest } from "../../platform/terminal";

interface Transfer {
  id: string;
  direction: "upload" | "download";
  target: string;
  progress?: TerminalRemoteTransferProgress;
  outcome?: TerminalRemoteTransferOutcome;
  cancelling?: boolean;
}

export function createRemoteTransferStore() {
  return createStore<Partial<Record<string, Transfer>>>(() => ({}));
}

export type RemoteTransferStore = ReturnType<typeof createRemoteTransferStore>;

export function discardRemoteTransfer(store: RemoteTransferStore, sessionId: string) {
  const jobs = { ...store.getState() };
  delete jobs[sessionId];
  store.setState(jobs, true);
}

function transferFailure(issue: string): TerminalRemoteTransferOutcome {
  return { completed: 0, issue, item: null, residue: null };
}

export async function startRemoteTransfer(store: RemoteTransferStore, platform: TerminalRemoteTransferPlatform,
  sessionId: string, request: TerminalRemoteTransferRequest) {
  const active = store.getState()[sessionId];
  if (active && !active.outcome) return null;
  const id = crypto.randomUUID();
  const transfer: Transfer = request.kind === "download"
    ? { id, direction: "download", target: request.path }
    : { id, direction: "upload", target: request.directory };
  store.setState({ [sessionId]: transfer });

  function update(patch: Partial<Transfer>) {
    const latest = store.getState()[sessionId];
    if (latest?.id === id && !latest.outcome) store.setState({ [sessionId]: { ...latest, ...patch } });
  }

  let outcome: TerminalRemoteTransferOutcome | null;
  try {
    outcome = await platform.start(sessionId, id, request, (progress) => update({ progress }));
  } catch (error) {
    outcome = transferFailure(typeof error === "string" ? error : "remoteIo");
  }
  if (outcome) update({ outcome });
  else if (store.getState()[sessionId]?.id === id) discardRemoteTransfer(store, sessionId);
  return outcome;
}

export function reportDropLimit(store: RemoteTransferStore, sessionId: string, directory: string) {
  store.setState({ [sessionId]: { id: crypto.randomUUID(), direction: "upload", target: directory, outcome: transferFailure("limit") } });
}

export async function cancelRemoteTransfer(store: RemoteTransferStore, platform: TerminalRemoteTransferPlatform, sessionId: string) {
  const job = store.getState()[sessionId];
  if (!job || job.cancelling || job.outcome) return;
  store.setState({ [sessionId]: { ...job, cancelling: true } });
  try {
    await platform.cancel(sessionId, job.id);
  } catch {
    const latest = store.getState()[sessionId];
    if (latest?.id === job.id && !latest.outcome) store.setState({ [sessionId]: { ...latest, cancelling: false } });
  }
}
