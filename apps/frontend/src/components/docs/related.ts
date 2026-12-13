import { docs, type Root } from "../../platform/docs";
import type { DocUpdate } from "./handoff";
import { retrieve, type Match } from "./retrieve";
import type { Session } from "./session";

export type Evidence = NonNullable<DocUpdate["evidence"]>;
export interface Suggestion {
  id: string;
  match: Match;
  linked: boolean;
}

// Keep only opaque identifiers on this device, never a task title, file name or excerpt.
const key = "nodalstudio:docs-dismissed-updates";
const dismissed = new Set<string>();
function ignored() {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") dismissed.add(id);
  } catch {
    /* Session-only fallback. */
  }
  return dismissed;
}
export function dismissSuggestion(id: string) {
  const history = ignored();
  history.add(id);
  for (const old of history) {
    if (history.size <= 512) break;
    history.delete(old);
  }
  try {
    localStorage.setItem(key, JSON.stringify([...history]));
  } catch {
    /* Session-only fallback. */
  }
}

export async function relatedDocuments(
  session: Session,
  root: Root,
  evidence: Evidence,
  query: string,
  signal: AbortSignal,
) {
  await evidence.check();
  const links = await docs.links();
  const projects = links.projects.filter(([folder]) => folder === root.key);
  if (projects.length && !projects.some(([, repo]) => repo === evidence.repo)) throw new Error("otherProject");
  const source = links.sources.find(
    (item) =>
      item.folder === root.key &&
      item.repo === evidence.repo &&
      item.task === evidence.task &&
      item.revision === evidence.revision,
  );
  const result = await retrieve(session, root, query.slice(0, 512), signal, undefined, source);
  const unique = new Map<string, Match>();
  for (const hit of result.matches) {
    if (!unique.has(hit.path) && !hit.dirty) unique.set(hit.path, hit);
  }
  const suggestions = await Promise.all(
    [...unique.values()].map(async (match) => {
      const data = [
        evidence.repo,
        evidence.task,
        evidence.revision,
        evidence.fingerprint,
        root.key,
        match.path,
        match.version,
      ];
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(data)));
      const id = Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
      return { id, match, linked: source?.path === match.path && source.version === match.version };
    }),
  );
  const hidden = ignored();
  return {
    partial: result.partial,
    items: suggestions.filter((item) => !hidden.has(item.id)).sort((a, b) => Number(b.linked) - Number(a.linked)),
  };
}
