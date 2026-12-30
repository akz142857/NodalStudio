import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useState } from "react";
import { ModalSurface } from "../../design-system/ModalSurface";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { docs } from "../../platform/docs";
import { MoveImpact } from "./MoveImpact";
import { inspectMoves, type Impact } from "./move-impact";
import { errorText } from "./error";
import { isKeyboardComposing } from "../keyboard-composition";
import { Editor } from "./Editor";
import { BatchFailure, isMedia, isText, leaf, topLevelPaths, type Session, type Tab } from "./session";
import { citations } from "./links";
import { checkSources, type Source } from "./sources";

export type Operation = "width" | "move" | "trash" | "saveAs" | "discard" | "compare" | "review";
export interface Task {
  kind: Operation;
  path: string;
  paths?: string[];
  tab?: Tab;
  text?: string;
  sources?: Source[];
}
export function FileDialog({
  task,
  session,
  close,
  review,
  onPartial,
}: {
  onPartial?: (failure: BatchFailure) => void;
  task: Task;
  session: Session;
  close: () => void;
  review: () => Promise<void>;
}) {
  const { t } = useI18n();
  const root = session.root!;
  const { kind, path, tab } = task;
  const trashPaths = kind === "trash" && task.paths && task.paths.length > 0 ? topLevelPaths(task.paths) : [path];
  const isBatchTrash = kind === "trash" && trashPaths.length > 1;
  const [width, setWidth] = useState(String(tab?.contentWidth ?? ""));
  const [compared] = useState(tab?.conflict);
  const [name, rename] = useState(path);
  const [destination, choose] = useState(root.key);
  const [text, edit] = useState(task.text ?? tab?.text ?? "");
  const [error, fail] = useState("");
  const [running, busy] = useState(false);
  const target = session.folders.find((folder) => folder.key === destination) ?? root;
  const hasName = kind === "move" || kind === "saveAs";
  const title = isBatchTrash
    ? t("docs.trashMany", { count: trashPaths.length })
    : t(
        (
          {
            width: "docs.contentWidth",
            move: "docs.move",
            trash: "docs.trash",
            saveAs: "docs.saveAs",
            discard: "docs.discard",
            compare: "docs.compare",
            review: "docs.review",
          } as const
        )[kind],
      );
  const filename = kind === "saveAs" && !isText(name) ? name + ".md" : name;
  const [impact, setImpact] = useState<{ name: string; report: Impact }>();
  const checkLinks = kind === "move" || kind === "trash";
  const report = impact?.name === name ? impact.report : undefined;
  useEffect(() => {
    if (kind !== "move" && kind !== "trash") return;
    const controller = new AbortController();
    const moves = kind === "move" ? [{ path, target: name }] :
      topLevelPaths(task.paths?.length ? task.paths : [path]).map(path => ({ path }));
    const inspect = () => {
      void inspectMoves(session, root, moves, controller.signal).then(report => {
        if (!controller.signal.aborted) setImpact({ name, report });
      }).catch(() => {
        if (!controller.signal.aborted) setImpact({ name, report: { partial: true, incoming: [], outgoing: [], ambiguous: [] } });
      });
    };
    const timer = window.setTimeout(inspect, kind === "move" && path !== name ? 150 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [session, root, name, path, task.paths, kind]);
  const invalid =
    kind === "width"
      ? !!width && (!Number.isSafeInteger(Number(width)) || Number(width) <= 0)
      : hasName && (!leaf(name).trim() || (kind === "move" && name === path));
  const content =
    !task.sources || target.key !== root.key
      ? text
      : citations(
          text,
          task.sources.map((s) => s.path),
          filename,
          task.sources.map((s) => s.line),
        );
  const refs =
    kind === "saveAs" &&
    content.match(/!?\[[^\]\n]*\]\([^)\n]*\)|\[\[.*?\]\]|(?:file:\/\/|\/Users\/|\/home\/|[A-Z]:\\)\S+/g);
  const privateReference =
    task.sources &&
    target.key !== root.key &&
    (/(?:file:\/\/|\/Users\/|\/home\/|[A-Z]:\\)/i.test(content) ||
      task.sources.some(
        (file) => content.includes(leaf(file.path)) || content.includes(encodeURIComponent(leaf(file.path))),
      ));
  async function submit() {
    if (running || invalid || privateReference) return;
    if (kind === "width") {
      session.setContentWidth(tab!, width ? Number(width) : undefined);
      close();
      return;
    }
    busy(true);
    fail("");
    try {
      switch (kind) {
        case "move":
          if (!report) {
            const current = await inspectMoves(session, root, [{ path, target: filename }], new AbortController().signal);
            if (current.partial || current.incoming.length || current.outgoing.length || current.ambiguous.length) {
              setImpact({ name, report: current });
              fail(t("docs.impact.review"));
              return;
            }
          }
          if (session.root !== root) throw new Error("changed");
          await session.manage(path, filename);
          break;
        case "trash":
          if (trashPaths.length > 1) {
            await session.manageBatch(trashPaths.map((item) => ({ path: item })));
          } else {
            await session.manage(trashPaths[0] ?? path);
          }
          break;
        case "discard":
          await session.close(tab!, true);
          break;
        case "review":
          await review();
          break;
        case "compare":
          if (!tab?.conflict || tab.conflict.version !== compared?.version) throw new Error("changed");
          session.edit(tab, text);
          await session.resolve(tab, true);
          if (tab.dirty) throw new Error(tab.error ?? "write");
          break;
        default:
          if (task.sources) await checkSources(session, root, task.sources);
          await docs.copy(root, target, filename, content);
          if (target.key === root.key) await session.open(filename);
          break;
      }
      session.reload();
      close();
    } catch (err) {
      if (err instanceof BatchFailure && onPartial) {
        close();
        onPartial(err);
      } else if (String(err) === "cancel") close();
      else fail(errorText(t, err));
    } finally {
      busy(false);
    }
  }
  const dismiss = () => {
    if (!running) close();
  };
  return (
    <ModalSurface label={title} onDismiss={dismiss}>
      <div className="docs-shade">
        <section
          className={"ds-surface docs-dialog" + (kind === "saveAs" || kind === "compare" ? " docs-organize" : "")}
        >
          <h3 className="docs-row">{title}</h3>
          {kind === "saveAs" && (
            <label>
              {t("docs.target")}
              <select
                disabled={running}
                value={destination}
                onChange={(e) => {
                  fail("");
                  choose(e.target.value);
                }}
              >
                {session.folders.map((f) => (
                  <option key={f.key} value={f.key}>
                    {f.path}
                  </option>
                ))}
              </select>
            </label>
          )}
          {kind === "width" ? (
            <label>
              {t("docs.widthHint")}
              <input
                data-modal-focus
                type="number"
                min="1"
                placeholder={t("docs.autoWidth")}
                value={width}
                onChange={(e) => setWidth(e.target.value)}
                onFocus={(e) => e.currentTarget.select()}
                onKeyDown={(e) => {
                  if (!isKeyboardComposing(e.nativeEvent) && e.key === "Enter") void submit();
                }}
              />
            </label>
          ) : hasName ? (
            <label>
              {t("docs.name")}
              <input
                data-modal-focus
                disabled={running}
                spellCheck={false}
                autoComplete="off"
                value={name}
                onFocus={(e) => {
                  if (!name) return;
                  const start = name.lastIndexOf("/") + 1;
                  const dot = name.lastIndexOf(".");
                  e.target.setSelectionRange(start, dot > start && (isText(name) || isMedia(name)) ? dot : name.length);
                }}
                onChange={(e) => {
                  fail("");
                  rename(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (!isKeyboardComposing(e.nativeEvent) && e.key === "Enter" && kind !== "saveAs") {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
            </label>
          ) : isBatchTrash ? (
            <ul className="docs-batch-list">
              {trashPaths.slice(0, 20).map((item) => (
                <li key={item} title={item}>
                  {item}
                </li>
              ))}
              {trashPaths.length > 20 && <li>+{trashPaths.length - 20}</li>}
            </ul>
          ) : (
            <strong>{path}</strong>
          )}
          {kind === "review" && <p>{t("docs.grant")}</p>}
          {kind === "trash" && (
            <p>{isBatchTrash ? t("docs.trashWarningMany", { count: trashPaths.length }) : t("docs.trashWarning")}</p>
          )}
          {checkLinks && <MoveImpact report={report} />}
          {target.git && hasName && (
            <p>
              {t("docs.git")} {target.git.root}
            </p>
          )}
          {kind === "saveAs" && (
            <>
              <p>{t("docs.export")}</p>
              {privateReference && <p role="alert">{t("docs.privateReference")}</p>}
              <Editor label={title} value={text} onChange={edit} disabled={running} />
              {content !== text && (
                <details>
                  <summary>{t("docs.finalText")}</summary>
                  <pre>{content}</pre>
                </details>
              )}
              {refs && (
                <details>
                  <summary>
                    {t("docs.refs")} ({refs.length})
                  </summary>
                  <pre>{refs.join("\n")}</pre>
                </details>
              )}
            </>
          )}
          {kind === "compare" && (
            <>
              <details><summary>{t("docs.localText")}</summary><pre>{tab?.text}</pre></details>
              <details><summary>{t("docs.diskText")}</summary><pre>{compared?.text}</pre></details>
              <p>{t("docs.mergedText")}</p>
              <Editor label={title} value={text} onChange={edit} original={compared?.text} disabled={running} />
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <footer>
            <Button disabled={running} onClick={dismiss}>
              {t("docs.cancel")}
            </Button>
            <Button
              variant={kind === "trash" || kind === "discard" ? "danger" : "primary"}
              busy={running}
              disabled={invalid || !!privateReference}
              onClick={() => {
                void submit();
              }}
            >
              {kind === "width"
                ? t("settings.save")
                : kind === "compare"
                  ? t("docs.overwrite")
                  : kind === "saveAs"
                    ? t("docs.save")
                    : title}
            </Button>
          </footer>
          {kind !== "trash" && kind !== "discard" && <DialogGrip windowKey={"docs-" + kind} />}
        </section>
      </div>
    </ModalSurface>
  );
}
