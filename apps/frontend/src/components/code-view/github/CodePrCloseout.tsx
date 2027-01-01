import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { DialogGrip } from "../../../design-system/DialogGrip";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import { useOptionalQueryClient } from "../../../lib/github-sync";
import { prCloseout, type CloseoutAction, type CloseoutPreview, type CloseoutTarget } from "../../../platform/pr-closeout";
import { archiveCandidate, archiveMergedTask, type ArchiveCandidate } from "./pr-closeout-archive";
import "./pr-closeout.css";

interface Props extends CloseoutTarget {
  primaryPath?: string;
  inPrimary: boolean;
  unavailable: boolean;
  offline: boolean;
  busy: boolean;
  pendingEdits: boolean;
  onReturn?: () => void;
  onRefresh: () => void;
}

type Action = CloseoutAction | "archive";

function failure(error: unknown) {
  const message = String(error);
  if (message.includes("closeout_changed")) return "changed";
  if (message.includes("closeout_remote")) return "remoteMismatch";
  if (message.includes("closeout_base")) return "missingBase";
  if (message.includes("closeout_unknown")) return "unknown";
  if (message.includes("closeout_git")) return "gitFailed";
  if (message.includes("unauthenticated") || message.includes("forbidden")) return "auth";
  return "unverified";
}

