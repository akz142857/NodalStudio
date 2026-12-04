import type { DatabaseSnapshot } from "../platform";
import type { PersonalAlias } from "../platform/search-aliases";
import { objectId, type DiscoveryCandidate } from "./business-discovery";
import { normalizeSearchText, snapshotSearchIndex } from "./snapshot-search-index";

function containsAlias(question: string, alias: string) {
  if (!alias) return false;
  if (/^[a-z0-9_ ]+$/.test(alias)) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, "u").test(question);
  }
  return question.includes(alias);
}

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
  const matching = new Map<string, { alias: PersonalAlias; tier: 1 | 2 }>();
  for (const record of aliases) {
    if (!record.enabled || (domainKeys && !domainKeys.has(record.tableKey))) continue;
    const aliasTier: 1 | 2 | undefined = containsAlias(needle, record.normalizedAlias) ? 1
      : record.normalizedAlias.startsWith(needle) && record.normalizedAlias !== needle ? 2
        : undefined;
    if (aliasTier !== undefined && aliasTier < (matching.get(record.tableKey)?.tier ?? Infinity)) {
      matching.set(record.tableKey, { alias: record, tier: aliasTier });
    }
  }
  const combined = new Map(candidates.map((candidate) => [objectId(candidate.table.key), candidate]));
  for (const { id, table } of snapshotSearchIndex(snapshot).tables) {
    const hit = matching.get(id);
    if (!hit) continue;
    const candidate = combined.get(id);
    if (candidate) combined.set(id, { ...candidate, personalAlias: hit.alias.alias });
    else {
      const match = { basis: "table", terms: [], expanded: false } as const;
      combined.set(id, { table, score: 0, tableNameScore: 0, direct: true,
        matchingColumns: [], evidences: [{ ...match, terms: [] }], reasons: [], match: { ...match, terms: [] }, personalAlias: hit.alias.alias });
    }
  }
  const hasSchemaQualifier = needle.includes(".");
  const tier = (candidate: DiscoveryCandidate) => {
    const id = objectId(candidate.table.key);
    const name = normalizeSearchText(candidate.table.key.name);
    const qualified = normalizeSearchText(`${candidate.table.key.schema}.${candidate.table.key.name}`);
    const aliasTier = matching.get(id)?.tier;
    return needle === name || needle === qualified || candidate.tableNameScore >= 5000 ? 0
      : aliasTier === 1 ? 1
        : aliasTier === 2 || name.startsWith(needle) || (hasSchemaQualifier && qualified.startsWith(needle)) ? 2
          : name.includes(needle) || qualified.includes(needle) ? 3 : 4;
  };
  const heat = (candidate: DiscoveryCandidate) => scores.get(objectId(candidate.table.key)) ?? 0;
  return [...combined.values()].sort((a, b) => tier(a) - tier(b) || b.score - a.score || heat(b) - heat(a));
}
