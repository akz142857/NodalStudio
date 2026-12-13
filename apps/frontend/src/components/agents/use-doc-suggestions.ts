import { useContext, useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { DocsContext, useDocLinks } from "../docs/handoff";
import { retrieve, type Findings, type SearchProgress } from "../docs/retrieve";
import { isText, leaf } from "../docs/session";
import type { ComposerSuggestionGroup } from "./ComposerSuggestions";
import type { ComposerSuggestion } from "./composer-references";

export function useDocSuggestions(enabled: boolean, repo: string, query: string) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const session = bridge?.session;
  const root = session?.root;
  const explicit = enabled && bridge?.repo === repo && /^docs(?:\/|$)/i.test(query);
  const term = explicit ? query.replace(/^docs\/?/i, "") : query;
  const [results, setResults] = useState<{
    key: string;
    data?: Findings;
    progress?: SearchProgress;
    failed?: boolean;
  }>();
  const search = explicit && !!term && !!root;
  const key = search ? JSON.stringify([root.id, repo, term]) : "";
  const links = useDocLinks(enabled && !!root && !explicit);
  const associated = links.data?.projects.some(([folder, r]) => folder === root?.key && r === repo);
  useEffect(() => {
    if (!key || !root || !session) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void retrieve(session, root, term, controller.signal, (progress) => setResults({ key, progress })).then(
        (data) => {
          if (!controller.signal.aborted) setResults({ key, data });
        },
        () => {
          if (!controller.signal.aborted) setResults({ key, failed: true });
        },
      );
    }, 100);
    return () => {
      clearTimeout(timer);
      controller.abort();
      setResults(undefined);
    };
  }, [key, session, root, term]);
  const groups: ComposerSuggestionGroup[] = [];
  const active = results?.key === key ? results : undefined;
  const items: ComposerSuggestion[] = [];
  if (enabled && bridge?.repo === repo) {
    const full = (path: string): ComposerSuggestion => ({
      id: JSON.stringify(["docs", root?.id, path]),
      label: leaf(path),
      detail: path + " · " + t("docs.full"),
      command: "docs",
      docPath: path,
      rootId: root?.id,
    });
    if (search && active?.data) {
      const { names, matches } = active.data;
      for (const match of matches.slice(0, 6)) {
        if (!match.selection) {
          items.push(full(match.path));
          continue;
        }
        items.push({
          ...full(match.path),
          id: JSON.stringify(["docs", root.id, match.path, match.line]),
          section: match,
          detail: match.path + " · L" + match.line + "–" + match.endLine + " · " + match.text.trim().slice(0, 72),
        });
      }
      for (const path of names) {
        if (items.length >= 8) break;
        if (!items.some((item) => item.docPath === path && !item.section)) items.push(full(path));
      }
    } else if (!search && (explicit || associated)) {
      items.push(
        ...(session?.tabs ?? [])
          .filter((tab) => isText(tab.path) && tab.path.toLowerCase().includes(term))
          .slice(0, 6)
          .map((tab) => full(tab.path)),
      );
    }
    if (items.length) groups.push({ kind: "command", label: t("docs.title"), items });
    else if (explicit && (!root || !term))
      groups.push({
        kind: "command",
        label: t("docs.title"),
        items: [{ id: "open-docs", label: t("docs.openInDocs"), command: "docs" }],
      });
  }
  const status = !search
    ? undefined
    : active?.failed
      ? t("docs.searchChanged")
      : !active?.data
        ? t(
            active?.progress === "indexing"
              ? "docs.indexing"
              : active?.progress === "verifying"
                ? "docs.verifying"
                : "docs.looking",
          )
        : active.data.partial
          ? t("docs.partial")
          : !items.length
            ? t("docs.unsupported")
            : undefined;
  return { groups, explicit, status };
}
