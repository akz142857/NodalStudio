import { docs, type Root } from "../../platform/docs";
import { documentReferences, localPath, matchesWiki } from "./links";
import { isMedia, isText, leaf, parent, under, type Session } from "./session";

export interface Move { path: string; target?: string }
export interface Impact {
  incoming: string[];
  outgoing: string[];
  ambiguous: string[];
  partial: boolean;
}

// This is a bounded literal check. A missing/partial index must never be shown as proof that a move is safe.
export async function inspectMoves(session: Session, root: Root, moves: Move[], signal: AbortSignal): Promise<Impact> {
  const incoming = new Set<string>(), outgoing = new Set<string>(), ambiguous = new Set<string>();
  const checked = moves.slice(0, 8);
  let partial = moves.length !== checked.length;
  const moved = (path: string) => {
    const move = checked.find(item => under(path, item.path));
    return move?.target ? move.target + path.slice(move.path.length) : path;
  };
  // Keep the number of live file reads and searches small even for a large batch.
  for (const { path, target } of checked) {
    if (signal.aborted || root !== session.root) throw new Error("changed");
    if (!isText(path) && !isMedia(path)) partial = true;
    const term = leaf(path).replace(/\.(md|markdown)$/i, "");
    const request = crypto.randomUUID();
    const cancel = () => { void docs.search(root, request, null, false).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await docs.search(root, request, term, false);
      if (!result || result.partial || result.indexing || result.restoring) partial = true;
      for (const hit of result?.hits ?? []) {
        if (hit.path === path || !hit.snippet) continue;
        const label = hit.path + (hit.line ? " · L" + hit.line : "");
        const refs = documentReferences(hit.path, hit.snippet);
        if (refs.some(ref => ref.target && under(ref.target, path))) incoming.add(label);
        else if (refs.some(ref => ref.wiki && matchesWiki(path, ref.wiki)) || /\[\[|\]\(/.test(hit.snippet)) ambiguous.add(label);
      }
    } catch {
      partial = true;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    if (target && parent(path) !== parent(target) && isText(path)) {
      try {
        const file = session.tabs.find(tab => tab.path === path) ?? await docs.read(root, path);
        for (const ref of documentReferences(path, file.text)) {
          if (ref.target && localPath(target, ref.href.split("#")[0]) !== moved(ref.target))
            outgoing.add(path + " · L" + ref.line + " → " + ref.href);
          if (ref.wiki) ambiguous.add(path + " · L" + ref.line + " → " + ref.wiki);
        }
      } catch {
        partial = true;
      }
    }
  }
  if (signal.aborted || root !== session.root) throw new Error("changed");
  return { incoming: [...incoming], outgoing: [...outgoing], ambiguous: [...ambiguous], partial };
}
