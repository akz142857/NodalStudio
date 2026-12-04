import type { LocalContextSummary } from "../../platform/local-context-summary";
import { matchingPersonalAliases, type PersonalAlias } from "../../platform/search-aliases";
import { createTranslator, type Translate } from "../../i18n";
import type { DatabaseSnapshot, EffectiveSettings, ObjectKey, SemanticBundle } from "../../platform";
import { discoverTables, findKnownPath, hasParallelEdgesBetween, knownRelationships, objectId, objectLabel } from "../../graph/business-discovery";

export interface DraftContext { root: ObjectKey; tables: ObjectKey[] }
export interface ContextMatch { key: ObjectKey; reason: string; score: number }
export type ContextResolution =
  | {
    kind: "ready";
    context: DraftContext;
    reason: string;
    personalAlias?: boolean;
    localContextUsed?: boolean;
    localContextTables?: string[];
  }
  | { kind: "clarify"; message: string; choices: ContextMatch[] }
  | { kind: "blocked"; message: string; reasonCode?: "outOfScope" | "domainRequired" | "parallelRelationships" | "noKnownPath" | "invalidTables" };

function localContextPriority(
  localContext: LocalContextSummary | undefined,
  key: ObjectKey,
): { tier: number; order: number } {
  if (!localContext?.hasAny) return { tier: 0, order: Number.POSITIVE_INFINITY };
  const label = objectLabel(key);
  const workingIdx = localContext.workingTables.indexOf(label);
  if (workingIdx >= 0) return { tier: 2, order: workingIdx };
  const frequentIdx = localContext.frequentTables.indexOf(label);
  if (frequentIdx >= 0) return { tier: 1, order: frequentIdx };
  return { tier: 0, order: Number.POSITIVE_INFINITY };
}

export function validateDraftContext(
  snapshot: DatabaseSnapshot,
  semantics: SemanticBundle,
  settings: EffectiveSettings,
  context: DraftContext,
  domainId: string,
  t: Translate = createTranslator("en"),
): string | undefined {
  const tables = snapshot.schemas.flatMap((s) => s.tables);
  const ids = context.tables.map(objectId);
  if (!ids.length || ids.length > 3 || new Set(ids).size !== ids.length || !ids.includes(objectId(context.root)) || context.tables.some((k) => !tables.some((t) => objectId(t.key) === objectId(k)))) {
    return t("queryContext.invalidTables");
  }
  const scope = settings.source?.ai.contextScope ?? "currentTable";
  const domain = semantics.domainGroups.find((d) => d.sourceId === snapshot.sourceId && d.id === domainId);
  const relations = knownRelationships(snapshot, semantics.logicalRelationships).relationships;
  const allowed = new Set(scope === "domain"
    ? domain?.tableKeys.map(objectId) ?? []
    : [objectId(context.root), ...(scope === "oneHop" ? relations.flatMap((r) => objectId(r.source) === objectId(context.root) ? [objectId(r.target)] : objectId(r.target) === objectId(context.root) ? [objectId(r.source)] : []) : [])]);
  if (ids.some((id) => !allowed.has(id))) return t("queryContext.outOfScope");
  const scopedRelations = relations.filter((r) => ids.includes(objectId(r.source)) && ids.includes(objectId(r.target)));
  if (context.tables.some((key) => objectId(key) !== objectId(context.root) && !findKnownPath(context.root, key, scopedRelations, 2))) {
    return t("queryContext.noKnownPath");
  }
  if (context.tables.length > 1 && hasParallelEdgesBetween(context.tables, scopedRelations)) {
    return t("agent.parallelRelationshipsBlocked");
  }
}

