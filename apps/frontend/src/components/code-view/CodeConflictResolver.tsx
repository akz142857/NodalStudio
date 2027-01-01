import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { CodeConflictApi } from "../../platform/code-review";
import "./code-conflict.css";

interface Props {
  projectId: string;
  path: string;
  api: CodeConflictApi;
  indexRevision?: string;
  pendingEdits: boolean;
  busy: boolean;
  onPendingChange?(this: void, pending: boolean): void;
  onClose(this: void): void;
  onResolved(this: void): void;
}

type Block = { from: number; to: number; ours: string; theirs: string };
const maxResolutionBytes = 256 * 1024;

// Parse the current editor contents on each change. Preserve all bytes outside
// the selected range, including manual fixes made before opening this dialog.
function parseBlocks(text: string) {
  const blocks: Block[] = [];
  const markers = /^[ \t\uFEFF]*(?:(<<<<<<<|\|{7}|>>>>>>>)(?:[ \t].*)?|(=======)[ \t]*)(?:\n|$)/gm;
  let start: RegExpExecArray | undefined;
  let base: RegExpExecArray | undefined;
  let divider: RegExpExecArray | undefined;
  let malformed = false;
  for (const match of text.matchAll(markers)) {
    const token = (match[1] ?? match[2])[0];
    if (!start && token === "<") start = match;
    else if (start && !base && !divider && token === "|") base = match;
    else if (start && !divider && token === "=") divider = match;
    else if (start && divider && token === ">") {
      blocks.push({
        from: start.index, to: match.index + match[0].length,
        ours: text.slice(start.index + start[0].length, (base ?? divider).index),
        theirs: text.slice(divider.index + divider[0].length, match.index),
      });
      start = base = divider = undefined;
    } else malformed = true;
  }
  return { blocks, malformed: malformed || Boolean(start) };
}

function errorKey(reason: unknown) {
  switch (reason instanceof Error ? reason.message : String(reason)) {
    case "codeReviewStale": return "codeReview.gitReview.stale";
    case "codeReviewIndexLocked": return "codeReview.gitReview.locked";
    case "codeReviewIndexUnsupported": return "codeConflict.unsupported";
    case "codeConflictMarkers": return "codeConflict.markers";
    case "codeConflictRecovery": return "codeConflict.recovery";
    default: return "codeConflict.failed";
  }
}

