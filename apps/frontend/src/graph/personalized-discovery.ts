import type { DatabaseSnapshot } from "../platform";
import { matchingPersonalAliases, type PersonalAlias } from "../platform/search-aliases";
import { objectId, type DiscoveryCandidate } from "./business-discovery";
import { normalizeSearchText, snapshotSearchIndex } from "./snapshot-search-index";

export function localDiscoveryOrder(
  snapshot: DatabaseSnapshot,
  question: string,
  candidates: DiscoveryCandidate[],
  aliases: readonly PersonalAlias[],
  scores: ReadonlyMap<string, number>,
  domainKeys?: ReadonlySet<string>,
): DiscoveryCandidate[] {
  if (!question.trim() || (!aliases.length && !scores.size)) return candidates;
  const needle = normalizeSearchText(question);
  const matching = new Map(matchingPersonalAliases(question, aliases)
    .filter(({ tableKey }) => !domainKeys || domainKeys.has(tableKey))
    .map((alias) => [alias.tableKey, alias]));
  const combined = new Map(candidates.map((candidate) => [objectId(candidate.table.key), candidate]));
  for (const { id, table } of snapshotSearchIndex(snapshot).tables) {
    const alias = matching.get(id);
    if (!alias) continue;
    const candidate = combined.get(id);
    if (candidate) combined.set(id, { ...candidate, personalAlias: alias.alias });
    else {
      const match = { basis: "table", terms: [], expanded: false } as const;
      combined.set(id, { table, score: 0, tableNameScore: 0, direct: true,
        matchingColumns: [], evidences: [{ ...match, terms: [] }], reasons: [], match: { ...match, terms: [] }, personalAlias: alias.alias });
    }
  }
  const tier = (candidate: DiscoveryCandidate) => {
    const name = normalizeSearchText(candidate.table.key.name);
    const qualified = normalizeSearchText(`${candidate.table.key.schema}.${candidate.table.key.name}`);
    return needle === name || needle === qualified || candidate.tableNameScore >= 5000 ? 0
      : candidate.personalAlias ? 1
        : name.startsWith(needle) || qualified.startsWith(needle) ? 2
          : name.includes(needle) || qualified.includes(needle) ? 3 : 4;
  };
  const heat = (candidate: DiscoveryCandidate) => scores.get(objectId(candidate.table.key)) ?? 0;
  return [...combined.values()].sort((a, b) => tier(a) - tier(b) || b.score - a.score || heat(b) - heat(a));
}
