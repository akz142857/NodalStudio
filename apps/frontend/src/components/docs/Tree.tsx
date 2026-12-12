import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { docs, type Entry, type Root, type Results } from "../../platform/docs";
import { ActionIcon } from "../ActionIcon";
import { CodeFileIcon } from "../code-view/CodeFileIcon";
import { leaf } from "./session";
import { errorText } from "./error";

interface TreeProps {
  root: Root;
  path: string;
  revision: number;
  selected: string[];
  active?: string;
  depth?: number;
  choose: (path: string, multi: boolean) => void;
  menu: (event: React.MouseEvent<HTMLElement>, entry: Entry) => void;
}
export function Tree(props: TreeProps) {
  const { root, path, revision, depth = 0 } = props;
  const [entries, set] = useState<Entry[]>([]);
  const [error, fail] = useState("");
  const [expanded, toggle] = useState<string[]>([]);
  const { t } = useI18n();
  useEffect(() => {
    let live = true;
    void docs.list(root, path).then(
      (data) => {
        if (live) {
          set(data);
          fail("");
        }
      },
      (err) => {
        if (live) fail(String(err));
      },
    );
    return () => {
      live = false;
    };
  }, [root, path, revision]);
  return (
    <>
      {error && <p role="alert">{errorText(t, error)}</p>}
      {entries.map((entry) => {
        const open = expanded.includes(entry.path);
        const selected = props.selected.includes(entry.path);
        return (
          <div key={entry.path}>
            <button
              className="docs-tree-item"
              aria-expanded={entry.folder ? open : undefined}
              aria-pressed={entry.folder ? undefined : selected}
              aria-current={props.active === entry.path ? "page" : undefined}
              style={{ paddingInlineStart: 10 + depth * 16 }}
              title={entry.path}
              onContextMenu={(e) => props.menu(e, entry)}
              onClick={(e) =>
                entry.folder
                  ? toggle(open ? expanded.filter((p) => p !== entry.path) : [...expanded, entry.path])
                  : props.choose(entry.path, e.metaKey || e.ctrlKey)
              }
            >
              {entry.folder ? (
                <>
                  <ActionIcon name={open ? "chevronDown" : "chevronRight"} />
                  <ActionIcon name={open ? "folderOpen" : "folder"} />
                </>
              ) : (
                <>
                  <i />
                  <CodeFileIcon path={entry.path} />
                </>
              )}
              <span>{leaf(entry.path)}</span>
            </button>
            {open && <Tree {...props} depth={depth + 1} path={entry.path} />}
          </div>
        );
      })}
    </>
  );
}
export function Matches({
  root,
  term,
  byName,
  open,
}: {
  root: Root;
  term: string;
  byName: boolean;
  open: (path: string, line?: number) => void;
}) {
  const { t } = useI18n();
  const [results, set] = useState<Results>();
  const [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    const request = crypto.randomUUID();
    const timeout = window.setTimeout(() => {
      void docs.search(root, request, term, byName).then(
        (data) => {
          if (live && data) set(data);
        },
        (err) => {
          if (live) fail(String(err));
        },
      );
    }, 160);
    return () => {
      live = false;
      window.clearTimeout(timeout);
      void docs.search(root, request, null, byName).catch(() => null);
    };
  }, [root, term, byName]);
  if (error) return <p role="alert">{errorText(t, error)}</p>;
  if (!results) return <p>{t("docs.loading")}</p>;
  return (
    <>
      {results.partial && <p>{t("docs.partial")}</p>}
      {!results.hits.length && <p>{t("docs.empty")}</p>}
      {results.hits.map((hit) => (
        <button className="docs-hit" key={hit.path + ":" + hit.line} onClick={() => open(hit.path, hit.line)}>
          <strong>
            {hit.path}
            {hit.line ? " · " + hit.line : ""}
          </strong>
          {hit.snippet && <span>{hit.snippet}</span>}
        </button>
      ))}
    </>
  );
}