/** Local retrieval only: no model call or policy expansion. The exact send context is reviewed separately. */
export function resolveDraftContext(
  snapshot: DatabaseSnapshot,
  semantics: SemanticBundle,
  settings: EffectiveSettings,
  question: string,
  domainId = "",
  hint?: ObjectKey,
  t: Translate = createTranslator("en"),
  aliases: readonly PersonalAlias[] = [],
  localContext?: LocalContextSummary,
): ContextResolution {
  if (settings.source?.ai.contextScope === "domain" && !semantics.domainGroups.some((d) => d.id === domainId && d.sourceId === snapshot.sourceId)) {
    return { kind: "blocked", message: t("queryContext.domainRequired"), reasonCode: "domainRequired" };
  }
  const query = question.trim().toLocaleLowerCase();
  const domainFilter = settings.source?.ai.contextScope === "domain" ? domainId : "";
  const candidates = discoverTables(
    snapshot,
    question,
    semantics.domainGroups,
    !!settings.source?.ai.includeComments,
    domainFilter,
    [],
    settings.source?.ai.includeConfirmedSemantics ? semantics.knowledge : [],
  );
  const mentions = (text: string) => new RegExp(`(^|[^a-z0-9_])${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9_])`, "i").test(query);
  const domainKeys = domainFilter ? new Set(semantics.domainGroups.find((domain) => domain.id === domainFilter && domain.sourceId === snapshot.sourceId)?.tableKeys.map(objectId)) : undefined;
  const aliasMatches = new Map(matchingPersonalAliases(question, aliases).map((record) => [record.tableKey, record]));
  const ranked = candidates.map((c) => {
    const qualifiedMention = mentions(objectLabel(c.table.key));
    const bareMention = mentions(c.table.key.name);
    const explicit = qualifiedMention || bareMention;
    const score = qualifiedMention ? 10000 : bareMention ? 1000 : c.tableNameScore * 5 + c.score;
    return {
      key: c.table.key,
      explicit,
      score,
      reason: c.reasons[0] ?? "Matched schema context",
      nameScore: c.tableNameScore,
      personalAlias: false,
    };
  });
  for (const table of snapshot.schemas.flatMap((schema) => schema.tables)) {
    const key = objectId(table.key);
    const alias = aliasMatches.get(key);
    if (!alias || (domainKeys && !domainKeys.has(key))) continue;
    const prior = ranked.findIndex((entry) => objectId(entry.key) === key);
    if (prior >= 0 && ranked[prior].explicit) continue;
    const match = { key: table.key, explicit: false, score: 990, reason: t("searchAlias.match", { value0: alias.alias }), nameScore: 0, personalAlias: true };
    if (prior >= 0) ranked[prior] = match;
    else ranked.push(match);
  }
  ranked.sort((a, b) => Number(b.explicit) - Number(a.explicit) || b.score - a.score);

  let localTieBroken = false;
  if (localContext?.hasAny && ranked.length > 1 && !ranked[0].explicit && !ranked[0].personalAlias) {
    const top = ranked[0];
    const topHasNameScore = top.nameScore > 0;
    const clusterThreshold = top.score * 0.8;
    let clusterEnd = 1;
    while (clusterEnd < ranked.length) {
      const entry = ranked[clusterEnd];
      if (
        entry.explicit
        || entry.personalAlias
        || (entry.nameScore > 0) !== topHasNameScore
        || entry.score < clusterThreshold
      ) {
        break;
      }
      clusterEnd += 1;
    }
    if (clusterEnd > 1) {
      const cluster = ranked.slice(0, clusterEnd);
      const anyLocalHit = cluster.some((entry) => localContextPriority(localContext, entry.key).tier > 0);
      if (anyLocalHit) {
        cluster.sort((a, b) => {
          const pa = localContextPriority(localContext, a.key);
          const pb = localContextPriority(localContext, b.key);
          return pb.tier - pa.tier || pa.order - pb.order || b.score - a.score;
        });
        const best = cluster[0];
        const second = cluster[1];
        const bestPriority = localContextPriority(localContext, best.key);
        const secondPriority = localContextPriority(localContext, second.key);
        if (bestPriority.tier > secondPriority.tier && best.key.name !== second.key.name) {
          ranked.splice(0, clusterEnd, ...cluster);
          localTieBroken = true;
        }
      }
    }
  }

  let first = ranked[0];
  if (hint && /this table|current table|当前表|这个表/.test(query)) {
    const table = snapshot.schemas.flatMap((s) => s.tables).find((t) => objectId(t.key) === objectId(hint));
    if (table) {
      first = { key: table.key, explicit: true, score: 10000, reason: "Uses the table you are inspecting", nameScore: 10000, personalAlias: false };
      localTieBroken = false;
    }
  }
  if (!first) return { kind: "clarify", message: t("queryContext.noMatch"), choices: [] };
  const runner = ranked.find((c) => objectId(c.key) !== objectId(first.key));
  const sameNameAmbiguous = Boolean(runner && runner.key.name === first.key.name && runner.score >= first.score * 0.75);
  const closeNonNameAmbiguous = Boolean(runner && !first.nameScore && first.score < 1000 && runner.score >= first.score * 0.8 && !localTieBroken);
  if (runner && first.score < 10000 && (sameNameAmbiguous || closeNonNameAmbiguous)) {
    return { kind: "clarify", message: t("queryContext.ambiguous"), choices: ranked.slice(0, 4) };
  }
  const relevant = ranked.filter((c) => objectId(c.key) !== objectId(first.key) && c.key.name !== first.key.name && (c.explicit || (c.nameScore > 0 && c.score >= first.score * 0.75)));
  const relations = knownRelationships(snapshot, semantics.logicalRelationships).relationships;
  const context: DraftContext = { root: first.key, tables: [first.key] };
  for (const candidate of relevant) {
    const path = findKnownPath(first.key, candidate.key, relations, 2);
    if (!path) return { kind: "clarify", message: t("queryContext.separateDataSets"), choices: [first, ...relevant].slice(0, 4) };
    for (const key of path.tables) if (!context.tables.some((k) => objectId(k) === objectId(key))) context.tables.push(key);
  }
  // Automatic retrieval has no user-pinned root. Use the center of the same
  // reviewed table set when it fits OneHop; never widen the configured scope.
  if (settings.source?.ai.contextScope === "oneHop" && validateDraftContext(snapshot, semantics, settings, context, domainId, t)) {
    const root = context.tables.find((key) => !validateDraftContext(snapshot, semantics, settings, { ...context, root: key }, domainId, t));
    if (root) context.root = root;
  }
  const problem = validateDraftContext(snapshot, semantics, settings, context, domainId, t);
  if (!problem) {
    const localLabels = localContext?.hasAny
      ? new Set([...localContext.workingTables, ...localContext.frequentTables])
      : undefined;
    const localContextTables = localTieBroken && localLabels
      ? context.tables.map(objectLabel).filter((label) => localLabels.has(label))
      : undefined;
    return {
      kind: "ready",
      context,
      reason: t("queryContext.ready"),
      personalAlias: first.personalAlias || undefined,
      localContextUsed: localTieBroken && localContextTables?.length ? true : undefined,
      localContextTables: localTieBroken && localContextTables?.length ? localContextTables : undefined,
    };
  }
  const reasonCode = problem === t("queryContext.outOfScope")
    ? "outOfScope"
    : problem === t("agent.parallelRelationshipsBlocked")
      ? "parallelRelationships"
      : problem === t("queryContext.noKnownPath")
        ? "noKnownPath"
        : "invalidTables";
  return { kind: "blocked", message: problem, reasonCode };
}
