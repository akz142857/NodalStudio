import type { DatabaseSnapshot, SemanticBundle, TableDefinition } from "../platform";
import type { SemanticRecallHit } from "../platform/local-semantic";
import { matchAssetLinks, type SearchAssetLink, type SearchAssetMatch } from "./asset-links";
import { discoverTables, type DiscoveryEvidence } from "./business-discovery";
import { normalizeSearchText, snapshotSearchIndex } from "./snapshot-search-index";

export interface SchemaSearchResult {
  schema: string;
  table: TableDefinition;
  matchingColumns: string[];
  match?: DiscoveryEvidence;
  nameMatch?: boolean;
  alias?: string;
  assetMatch?: SearchAssetMatch;
  semanticMatch?: { score: number };
}

export interface SearchAliasMatch {
  alias: string;
  normalizedAlias: string;
  tableKey: string;
  enabled: boolean;
}

export interface SearchContext {
  includeComments: boolean;
  semantics?: Pick<SemanticBundle, "domainGroups" | "knowledge">;
  aliases?: readonly SearchAliasMatch[];
  assetLinks?: readonly SearchAssetLink[];
  semanticHits?: readonly SemanticRecallHit[];
  tableScores?: ReadonlyMap<string, number>;
  workingSetScores?: ReadonlyMap<string, number>;
  aliasScores?: ReadonlyMap<string, number>;
  scoredAlias?: string;
}

const emptyAliases: readonly SearchAliasMatch[] = [];
const emptyDomainGroups: NonNullable<SearchContext["semantics"]>["domainGroups"] = [];
const emptyKnowledge: NonNullable<SearchContext["semantics"]>["knowledge"] = [];
const emptyModelTerms: string[] = [];
const emptyColumns: string[] = [];

