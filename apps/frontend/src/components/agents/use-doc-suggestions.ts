import { useContext, useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { docs } from "../../platform/docs";
import { DocsContext, useDocLinks } from "../docs/handoff";
import { isText, leaf } from "../docs/session";
import type { ComposerSuggestionGroup } from "./ComposerSuggestions";

export function useDocSuggestions(enabled: boolean, repo: string, query: string) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const session = bridge?.session;
  const root = session?.root;
  const explicit = /^docs(?:\/|$)/i.test(query);
  const term = query.replace(/^docs\/?/i, "");
  const [results, setResults] = useState<{ key: string; paths: string[] }>();
  const key = JSON.stringify([root?.id, repo, term]);
  const links = useDocLinks(enabled && !!root);
  const associated = links.data?.projects.some(([folder, r]) => folder === root?.key && r === repo);
  const search = enabled && explicit && !!term && !!root && bridge?.repo === repo;
  useEffect(() => {
    if (!search || !root) return;
    let live = true;
    const request = crypto.randomUUID();
    void docs.search(root, request, term, true).then(
      (result) => {
        if (live && result) setResults({ key, paths: result.hits.map((hit) => hit.path) });
      },
      () => {
        if (live) setResults({ key, paths: [] });
      },
    );
    return () => {
      live = false;
      void docs.search(root, request, null, true).catch(() => {});
    };
  }, [key, search, root, term]);
  const groups: ComposerSuggestionGroup[] = [];
  if (enabled && bridge?.repo === repo) {
    const paths = search
      ? results?.key === key
        ? results.paths
        : []
      : explicit || associated
        ? (session?.tabs.map((tab) => tab.path) ?? [])
        : [];
    const items = [...new Set(paths)]
      .filter((path) => isText(path) && (search || path.toLowerCase().includes(term)))
      .slice(0, 6)
      .map((path) => ({
        id: JSON.stringify(["docs", root?.id, path]),
        label: leaf(path),
        detail: path,
        command: "docs" as const,
        docPath: path,
        rootId: root?.id,
      }));
    if (items.length) groups.push({ kind: "command", label: t("docs.title"), items });
    else if (explicit && (!root || !term))
      groups.push({
        kind: "command",
        label: t("docs.title"),
        items: [{ id: "open-docs", label: t("docs.openInDocs"), command: "docs" }],
      });
  }
  return { groups, explicit: enabled && explicit && !!bridge?.repo, searching: search && results?.key !== key };
}
