import { docs, type Root, type Results, type TaskSource } from "../../platform/docs";
import { matchesTaskSource } from "./handoff";
import { isText, type Session } from "./session";
import { DOCS_CONTEXT_LIMIT, prepareMessages, type Source, type Intent } from "./sources";

export interface Match extends Source {
  line: number;
  endLine: number;
  range: { from: number; to: number };
  score: number;
}
export interface Findings {
  matches: Match[];
  names: string[];
  missing: string[];
  partial: boolean;
}
export type SearchProgress = "looking" | "indexing" | "verifying";

// Literal phrases only. Quoted terms let the user override tokenization.
export function searchTerms(question: string) {
  const text = question.trim().toLowerCase();
  const quotes = Array.from(text.matchAll(/["“]([^"”]+)["”]/g), (m) => m[1].trim());
  const phrase = text
    .replace(/^(?:请问|请查找|what (?:is|are) |how (?:much|many) (?:is |are )?)/, "")
    .replace(/[?？。!！]+$/, "")
    .replace(/(?:是多少|是什么|有哪些|多久|多少|如何|怎么样|吗|呢)$/, "")
    .trim();
  const tokens = phrase
    .split(/[\s,，、。！？?;；:：]+|(?:的|是否|怎么|如何|什么|需要|可以|哪些|多久|多少)/u)
    .filter(
      (word) =>
        word.length >= 2 &&
        !/^(?:the|are|can|what|where|how|does|for|and|is|in|to|of|we|do|a|an|from|with)$/.test(word),
    );
  if (typeof Intl.Segmenter === "function" && /\p{Script=Han}/u.test(phrase)) {
    for (const { segment, isWordLike } of new Intl.Segmenter("zh", { granularity: "word" }).segment(phrase)) {
      if (
        isWordLike &&
        segment.length > 1 &&
        /\p{Script=Han}/u.test(segment) &&
        !/^(?:是否|如何|可以|哪些|什么|多少|需要|怎么|多久|请问)$/.test(segment)
      )
        tokens.push(segment);
    }
  }
  return [...new Set(quotes.length ? quotes : [phrase, ...tokens])].filter(Boolean).slice(0, 4);
}

// Never subdivide a clause to satisfy the budget. Keep headings inside code fences literal.
export function sections(source: Source, terms: string[]): Match[] {
  const lines = source.text.split("\n");
  const matches: Match[] = [];
  let start = 0,
    offset = 0,
    from = 0,
    fence = "";
  const score = (text: string) => {
    if (!terms.length) return 1; // Document order for the explicit section picker.
    const folded = text.toLowerCase();
    return terms.reduce((n, q, i) => n + (folded.includes(q) ? (i === 0 ? 8 : 2) : 0), 0);
  };
  function add(end: number) {
    const to = end === lines.length ? source.text.length : offset - 1;
    const text = source.text.slice(from, to);
    const weight = score(text);
    if (!weight || !text.trim()) return;
    matches.push({
      ...source,
      text,
      selection: true,
      range: { from, to },
      line: start + 1,
      endLine: end,
      score: weight + score(lines[start]) * 0.5 + score(source.path) * 0.25,
    });
  }
  lines.forEach((line, i) => {
    const marker = /^ {0,3}([\x60]{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && line.trim() === marker) fence = "";
    }
    if (!fence && i && /^ {0,3}#{1,6}\s/.test(line)) {
      add(i);
      from = offset;
      start = i;
    }
    offset += line.length + 1;
  });
  add(lines.length);
  return matches.sort((a, b) => b.score - a.score);
}

export async function retrieve(
  session: Session,
  root: Root,
  query: string,
  signal: AbortSignal,
  progress?: (stage: SearchProgress) => void,
  linked?: TaskSource,
): Promise<Findings> {
  function current() {
    if (signal.aborted || session.root !== root || session.busy) throw new Error("searchChanged");
  }
  current();
  if (query.length > 512) throw new Error("queryLimit");
  const terms = searchTerms(query);
  const paths = new Map<string, number>();
  const names = new Set<string>();
  const missing: string[] = [];
  let partial = false;
  async function find(term: string, byName: boolean) {
    const id = crypto.randomUUID();
    const cancel = () => {
      void docs.search(root, id, null, byName).catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await docs.search(root, id, term, byName, false, (r: Results) => {
        if (!signal.aborted && session.root === root)
          progress?.(r.restoring ? "verifying" : r.indexing ? "indexing" : "looking");
      });
      current();
      if (!result) throw new Error("searchChanged");
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  const sets = await Promise.all(terms.flatMap((term) => [find(term, true), find(term, false)]));
  current();
  sets.forEach((result, i) => {
    partial ||= !!(result.partial || result.restoring || result.indexing);
    for (const path of new Set(result.hits.map((hit) => hit.path))) {
      if (!isText(path)) continue;
      if (i % 2 === 0) names.add(path);
      paths.set(path, (paths.get(path) ?? 0) + (i < 2 ? 8 : 2) + (i % 2 === 0 ? 1 : 0));
    }
  });
  if (linked && isText(linked.path)) paths.set(linked.path, Number.MAX_SAFE_INTEGER);
  const ranked = [...paths].sort((a, b) => b[1] - a[1]);
  const groups = await Promise.all(
    ranked.slice(0, 8).map(async ([path]) => {
      try {
        const disk = await docs.read(root, path);
        const tab = session.tabs.find((item) => item.path === path);
        if (tab?.conflict || (tab && tab.version !== disk.version)) throw new Error("changed");
        const source: Source = {
          path,
          version: disk.version,
          text: tab?.text ?? disk.text,
          dirty: tab?.dirty,
          revision: tab?.revision ?? 0,
        };
        if (linked?.path === path && linked.version === disk.version && !tab?.dirty) {
          if (linked.range) {
            if (!(await matchesTaskSource(linked, disk))) throw new Error("changed");
            const { from, to } = linked.range;
            const text = disk.text.slice(from, to);
            const line = disk.text.slice(0, from).split("\n").length;
            return [
              {
                ...source,
                text,
                range: linked.range,
                selection: true,
                line,
                endLine: line + text.replace(/\n$/, "").split("\n").length - 1,
                score: 1,
              },
            ];
          }
          const location = linked.line;
          const anchor =
            location &&
            sections(source, []).find((part) => part.line <= location && part.endLine >= location);
          if (anchor) return [anchor];
          const best = sections(source, terms)[0] ?? sections(source, [])[0];
          return best ? [best] : [];
        }
        const hits = sections(source, terms);
        if (hits.length) return hits;
        if (names.has(path) && source.text.trim())
          return [
            {
              ...source,
              score: 1,
              line: 1,
              endLine: source.text.split("\n").length,
              range: { from: 0, to: source.text.length },
            },
          ];
      } catch {
        /* Keep other candidates when a file becomes unavailable. */
      }
      missing.push(path);
      return [];
    }),
  );
  current();
  const byScore = (a: Match, b: Match) => b.score - a.score;
  const first = groups.flatMap((group) => group.slice(0, 1)).sort(byScore);
  const rest = groups.flatMap((group) => group.slice(1)).sort(byScore);
  return {
    matches: [...first, ...rest.slice(0, 24 - first.length)],
    names: [...names],
    missing,
    partial: partial || ranked.length > 8 || first.length + rest.length > 24 || !!missing.length,
  };
}

export function fitSources(
  intent: Intent,
  instruction: string,
  manual: Source[],
  found: Match[],
  target?: Source,
) {
  const included = [...manual],
    skipped: Match[] = [];
  for (const item of found) {
    if (
      included.length + Number(!!target) >= 8 ||
      item.text.length > DOCS_CONTEXT_LIMIT ||
      prepareMessages(intent, instruction, [...included, item], target)[1].content.length > DOCS_CONTEXT_LIMIT
    ) {
      skipped.push(item);
    } else included.push(item);
  }
  return { included, skipped };
}
