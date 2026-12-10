import { useStore } from "zustand";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { TerminalRemoteTransferPlatform } from "../../platform/terminal";
import { IconButton } from "../IconButton";
import { cancelRemoteTransfer, discardRemoteTransfer, type RemoteTransferStore } from "./terminal-remote-transfer-store";

const messages = {
  busy: "terminal.transfer.busy",
  cancelled: "terminal.transfer.cancelled",
  connection: "terminal.remoteFiles.connection",
  offline: "terminal.transfer.offline",
  subsystem: "terminal.transfer.subsystem",
  dropExpired: "terminal.transfer.dropExpired",
  invalidPath: "terminal.transfer.invalidPath",
  unsupportedItem: "terminal.transfer.unsupportedItem",
  exists: "terminal.transfer.exists",
  limit: "terminal.transfer.limit",
  changed: "terminal.transfer.changed",
  permission: "terminal.transfer.permission",
  noSpace: "terminal.transfer.noSpace",
  timeout: "terminal.transfer.timeout",
  localIo: "terminal.transfer.localIo",
  remoteIo: "terminal.transfer.remoteIo",
} as const;

function failureMessage(issue: string) {
  return Object.hasOwn(messages, issue) ? messages[issue as keyof typeof messages] : messages.remoteIo;
}

function transferredBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

export function TerminalRemoteTransferStatus({ store, platform, sessionId }: {
  store: RemoteTransferStore;
  platform: TerminalRemoteTransferPlatform;
  sessionId: string;
}) {
  const { t } = useI18n();
  const job = useStore(store, (state) => state[sessionId]);
  if (!job) return null;
  const { progress, outcome } = job;
  const active = !outcome;
  const heading = outcome
    ? outcome.issue ? t(failureMessage(outcome.issue)) : t(job.direction === "upload" ? "terminal.transfer.uploaded" : "terminal.transfer.downloaded", { count: outcome.completed })
    : t(job.cancelling ? "terminal.transfer.cancelling" : !progress ? "terminal.transfer.preparing"
      : job.direction === "upload" ? "terminal.transfer.uploading" : "terminal.transfer.downloading");
  const status = outcome?.issue && outcome.issue !== "cancelled" ? "alert" : "status";
  return <div className="terminal-transfer-status" data-failed={status === "alert" || undefined}>
    <div className="terminal-transfer-details">
      <strong role={status}>{heading}</strong>
      <div className="terminal-transfer-destination" title={job.target}><bdi>{job.target}</bdi></div>
      {progress && active && <span className="terminal-transfer-metrics">
        {t("terminal.transfer.progress", { bytes: transferredBytes(progress.bytes), count: progress.items })}
      </span>}
      {outcome?.issue && outcome.item && <bdi className="terminal-transfer-metrics">{outcome.item}</bdi>}
      {outcome?.issue && outcome.completed > 0 && <span>{t("terminal.transfer.completedItems", { count: outcome.completed })}</span>}
      {outcome?.residue && <span role="alert">{t("terminal.transfer.residue")} <bdi>{outcome.residue}</bdi></span>}
    </div>
    {active ? <>
      {progress && <Button size="small" disabled={job.cancelling} onClick={() => void cancelRemoteTransfer(store, platform, sessionId)}>
        {t("terminal.transfer.cancel")}
      </Button>}
    </> : <IconButton icon="close" className="terminal-header-tool" label={t("terminal.transfer.dismiss")}
      onClick={() => discardRemoteTransfer(store, sessionId)} />}
  </div>;
}
