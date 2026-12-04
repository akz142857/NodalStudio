import type { DatabaseSnapshot, SemanticBundle, TableDefinition } from "../platform";
import { discoverTables, type DiscoveryEvidence } from "./business-discovery";
import { normalizeSearchText, snapshotSearchIndex } from "./snapshot-search-index";

export interface SchemaSearchResult {
  schema: string;
  table: TableDefinition;
  matchingColumns: string[];
  match?: DiscoveryEvidence;
  nameMatch?: boolean;
  alias?: string;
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
  tableScores?: ReadonlyMap<string, number>;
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
  const readScore = (id: string) => scores?.get(id) ?? 0;
  if (!normalized) {
    if (!scores?.size) return [];
    return index.tables.filter(({ id }) => readScore(id) > 0)
      .sort((a, b) => readScore(b.id) - readScore(a.id))
      .slice(0, Math.min(limit, 5))
      .map(({ table }) => ({ schema: table.key.schema, table, matchingColumns: [] }));
  }

  const tiers: SchemaSearchResult[][] = [[], [], [], [], []];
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
  }

  const aliasRank = (result: SchemaSearchResult) =>
    context?.aliasScores?.get(index.byTable.get(result.table)?.id ?? "") ?? 0;
  const rank = (result: SchemaSearchResult) => readScore(index.byTable.get(result.table)?.id ?? "");
  const compare = (a: SchemaSearchResult, b: SchemaSearchResult) => {
    if (context?.scoredAlias && a.alias && b.alias) {
      const aAlias = normalizeSearchText(a.alias);
      if (aAlias === context.scoredAlias && aAlias === normalizeSearchText(b.alias)) {
        const aliasDiff = aliasRank(b) - aliasRank(a);
        if (aliasDiff !== 0) return aliasDiff;
      }
    }
    return rank(b) - rank(a);
  };
  return tiers.flatMap((tier) => scores?.size || context?.aliasScores?.size
    ? tier.sort(compare) : tier)
    .slice(0, limit)
    .map((result) => result.matchingColumns.length || result.match ? result : {
      ...result,
      matchingColumns: index.byTable.get(result.table)?.columns
        .filter((column) => column.name.lower.includes(normalized)).map(({ column }) => column.name) ?? emptyColumns,
    });
}