export function CodeConflictResolver({ api, projectId, path, indexRevision, busy, pendingEdits, onClose, onResolved, onPendingChange }: Props) {
  const { t } = useI18n();
  const session = useId();
  const source = useQuery({
    queryKey: ["code-conflict", projectId, path, session],
    queryFn: () => api.read(projectId, path),
    retry: false, staleTime: Infinity, gcTime: 0, networkMode: "always",
    refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const file = source.data;
  const [draft, setDraft] = useState<string>();
  const [undo, setUndo] = useState<string>();
  const [position, setPosition] = useState(0);
  const [version, setVersion] = useState<"chunk" | "base" | "ours" | "theirs" | "working">("chunk");
  const [preview, setPreview] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<ReturnType<typeof errorKey>>();
  const pending = useRef(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const text = draft ?? file?.working ?? "";
  const dirty = draft !== undefined && draft !== file?.working;
  useLayoutEffect(() => { onPendingChange?.(dirty || saving); }, [dirty, saving, onPendingChange]);
  const tooLarge = text.length > maxResolutionBytes || (text.length * 3 > maxResolutionBytes
    && new TextEncoder().encode(text).length > maxResolutionBytes);
  const { blocks, malformed } = useMemo(() => parseBlocks(tooLarge ? "" : text), [text, tooLarge]);
  const selected = Math.max(0, Math.min(position, blocks.length - 1));
  const current = blocks[selected];
  const blocked = pendingEdits ? "codeReview.round.unsaved"
    : file && file.indexRevision !== indexRevision ? "codeReview.gitReview.stale"
    : busy ? "codeConflict.busy"
    : failure === "codeConflict.recovery" || failure === "codeReview.gitReview.stale" ? failure
    : tooLarge ? "codeConflict.limit" : malformed ? "codeConflict.markers" : undefined;
  const close = () => {
    if (pending.current) return;
    if (discard) setDiscard(false);
    else if (dirty) setDiscard(true);
    else onClose();
  };
  const move = (step: number) => {
    const next = (selected + step + blocks.length) % blocks.length;
    setPosition(next);
    editor.current?.focus();
    editor.current?.setSelectionRange(blocks[next].from, blocks[next].to);
  };
  const choose = (replacement: string) => {
    setUndo(text);
    setDraft(text.slice(0, current.from) + replacement + text.slice(current.to));
    setPosition(selected);
  };
  const apply = async () => {
    if (!preview || pending.current || !file || blocked || current) return;
    pending.current = true;
    setSaving(true);
    setFailure(undefined);
    try {
      await api.resolve(projectId, path, { version: file.version, indexRevision: file.indexRevision, text });
      onResolved();
    } catch (error) {
      setFailure(errorKey(error));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  const title = t("codeConflict.title");
  return <ModalSurface label={title} onDismiss={close}>
    <div className="code-conflict ds-surface">
      <header>
        <h2>{title}</h2>
        <strong dir="auto" title={path}>{path}</strong>
        <Button size="small" variant="ghost" data-modal-focus disabled={saving} onClick={close}>
          {t(discard ? "codeReview.cancel" : "codeReview.editor.close")}
        </Button>
      </header>
      {discard ? <div className="code-conflict-bar">
        <p role="alert">{t("codeConflict.discard")}</p>
        <Button variant="danger" onClick={onClose}>{t("codeReview.edit.discard")}</Button>
      </div> : source.isPending ? <p role="status">{t("navigation.loadingWorkspace")}</p>
        : !file || source.isError ? <p role="alert">{t(errorKey(source.error))}</p>
          : <>
            {!preview && <div className="code-conflict-bar">
              <select className="ds-select" aria-label={t("codeConflict.inspect")}
                value={version} onChange={event => setVersion(event.target.value as typeof version)}>
                {(["chunk", "base", "ours", "theirs", "working"] as const).map(value =>
                  <option key={value} value={value}>{t(`codeConflict.${value}`)}</option>)}
              </select>
              {version === "chunk" && current && <>
                <span role="status">{t("codeConflict.position", { index: selected + 1, total: blocks.length })}</span>
                {blocks.length > 1 && <>
                  <Button size="small" onClick={() => move(-1)}>{t("codeConflict.previous")}</Button>
                  <Button size="small" onClick={() => move(1)}>{t("codeConflict.next")}</Button>
                </>}
                {!malformed && <Button size="small" onClick={() => choose(current.ours + current.theirs)}>{t("codeConflict.both")}</Button>}
              </>}
              {undo !== undefined && <Button size="small" onClick={() => { setDraft(undo); setUndo(undefined); }}>
                {t("codeConflict.undo")}
              </Button>}
            </div>}
            {!preview && version !== "chunk" && <pre className="code-conflict-reference">{file[version]}</pre>}
            {!preview && version === "chunk" && current && !malformed && <div className="code-conflict-sides">
              {(["ours", "theirs"] as const).map(side => <section key={side}>
                <div className="code-conflict-bar">
                  <strong>{t(`codeConflict.${side}`)}</strong>
                  <Button size="small" onClick={() => choose(current[side])}>
                    {t(side === "ours" ? "codeConflict.useOurs" : "codeConflict.useTheirs")}
                  </Button>
                </div>
                <pre>{current[side] || t("codeConflict.empty")}</pre>
              </section>)}
            </div>}
            <label htmlFor={session}>{t(preview ? "codeConflict.preview" : "codeConflict.result")}</label>
            <textarea id={session} ref={editor} value={text} readOnly={preview} spellCheck={false} autoCapitalize="off"
              autoCorrect="off" wrap="off" onChange={event => { setUndo(undefined); setDraft(event.target.value); }} />
            {blocked || failure ? <p role="alert">{t((blocked ?? failure)!)}</p> : null}
            <footer>
              <p>{preview ? t("codeConflict.confirm") : blocked ? null : current
                ? t("codeConflict.remaining", { count: blocks.length }) : t("codeConflict.ready")}</p>
              {preview ? <>
                <Button disabled={saving} onClick={() => { setPreview(false); }}>{t("codeConflict.edit")}</Button>
                <Button variant="primary" busy={saving} disabled={Boolean(blocked)} onClick={() => void apply()}>
                  {t("codeConflict.apply")}
                </Button>
              </> : <Button variant="primary" disabled={Boolean(blocked || current)} onClick={() => setPreview(true)}>
                {t("codeConflict.preview")}
              </Button>}
            </footer>
          </>}
      <DialogGrip windowKey="code-conflict" minWidth={520} />
    </div>
  </ModalSurface>;
}
