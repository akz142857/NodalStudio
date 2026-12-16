import { useStore } from "zustand";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { TerminalRemoteTransferPlatform, TerminalRemoteTransferRequest } from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { cancelRemoteTransfer, discardRemoteTransfer, togglePauseRemoteTransfer, type RemoteTransferStore } from "./terminal-remote-transfer-store";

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

export function TerminalRemoteTransferStatus({ store, platform, sessionId, onBrowse, onRetryDownload, onCopy }: {
  store: RemoteTransferStore;
  platform: TerminalRemoteTransferPlatform;
  sessionId: string;
  onBrowse: (directory: string, item?: string) => void;
  onRetryDownload: (request: Extract<TerminalRemoteTransferRequest, { kind: "download" }>) => void;
  onCopy: (text: string, success: string) => void;
}) {
  const { t } = useI18n();
  const job = useStore(store, (state) => state[sessionId]);
  if (!job) return null;
  const { progress, outcome, request } = job;
  const download = request.kind === "download" ? request : undefined;
  const remoteFolder = request.kind !== "download" ? request.directory : undefined;
  const localFolder = outcome?.localDirectory ?? job.localDirectory;
  const location = remoteFolder ?? localFolder ?? download?.path;
  const conflict = outcome?.issue === "exists";
  const failed = outcome?.issue && outcome.issue !== "cancelled";
  const complete = outcome && !outcome.issue;
  const state = conflict ? "conflict" : failed ? "failed" : complete ? "complete" : undefined;
  const item = download ? outcome?.item ?? download.path.split("/").at(-1)
    : outcome?.issue || outcome?.completed === 1 ? outcome?.item : undefined;
  const savedPath = complete && download && localFolder && item ? `${localFolder.replace(/\/+$/, "")}/${item}` : undefined;
  const browseRemote = remoteFolder && outcome && (outcome.completed > 0 || conflict);
  const locationLabel = remoteFolder ? "terminal.transfer.remoteFolder"
    : !localFolder ? "terminal.transfer.remoteSource" : complete ? "terminal.transfer.savedTo" : "terminal.transfer.localFolder";

  let heading;
  if (outcome?.issue) heading = t(failureMessage(outcome.issue));
  else if (outcome) {
    heading = download ? t("terminal.transfer.downloaded") : outcome.completed === 1 ? t("terminal.transfer.uploaded")
      : t("terminal.transfer.uploadedMany", { count: outcome.completed });
  } else heading = t(job.cancelling ? "terminal.transfer.cancelling" : job.paused ? "terminal.transfer.paused" : !progress ? "terminal.transfer.preparing"
    : download ? "terminal.transfer.downloading" : "terminal.transfer.uploading");

  return <div className="terminal-transfer-status" data-state={state}>
    <span className="terminal-transfer-icon"><ActionIcon name={failed ? "warning" : complete ? "check" : download ? "import" : "export"} /></span>
    <div className="terminal-transfer-details">
      <div className="terminal-transfer-summary">
        <strong role={failed ? "alert" : "status"}>{heading}</strong>
        {item && <bdi className="terminal-transfer-item" title={item}>{item}</bdi>}
      </div>
      {location && <div className="terminal-transfer-location">
        <span>{t(locationLabel)}</span>
        <bdi title={location}>{location}</bdi>
      </div>}
      {progress && !outcome && <span className="terminal-transfer-details-note">
        {t("terminal.transfer.progress", { bytes: transferredBytes(progress.bytes), count: progress.items })}
      </span>}
      {conflict && <span className="terminal-transfer-details-note">
        {t(download ? "terminal.transfer.downloadConflict" : "terminal.transfer.uploadConflict")}
      </span>}
      {outcome?.issue && outcome.completed > 0 && <span className="terminal-transfer-details-note">{t("terminal.transfer.completedItems", { count: outcome.completed })}</span>}
      {outcome?.residue && <span role="alert">{t("terminal.transfer.residue")} <bdi>{outcome.residue}</bdi></span>}
    </div>
    {(outcome || progress) && <div className="terminal-transfer-actions">
      {!outcome && typeof platform.pause === "function" && (
        <Button size="small" variant="ghost" disabled={job.cancelling} onClick={() => void togglePauseRemoteTransfer(store, platform, sessionId)}>
          {t(job.paused ? "terminal.transfer.resume" : "terminal.transfer.pause")}
        </Button>
      )}
      {!outcome && <Button size="small" disabled={job.cancelling} onClick={() => void cancelRemoteTransfer(store, platform, sessionId)}>
        {t("terminal.transfer.cancel")}
      </Button>}
      {browseRemote && <Button size="small" onClick={() => onBrowse(remoteFolder, item ?? undefined)}>
        <ActionIcon name="folderOpen" />{t("terminal.transfer.showRemoteFolder")}
      </Button>}
      {savedPath && <Button size="small" onClick={() => onCopy(savedPath, t("terminal.transfer.savedPathCopied"))}>
        <ActionIcon name="copy" />{t("terminal.transfer.copySavedPath")}
      </Button>}
      {download && conflict && <Button size="small" onClick={() => onRetryDownload(download)}>
        {t("terminal.transfer.chooseAnotherFolder")}
      </Button>}
      {outcome && <IconButton icon="close" className="terminal-header-tool" label={t("terminal.transfer.dismiss")}
        onClick={() => discardRemoteTransfer(store, sessionId)} />}
    </div>}
  </div>;
}
