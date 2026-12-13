import { useEffect, useState } from "react";
import { ModalSurface } from "../../design-system/ModalSurface";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { docs, type Root } from "../../platform/docs";
import { errorText } from "./error";
import { ActionIcon } from "../ActionIcon";
import { isKeyboardComposing } from "../keyboard-composition";
import { Editor } from "./Editor";
import { isMedia, isText, leaf, type Session, type Tab } from "./session";
import { citations } from "./links";
import type { Source } from "./sources";

export type Operation = "new" | "folder" | "move" | "trash" | "saveAs" | "discard" | "compare" | "review";
export interface Task {
  kind: Operation;
  path: string;
  tab?: Tab;
  text?: string;
  sources?: Source[];
}
function LinkWarning({ root, path }: { root: Root; path: string }) {
  const { t } = useI18n();
  const [related, setRelated] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    const request = crypto.randomUUID();
    const term = leaf(path).replace(/\.(md|markdown)$/i, "");
    void docs
      .search(root, request, term, false)
      .then((result) => {
        if (!live || !result) return;
        const paths = result.hits
          .filter((hit) => hit.path !== path && /\[\[|\]\(/.test(hit.snippet ?? ""))
          .map((hit) => hit.path);
        setRelated([...new Set(paths)]);
      })
      .catch(() => {
        // The general warning also covers unavailable and partial search results.
      });
    return () => {
      live = false;
      void docs.search(root, request, null, false).catch(() => {});
    };
  }, [root, path]);
  return (
    <>
      <p>{t("docs.linksWarning")}</p>
      {related.length > 0 && (
        <details>
          <summary>
            {t("docs.relatedLinks")} ({related.length})
          </summary>
          <pre>{related.join("\n")}</pre>
        </details>
      )}
    </>
  );
}
export function FileDialog({
  task,
  session,
  close,
  review,
  onCreated,
}: {
  onCreated?: () => void;
  task: Task;
  session: Session;
  close: () => void;
  review: () => Promise<void>;
}) {
  const { t } = useI18n();
  const root = session.root!;
  const { kind, path, tab } = task;
  const [compared] = useState(tab?.conflict);
  const creating = kind === "new" || kind === "folder";
  const prefix = creating && path.endsWith("/") ? path : "";
  const [name, rename] = useState(prefix ? "" : path);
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
  const relative = prefix + (creating ? name.trim() : name);
  const filename = (kind === "new" || kind === "saveAs") && !isText(relative) ? relative + ".md" : relative;
  const invalid = hasName && (!leaf(relative).trim() || (kind === "move" && relative === path));
  const content = !task.sources
    ? text
    : target.key === root.key
      ? citations(
          text,
          task.sources.map((s) => s.path),
          filename,
        )
      : text.replace(/\[S(\d+)\](?!\()/g, (original: string, index: string) => {
          const ref = task.sources?.[Number(index) - 1];
          return ref ? leaf(ref.path) : original;
        });
  const refs = content.match(/!?\[[^\]\n]*\]\([^)\n]*\)|\[\[.*?\]\]|(?:file:\/\/|\/Users\/|\/home\/|[A-Z]:\\)\S+/g);
  async function submit() {
    if (running || invalid) return;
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
          if (!tab?.conflict || tab.conflict.version !== compared?.version) throw new Error("changed");
          session.edit(tab, text);
          await session.resolve(tab, true);
          if (tab.dirty) throw new Error(tab.error ?? "write");
          break;
        case "folder":
          await docs.mkdir(root, filename);
          break;
        default:
          for (const source of task.sources ?? []) {
            const current = session.tabs.find((t) => t.path === source.path);
            if (
              source.version !== (await docs.read(root, source.path)).version ||
              (current?.revision ?? 0) !== source.revision
            )
              throw new Error("changed");
          }
          await docs.copy(root, target, filename, content);
          if (target.key === root.key) await session.open(filename);
          break;
      }
      session.reload();
      close();
      if (kind === "new") onCreated?.();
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
          <h3 className="docs-row">
            {creating && <ActionIcon name={kind === "folder" ? "folderAdd" : "documentAdd"} />}
            {title}
          </h3>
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
          {hasName ? (
            <label>
              {t(kind === "new" ? "docs.documentName" : kind === "folder" ? "docs.folderName" : "docs.name")}
              <input
                data-modal-focus
                disabled={running}
                spellCheck={false}
                autoComplete="off"
                placeholder={kind === "new" ? t("docs.untitled") : undefined}
                value={name}
                onFocus={(e) => {
                  if (kind === "folder" || !name) return;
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
          ) : (
            <strong>{path}</strong>
          )}
          {creating && (
            <p className="docs-location">
              <ActionIcon name="folder" />
              <span>
                {t("docs.location")} · {root.path.replace(/[\\/]$/, "")}/{invalid ? prefix : filename}
              </span>
            </p>
          )}
          {kind === "review" && <p>{t("docs.grant")}</p>}
          {kind === "trash" && <p>{t("docs.trashWarning")}</p>}
          {(kind === "move" || kind === "trash") && <LinkWarning root={root} path={path} />}
          {target.git && hasName && (
            <p>
              {t("docs.git")} {target.git.root}
            </p>
          )}
          {kind === "saveAs" && (
            <>
              <p>{t("docs.export")}</p>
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
              <p>{t("docs.diff")}</p>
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
              disabled={invalid}
              onClick={() => {
                void submit();
              }}
            >
              {creating
                ? t("docs.create")
                : kind === "compare"
                  ? t("docs.overwrite")
                  : kind === "saveAs"
                    ? t("docs.save")
                    : title}
            </Button>
          </footer>
        </section>
      </div>
    </ModalSurface>
  );
}