export function searchSchema(
  snapshot: DatabaseSnapshot | undefined,
  query: string,
  limit = 10,
  context?: SearchContext,
): SchemaSearchResult[] {
  if (!snapshot || limit <= 0) return [];
  const normalized = normalizeSearchText(query);
  const index = snapshotSearchIndex(snapshot);
  const scores = context?.tableScores;
  const workingSet = context?.workingSetScores;
  const readScore = (id: string) => scores?.get(id) ?? 0;
  const readWorkingSet = (id: string) => workingSet?.get(id) ?? 0;
  if (!normalized) {
    if (!scores?.size && !workingSet?.size) return [];
    return index.tables.filter(({ id }) => readWorkingSet(id) > 0 || readScore(id) > 0)
      .sort((a, b) => readWorkingSet(b.id) - readWorkingSet(a.id) || readScore(b.id) - readScore(a.id))
      .slice(0, Math.min(limit, 5))
      .map(({ table }) => ({ schema: table.key.schema, table, matchingColumns: [] }));
  }

  const tiers: SchemaSearchResult[][] = [[], [], [], [], [], []];
  const selected = new Set<string>();
  const aliasMatches = new Map<string, { tier: number; alias: string }>();
  for (const alias of context?.aliases ?? emptyAliases) {
    if (!alias.enabled) continue;
    const term = alias.normalizedAlias;
    const tier = term === normalized ? 1 : term.startsWith(normalized) ? 2 : term.includes(normalized) ? 3 : undefined;
    if (tier !== undefined && tier < (aliasMatches.get(alias.tableKey)?.tier ?? Infinity)) {
      aliasMatches.set(alias.tableKey, { tier, alias: alias.alias });
    }
  }
  const hasSchemaQualifier = normalized.includes(".");
  for (const { id, table, name, qualified } of index.tables) {
    const nameTier = name.lower === normalized || qualified.lower === normalized ? 0
      : name.lower.startsWith(normalized) || (hasSchemaQualifier && qualified.lower.startsWith(normalized)) ? 2
        : name.lower.includes(normalized) || qualified.lower.includes(normalized) ? 3 : Infinity;
    const alias = aliasMatches.get(id);
    const tier = Math.min(nameTier, alias?.tier ?? Infinity);
    if (tier === Infinity || selected.has(id)) continue;
    selected.add(id);
    tiers[tier].push({
      schema: table.key.schema, table, matchingColumns: [],
      nameMatch: tier === nameTier, alias: alias?.tier === tier && tier < nameTier ? alias.alias : undefined,
    });
  }

  if (selected.size < limit) {
    const assetMatches = matchAssetLinks(context?.assetLinks, normalized);
    if (assetMatches.size) {
      const matchedAssets: { entry: typeof index.tables[number]; match: SearchAssetMatch; quality: number }[] = [];
      for (const entry of index.tables) {
        if (selected.has(entry.id)) continue;
        const hit = assetMatches.get(entry.id);
        if (!hit) continue;
        matchedAssets.push({ entry, match: hit.match, quality: hit.quality });
      }
      matchedAssets.sort((a, b) => a.quality - b.quality);
      for (const { entry, match } of matchedAssets) {
        selected.add(entry.id);
        tiers[4].push({ schema: entry.table.key.schema, table: entry.table, matchingColumns: [], assetMatch: match });
      }
    }
    for (const { id, table, columns } of index.tables) {
      if (selected.has(id)) continue;
      const matchingColumns = columns.filter((column) => column.name.lower.includes(normalized)).map((column) => column.column.name);
      if (!matchingColumns.length) continue;
      selected.add(id);
      tiers[4].push({ schema: table.key.schema, table, matchingColumns });
    }
    if (context && selected.size < limit) {
      for (const { table, matchingColumns, match } of discoverTables(
        snapshot,
        normalized,
        context.semantics?.domainGroups ?? emptyDomainGroups,
        context.includeComments,
        "",
        emptyModelTerms,
        context.semantics?.knowledge ?? emptyKnowledge,
      )) {
        const id = index.byTable.get(table)?.id;
        if (!id || selected.has(id)) continue;
        selected.add(id);
        tiers[4].push({ schema: table.key.schema, table, matchingColumns, match });
      }
    }
    if (selected.size < limit && context?.semanticHits?.length) {
      const semanticByKey = new Map<string, number>();
      for (const hit of context.semanticHits) {
        if (!hit.tableKey || !Number.isFinite(hit.score) || hit.score <= 0) continue;
        const previous = semanticByKey.get(hit.tableKey);
        if (previous === undefined || hit.score > previous) {
          semanticByKey.set(hit.tableKey, hit.score);
        }
      }
      if (semanticByKey.size) {
        for (const { id, table } of index.tables) {
          if (selected.has(id)) continue;
          const score = semanticByKey.get(id);
          if (score === undefined) continue;
          selected.add(id);
          tiers[5].push({
            schema: table.key.schema,
            table,
            matchingColumns: [],
            semanticMatch: { score },
          });
        }
      }
    }
  }

  const aliasRank = (result: SchemaSearchResult) =>
    context?.scoredAlias && result.alias && normalizeSearchText(result.alias) === context.scoredAlias
      ? context.aliasScores?.get(index.byTable.get(result.table)?.id ?? "") ?? 0
      : 0;
  const workingSetRank = (result: SchemaSearchResult) =>
    readWorkingSet(index.byTable.get(result.table)?.id ?? "");
  const rank = (result: SchemaSearchResult) => readScore(index.byTable.get(result.table)?.id ?? "");
  const compareExactAlias = (a: SchemaSearchResult, b: SchemaSearchResult) => {
    const aliasDiff = aliasRank(b) - aliasRank(a);
    if (aliasDiff !== 0) return aliasDiff;
    const workingDiff = workingSetRank(b) - workingSetRank(a);
    if (workingDiff !== 0) return workingDiff;
    return rank(b) - rank(a);
  };
  const compare = (a: SchemaSearchResult, b: SchemaSearchResult) => {
    const workingDiff = workingSetRank(b) - workingSetRank(a);
    if (workingDiff !== 0) return workingDiff;
    const rankDiff = rank(b) - rank(a);
    if (rankDiff !== 0) return rankDiff;
    return aliasRank(b) - aliasRank(a);
  };
  const compareSemantic = (a: SchemaSearchResult, b: SchemaSearchResult) => {
    const workingDiff = workingSetRank(b) - workingSetRank(a);
    if (workingDiff !== 0) return workingDiff;
    const semanticDiff = (b.semanticMatch?.score ?? 0) - (a.semanticMatch?.score ?? 0);
    if (semanticDiff !== 0) return semanticDiff;
    return rank(b) - rank(a);
  };
  const hasRankingSignals = Boolean(scores?.size || workingSet?.size || context?.aliasScores?.size);
  return tiers.flatMap((tier, tierIndex) => tierIndex === 5
    ? tier.sort(compareSemantic)
    : !hasRankingSignals ? tier
      : tierIndex === 1 ? tier.sort(compareExactAlias) : tier.sort(compare))
    .slice(0, limit)
    .map((result) => result.matchingColumns.length || result.match || result.assetMatch || result.semanticMatch ? result : {
      ...result,
      matchingColumns: index.byTable.get(result.table)?.columns
        .filter((column) => column.name.lower.includes(normalized)).map(({ column }) => column.name) ?? emptyColumns,
    });
}