export function CodePrCloseout(props: Props) {
  const { t } = useI18n();
  const client = useOptionalQueryClient();
  const { primaryPath, item, remote, projectId, accountId, repoKey, inPrimary, unavailable, offline, busy, pendingEdits } = props;
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<CloseoutPreview>();
  const [archive, setArchive] = useState<ArchiveCandidate>();
  const [archiveError, setArchiveError] = useState(false);
  const [error, setError] = useState<ReturnType<typeof failure>>();
  const [result, setResult] = useState<string>();
  const [confirm, setConfirm] = useState<Action>();
  const [waiting, setWaiting] = useState(false);
  const running = useRef(false);
  const [writing, setWriting] = useState(false);
  const generation = useRef(0);
  const confirmRegion = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Keep the confirmation visible in a short window. Enter must never
    // activate a destructive action merely because the initiating button hid.
    if (confirm) confirmRegion.current?.querySelector("button")?.focus();
  }, [confirm]);
  useLayoutEffect(() => () => { generation.current++; }, [
    projectId, accountId, repoKey, item.host, item.owner, item.repo, item.number, item.headSha,
    item.headRef, item.baseRef, remote, inPrimary, offline, unavailable,
  ]);
  const blocked = unavailable ? "unavailable" : offline ? "offline" : !inPrimary ? "primary"
    : pendingEdits ? "unsaved" : busy ? "busy" : undefined;

  async function run(action?: Action) {
    if (running.current || blocked || !primaryPath || (action && !preview)) return;
    const version = generation.current;
    const valid = () => version === generation.current;
    running.current = true;
    setWaiting(true);
    setWriting(!!action);
    setError(undefined);
    setConfirm(undefined);
    setResult(undefined);
    setPreview(undefined);
    setArchive(undefined);
    setArchiveError(false);
    try {
      if (action && preview) {
        if (action === "archive") {
          const fresh = await prCloseout(props);
          if (!fresh || !archive || fresh.mergeSha !== preview.mergeSha || fresh.account !== preview.account || !valid()) {
            throw new Error("closeout_changed");
          }
          await archiveMergedTask(props, primaryPath, archive, fresh.mergeSha, valid);
          void client?.invalidateQueries({ queryKey: ["agent-task-archive", repoKey] });
        } else {
          await prCloseout(props, { action, expected: preview, confirmRemoteRef: action === "remote" ? item.headRef! : undefined });
        }
        if (!valid()) return;
        setResult(description(action));
      }
      const next = await prCloseout(props);
      if (!valid()) return;
      if (!next) throw new Error("closeout_unverified");
      setPreview(next);
      try {
        const candidate = await archiveCandidate(props, primaryPath);
        if (valid()) setArchive(candidate);
      } catch {
        if (valid()) setArchiveError(true);
      }
    } catch (cause) {
      if (valid()) setError(failure(cause));
    } finally {
      if (valid()) {
        running.current = false;
        setWriting(false);
        setWaiting(false);
        if (action && action !== "archive") props.onRefresh();
      }
    }
  }

  function dismiss() {
    if (writing) return;
    generation.current++;
    running.current = false;
    setWaiting(false);
    setPreview(undefined);
    setError(undefined);
    setResult(undefined);
    setOpen(false);
    setConfirm(undefined);
  }

  const title = t("codeCloseout.title");
  const topic = item.headRef ?? "";
  const base = item.baseRef ?? "";
  const description = (action: Action) => t(`codeCloseout.action.${action}`, {
    topic, base, remote, path: preview?.worktreePath ?? "", task: archive?.title ?? "",
  });
  return <>
    <Button size="small" onClick={() => { setOpen(true); void run(); }}>{title}</Button>
    {open && <ModalSurface label={title} onDismiss={dismiss}>
      <div className="code-pr-closeout ds-surface">
        <header>
          <h2>{title} · #{item.number}</h2>
          {!blocked && <Button size="small" disabled={waiting} onClick={() => void run()}>{t("codeReview.round.refresh")}</Button>}
          <Button data-modal-focus size="small" variant="ghost" disabled={writing} onClick={dismiss}>{t("codeReview.editor.close")}</Button>
        </header>
        <div className="code-pr-closeout-body">
          <p>{item.owner}/{item.repo} · {topic} → {base}</p>
          {result && <p role="status">{t("codeCloseout.completed", { action: result })}</p>}
          {blocked && <p role="status">{t(`codeCloseout.${blocked}`)}</p>}
          {blocked === "primary" && props.onReturn && <Button onClick={props.onReturn}>{t("codeCloseout.return")}</Button>}
          {waiting && <p role="status">{t("codeCloseout.waiting")}</p>}
          {error && <p role="alert">{t(`codeCloseout.${error}`)}</p>}
          {!blocked && preview && !waiting && <>
            <p>{t("codeCloseout.proof", { merge: preview.mergeSha.slice(0, 10), head: item.headSha!.slice(0, 10) })}</p>
            <p>{preview.currentBranch} · {preview.currentHead.slice(0, 10)} → {remote}/{base} · {preview.remoteBase.slice(0, 10)}</p>
            <ul>
              {(["sync", "worktree", "local", "remote", "archive"] as const).map(action => {
                if (action === "archive" && !archive) return null;
                const availability = action === "archive" ? archive?.archived ? "done" : "ready" : preview[action];
                const operation = availability === "repair" ? "repair" : action;
                return <li key={action}>
                  <div>
                    <strong>{t(`codeCloseout.label.${action}`)}</strong>
                    {action === "worktree" && preview.worktreePath && <small>{preview.worktreePath}</small>}
                    {action === "archive" && <small>{archive?.title}</small>}
                    {action === "sync" && <small>{base} · {preview.localBase.slice(0, 10)} → {preview.remoteBase.slice(0, 10)}</small>}
                    {action === "local" && <small>{topic} {preview.localHead?.slice(0, 10)}</small>}
                    {action === "remote" && <small>{remote}/{topic} {preview.remoteHead?.slice(0, 10)}</small>}
                  </div>
                  {availability === "ready" || availability === "repair"
                    ? <Button size="small" disabled={!!confirm} onClick={() => setConfirm(operation)}>{t(`codeCloseout.button.${operation}`)}</Button>
                    : <span>{t(`codeCloseout.${availability}`)}</span>}
                </li>;
              })}
            </ul>
            {archiveError && <p role="alert">{t("codeCloseout.archiveError")}</p>}
            {confirm && <div className="code-pr-closeout-confirm" ref={confirmRegion}>
              <p>{description(confirm)}</p>
              <Button size="small" onClick={() => setConfirm(undefined)}>{t("codeReview.cancel")}</Button>
              <Button size="small" variant={["sync", "archive", "repair"].includes(confirm) ? "primary" : "danger"}
                onClick={() => void run(confirm)}>{t(`codeCloseout.confirm.${confirm}`)}</Button>
            </div>}
          </>}
        </div>
        <DialogGrip windowKey="pr-closeout" minWidth={420} />
      </div>
    </ModalSurface>}
  </>;
}
