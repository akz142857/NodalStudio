import { DialogGrip } from "../../design-system/DialogGrip";
import { useContext, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { docs, type Root } from "../../platform/docs";
import { ActionIcon } from "../ActionIcon";
import { DocsQuickOpen } from "./Tree";
import { Organize } from "./Organize";
import { errorText } from "./error";
import { DocsContext, type DocUpdate } from "./handoff";
import { RelatedDocuments } from "./RelatedDocuments";
import { sections } from "./retrieve";
import type { Session } from "./session";
import { checkSources, type Source } from "./sources";

interface Props {
  input: DocUpdate;
  session: Session;
  root: Root;
  close: () => void;
  saveAs: (text: string) => void;
}

export function UpdateDocument({ input, session, root, close, saveAs }: Props) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const [file, setFile] = useState<Source>();
  const [target, select] = useState<Source>();
  const [review, setReview] = useState(false);
  const [error, fail] = useState("");
  const [loading, busy] = useState(false);
  const [text, edit] = useState(input.evidence || !input.text.includes("\n") ? input.text : "");
  const pending = useRef(0);
  const [parts, setParts] = useState<Source[]>([]);
  const evidence = input.evidence;
  const [related, find] = useState(!!input.findRelated);

  async function choose(path: string, match?: Source) {
    const token = ++pending.current;
    busy(true);
    fail("");
    try {
      const disk = await docs.read(root, path);
      if (pending.current !== token) return;
      const tab = session.tabs.find((item) => item.path === path);
      if (session.busy || tab?.dirty || tab?.saving || tab?.conflict || tab?.error) throw new Error("pending");
      if (session.root !== root || (tab && (tab.version !== disk.version || tab.text !== disk.text)))
        throw new Error("changed");
      const source = { ...disk, path, revision: tab?.revision ?? 0 };
      if (match && (match.revision !== source.revision || match.version !== source.version))
        throw new Error("changed");
      setFile(source);
      const choices = sections(source, []).map((part) => {
        // Leave the separator before the next heading and the final newline on disk.
        const text = part.text.replace(/\n+$/, "");
        return {
          ...part,
          text,
          endLine: part.line + text.split("\n").length - 1,
          range: { from: part.range.from, to: part.range.from + text.length },
        };
      });
      setParts(choices);
      if (match)
        select(
          choices.find(
            (item) => item.range.from === match.range?.from && item.text === match.text.replace(/\n+$/, ""),
          ),
        );
    } catch (err) {
      if (pending.current === token) fail(errorText(t, err));
    } finally {
      if (pending.current === token) busy(false);
    }
  }

  async function check() {
    if (!target || session.busy) throw new Error("changed");
    if (evidence) {
      if (bridge?.repo !== evidence.repo) throw new Error("changedEvidence");
      await evidence.check();
    }
    await checkSources(session, root, [target]);
    const tab = session.tabs.find((item) => item.path === target.path);
    if (session.busy || tab?.dirty || tab?.saving || tab?.error) throw new Error("pending");
  }

  if (review && target)
    return (
      <Organize
        session={session}
        root={root}
        close={close}
        saveAs={saveAs}
        intent="update"
        initial={[]}
        target={target}
        update={{
          text,
          summary: evidence?.summary,
          check,
          returnToTask: input.returnToTask,
          back: () => setReview(false),
        }}
      />
    );
  if (!file && !loading && !error && related && evidence && input.findRelated && bridge?.repo === evidence.repo)
    return (
      <RelatedDocuments
        session={session}
        root={root}
        evidence={evidence}
        query={input.findRelated}
        choose={(match) => void choose(match.path, match)}
        manual={() => find(false)}
        close={close}
      />
    );
  if (!file && !loading && !error)
    return (
      <DocsQuickOpen
        root={root}
        initialMode="files"
        destination
        opened={session.tabs}
        open={(path) => void choose(path)}
        dismiss={close}
      />
    );
  const title = t("docs.updateExisting");
  return (
    <ModalSurface label={title} onDismiss={close}>
      <div className="docs-shade">
        <section className="ds-surface docs-dialog docs-organize">
          <h3 className="docs-row">
            <ActionIcon name="edit" />
            {title}
          </h3>
          <div className="docs-scroll">
            {loading && <p role="status">{t("business.loading")}</p>}
            {file && (
              <>
                <label>
                  {t("docs.excerpt")}
                  <textarea
                    value={input.text}
                    readOnly
                    onSelect={(event) => {
                      const { selectionStart, selectionEnd, value } = event.currentTarget;
                      if (!evidence && selectionEnd > selectionStart)
                        edit(value.slice(selectionStart, selectionEnd));
                    }}
                  />
                </label>
                <p>{evidence?.summary ?? t("docs.replyWarning")}</p>
                {!evidence && text && <pre>{text}</pre>}
                <strong>{file.path}</strong>
                <label>
                  {t("docs.section")}
                  <select
                    value={target ? parts.indexOf(target) : -1}
                    onChange={(event) => select(parts[Number(event.target.value)])}
                  >
                    <option value="-1">{target && !parts.includes(target) ? t("docs.selection") : "—"}</option>
                    {parts.map((part, index) => (
                      <option key={part.line} value={index}>
                        L{part.line} · {part.text.trimStart().split("\n", 1)[0].slice(0, 90)}
                      </option>
                    ))}
                  </select>
                </label>
                <textarea
                  aria-label={t("docs.target")}
                  readOnly
                  rows={9}
                  value={file.text}
                  onSelect={(event) => {
                    const { selectionStart: from, selectionEnd: to } = event.currentTarget;
                    if (to <= from) return;
                    const text = file.text.slice(from, to);
                    const line = file.text.slice(0, from).split("\n").length;
                    select({
                      ...file,
                      text,
                      selection: true,
                      range: { from, to },
                      line,
                      endLine: line + text.split("\n").length - 1,
                    });
                  }}
                />
                {target && <pre>{target.text}</pre>}
              </>
            )}
          </div>
          {error && <p role="alert">{error}</p>}
          <footer>
            <Button onClick={close}>{t("docs.cancel")}</Button>
            <Button
              disabled={loading}
              onClick={() => {
                setFile(undefined);
                select(undefined);
                fail("");
              }}
            >
              {t("business.back")}
            </Button>
            <Button
              variant="primary"
              disabled={!text.trim() || !target?.text.trim()}
              onClick={() => setReview(true)}
            >
              {t("docs.reviewUpdate")}
            </Button>
          </footer>
          <DialogGrip windowKey="docs-update" />
        </section>
      </div>
    </ModalSurface>
  );
}
