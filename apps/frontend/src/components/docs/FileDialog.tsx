import { useState } from "react";
import { ModalSurface } from "../../design-system/ModalSurface";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { docs } from "../../platform/docs";
import { errorText } from "./error";
import { Editor } from "./Editor";
import { isText, type Session, type Tab } from "./session";
import { citations } from "./links";

export type Operation = "new" | "folder" | "move" | "trash" | "saveAs" | "discard" | "compare" | "review";
export interface Task {
  kind: Operation;
  path: string;
  tab?: Tab;
  text?: string;
  sources?: string[];
}
export function FileDialog({
  task,
  session,
  close,
  review,
}: {
  task: Task;
  session: Session;
  close: () => void;
  review: () => Promise<void>;
}) {
  const { t } = useI18n();
  const root = session.root!;
  const { kind, path, tab } = task;
  const [name, rename] = useState(path);
  const [destination, choose] = useState(root.key);
  const [text, edit] = useState(task.text ?? tab?.text ?? "");
  const [error, fail] = useState("");
  const [running, busy] = useState(false);
  const target = session.folders.find((folder) => folder.key === destination) ?? root;
  const hasName = ["new", "folder", "move", "saveAs"].includes(kind);
  const title = t(
    (
      {
        new: "docs.new",
        folder: "docs.folder",
        move: "docs.move",
        trash: "docs.trash",
        saveAs: "docs.saveAs",
        discard: "docs.discard",
        compare: "docs.compare",
        review: "docs.review",
      } as const
    )[kind],
  );
  const filename = (kind === "new" || kind === "saveAs") && !isText(name) ? name + ".md" : name;
  const content = task.sources ? citations(text, task.sources, filename) : text;
  const refs = content.match(/!?\[[^\]\n]*\]\([^)\n]*\)|\[\[.*?\]\]|(?:file:\/\/|\/Users\/|\/home\/|[A-Z]:\\)\S+/g);
  async function submit() {
    if (running) return;
    busy(true);
    fail("");
    try {
      switch (kind) {
        case "move":
          await session.manage(path, filename);
          break;
        case "trash":
          await session.manage(path);
          break;
        case "discard":
          await session.close(tab!, true);
          break;
        case "review":
          await review();
          break;
        case "compare":
          if (!tab?.conflict) throw new Error("changed");
          session.edit(tab, text);
          await session.resolve(tab, true);
          if (tab.dirty) throw new Error(tab.error ?? "write");
          break;
        case "folder":
          await docs.mkdir(root, filename);
          break;
        default:
          if (!name.trim()) throw new Error("invalid");
          await docs.copy(root, target, filename, content);
          if (target.key === root.key) await session.open(filename);
          break;
      }
      session.reload();
      close();
    } catch (err) {
      if (String(err) === "cancel") close();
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
          <h3>{title}</h3>
          {kind === "saveAs" && (
            <label>
              {t("docs.target")}
              <select value={destination} onChange={(e) => choose(e.target.value)}>
                {session.folders.map((f) => (
                  <option key={f.key} value={f.key}>
                    {f.path}
                  </option>
                ))}
              </select>
            </label>
          )}
          {hasName ? (
            <label>
              {t("docs.name")}
              <input
                data-modal-focus
                value={name}
                onFocus={(e) => e.target.select()}
                onChange={(e) => rename(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    !e.nativeEvent.isComposing &&
                    e.nativeEvent.keyCode !== 229 &&
                    e.key === "Enter" &&
                    kind !== "saveAs"
                  ) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
            </label>
          ) : (
            <strong>{path}</strong>
          )}
          {kind === "review" && <p>{t("docs.grant")}</p>}
          {kind === "trash" && <p>{t("docs.trashWarning")}</p>}
          {(kind === "move" || kind === "trash") && <p>{t("docs.linksWarning")}</p>}
          {target.git && hasName && (
            <p>
              {t("docs.git")} {target.git.root}
            </p>
          )}
          {kind === "saveAs" && (
            <>
              <p>{t("docs.export")}</p>
              <Editor label={title} value={text} onChange={edit} disabled={running} />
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
              <p>{t("docs.diff")}</p>
              <Editor label={title} value={text} onChange={edit} original={tab?.conflict?.text} disabled={running} />
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <footer>
            <Button disabled={running} onClick={dismiss}>
              {t("docs.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={running || (hasName && !name.trim())}
              onClick={() => {
                void submit();
              }}
            >
              {kind === "compare" ? t("docs.overwrite") : kind === "saveAs" ? t("docs.save") : title}
            </Button>
          </footer>
        </section>
      </div>
    </ModalSurface>
  );
}
