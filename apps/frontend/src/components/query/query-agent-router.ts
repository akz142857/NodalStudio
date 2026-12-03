import type { DatabaseSnapshot, ObjectKey, SemanticBundle, TableDefinition } from "../../platform";
import { matchingOntologyDefinitions, type ConfirmedDefinition } from "../../platform/ontology-types";
import { discoverTables, extractChineseTerms, extractQueryTerms, objectId, objectLabel } from "../../graph/business-discovery";

import { localDiscoveryOrder } from "../../graph/personalized-discovery";
import type { PersonalAlias } from "../../platform/search-aliases";

export type AgentTaskKind =
  | "find_tables"
  | "inspect_schema"
  | "find_relationships"
  | "find_tables_and_relationships"
  | "ontology_recipe"
  | "draft_sql";

export interface RouteOptions {
  snapshot: DatabaseSnapshot;
  semantics: SemanticBundle;
  includeComments: boolean;
  includeConfirmedSemantics: boolean;
  domainId?: string;
  question: string;
  activeTopic?: string;
  boundTables?: ObjectKey[];
  pinnedTables?: ObjectKey[];
  explicitAction?: AgentTaskKind;
  ontologyEntries?: readonly ConfirmedDefinition[];
  personalAliases?: readonly PersonalAlias[];
  tableScores?: ReadonlyMap<string, number>;
  /** True when the active turn is awaiting clarification answers on a SQL draft. */
  answeringSqlClarification?: boolean;
}

export interface RouteDecision {
  taskKind: AgentTaskKind;
  searchQuery: string;
  nextTopic?: string;
  inheritedTopic?: string;
  resolvedTables: TableDefinition[];
  ontologyMatches: ConfirmedDefinition[];
  ambiguousFallback?: boolean;
}

const SCHEMA_INTENT = /(?:有哪些字段|有什么字段|什么字段|表结构|字段定义|列定义|所有字段|哪些列|有没有.*字段|是否包含.*字段|columns?\s+of|fields?\s+of|describe\s+table|table\s+schema|what\s+columns|which\s+columns|schema\s+of)/iu;
const RELATION_INTENT = /(?:怎么关联|如何关联|关联关系|有没有关联|能否关联|能不能关联|可以关联|外键|路径|怎么连接|如何\s*join|how\s+.*\b(?:join|relate|connect|link)\b|relationships?\s+between|foreign\s+keys?\s+(?:between|of|for)|path\s+between|can\s+.*\bjoin\b)/iu;
const FIND_TABLES_INTENT = /(?:有哪些表|有什么表|什么表|相关.*表|找.*表|查.*表|明细表|子表|主表|关联表|哪些数据表|which\s+tables|what\s+tables|find\s+.*tables|tables?\s+related\s+to|related\s+tables)/iu;
const SQL_DRAFT_INTENT = /(?:统计|汇总|求和|平均|占比|比例|趋势|走势|变化|增长|新增|留存|转化|分布|对比|同比|环比|曲线|图表|图形|可视化|柱状图|折线图|饼图|画.*图|做.*图|生成.*图|分组|排序|排名|前\s*\d+|top\s+\d+|按月|按月份|按周|按日|按天|按年|按季度|按小时|每天|每日|每周|每月|每年|最近\s*\d+\s*[天周月年]|按.*(?:统计|分组|汇总|查看|展示|生成|计算)|列出|查一下.*数据|看看.*数据|查询.*数据|有多少|数量|总数|计数|筛选|过滤|只取|只看|哪些.*(?:没有|未|大于|小于|超过|低于|包含|属于)|没有.*(?:订单|记录|支付|登录|数据)|写.*sql|起草.*sql|生成.*sql|select\b|count\b|sum\b|avg\b|group\s+by|summarize|growth|trends?|charts?|graphs?|plots?|visuali[sz]\w*|breakdown|distribution|daily|weekly|monthly|yearly|by\s+(?:day|week|month|year|status|category|region|type)|list\s+(?:the\s+)?|show\s+(?:me\s+)?(?:all\s+)?(?:the\s+)?|which\s+(?!tables?\b|columns?\b|fields?\b)[a-z]+\s+(?:have|had|has|are|were|do|did|don't|didn't)\b|how\s+many|limit\s+\d+|draft\s+sql|write\s+(?:a\s+)?sql|query\s+for)/iu;
const ANAPHORIC_FOLLOWUP = /^(?:那|那么|它的|它们的|其|还有|另外|顺便|明细表呢|子表呢|关联表呢|字段呢|结构呢|what\s+about|how\s+about|and\s+the\s+|its\s+|their\s+)/iu;
const TOPIC_RESET_CUE = /^(?:再问|再查|换个|换一个|另外问|看看别的|now\s+(?:find|show|check)|switch\s+to|instead)/iu;
const SQL_REFINEMENT_CUE = /^(?:只看|只取|过滤|筛选|加上|增加|去掉|排除|改成|改为|换成|再按|按.*排序|降序|升序|限制|前\s*\d+|那|再|也|还|顺便|把|filter|only|add|include|exclude|remove|change|sort|order\s+by|limit|instead|also|and\s+)/iu;
const STANDALONE_SQL_START = /^(?:做|做一个|做一张|画|画一个|画一张|生成|统计|查询|列出|查看|查一下|看看|写|起草|按.*(?:统计|生成|汇总)|show\s+|list\s+|count\s+|summarize\s+|plot\s+|chart\s+|draft\s+|write\s+|select\b|how\s+many)/iu;
const TOPIC_MODIFIERS = new Set([
  "明细", "子", "关联", "日志", "状态", "金额", "历史", "归档", "配置",
  "起草", "生成", "图表", "图形", "视图", "可视化", "画图", "增长", "新增", "趋势", "走势", "分布", "对比", "留存", "转化", "曲线", "数量", "总数",
  "detail", "details", "item", "items", "line", "log", "status",
  "draft", "chart", "charts", "graph", "visual", "visualize", "visualise", "visualization", "growth", "trend", "trends", "count", "total", "sql", "query", "select",
]);

function findExplicitTables(snapshot: DatabaseSnapshot, text: string): TableDefinition[] {
  const lower = text.toLocaleLowerCase();
  const tables = snapshot.schemas.flatMap((s) => s.tables);
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matched: TableDefinition[] = [];
  const seen = new Set<string>();
  for (const table of tables) {
    const qualified = objectLabel(table.key).toLocaleLowerCase();
    const bare = table.key.name.toLocaleLowerCase();
    const reQ = new RegExp(`(^|[^a-z0-9_])${escape(qualified)}($|[^a-z0-9_])`, "i");
    const reB = new RegExp(`(^|[^a-z0-9_])${escape(bare)}($|[^a-z0-9_])`, "i");
    if (reQ.test(lower)) {
      if (!seen.has(objectId(table.key))) { seen.add(objectId(table.key)); matched.push(table); }
    } else if (reB.test(lower)) {
      // If bare table name is unique across schemas, include directly; otherwise include all matching schemas
      if (!seen.has(objectId(table.key))) { seen.add(objectId(table.key)); matched.push(table); }
    }
  }
  return matched;
}

function extractPrimaryTopic(question: string): string | undefined {
  const { dictKeys, phrases } = extractChineseTerms(question);
  const nonModifierChinese = dictKeys.find((k) => !TOPIC_MODIFIERS.has(k)) ?? phrases.find((p) => !TOPIC_MODIFIERS.has(p));
  if (nonModifierChinese) return nonModifierChinese;
  const { directTerms } = extractQueryTerms(question);
  const asciiTopic = directTerms.find((t) => !TOPIC_MODIFIERS.has(t) && t.length >= 3 && t.length <= 40);
  return asciiTopic;
}

export function routeAgentQuestion(options: RouteOptions): RouteDecision {
  const {
    snapshot, semantics, includeComments, includeConfirmedSemantics, domainId = "",
    question, activeTopic, boundTables = [], pinnedTables = [], explicitAction,
    ontologyEntries = [], personalAliases = [], tableScores, answeringSqlClarification = false,
  } = options;
  const trimmed = question.trim();
  const allTables = snapshot.schemas.flatMap((s) => s.tables);
  const resolveKeys = (keys: ObjectKey[]) => keys
    .map((k) => allTables.find((t) => objectId(t.key) === objectId(k)))
    .filter((t): t is TableDefinition => Boolean(t));

  // 1. Explicit UI action always takes precedence.
  if (explicitAction) {
    const explicitResolved = pinnedTables.length ? resolveKeys(pinnedTables) : findExplicitTables(snapshot, trimmed);
    return {
      taskKind: explicitAction,
      searchQuery: trimmed,
      nextTopic: extractPrimaryTopic(trimmed) ?? activeTopic,
      resolvedTables: explicitResolved,
      ontologyMatches: [],
    };
  }

  const explicitTables = findExplicitTables(snapshot, trimmed);
  function localCandidates(search: string) {
    const base = discoverTables(snapshot, search, semantics.domainGroups, includeComments, domainId, [], includeConfirmedSemantics ? semantics.knowledge : []);
    const domain = domainId ? semantics.domainGroups.find((item) => item.id === domainId && item.sourceId === snapshot.sourceId) : undefined;
    return localDiscoveryOrder(snapshot, search, base, personalAliases, tableScores ?? new Map(),
      domainId ? new Set(domain?.tableKeys.map(objectId)) : undefined);
  }
  const hasSchemaCue = SCHEMA_INTENT.test(trimmed);
  const hasRelationCue = RELATION_INTENT.test(trimmed);
  const hasFindCue = FIND_TABLES_INTENT.test(trimmed);
  const hasSqlCue = SQL_DRAFT_INTENT.test(trimmed);

  // Answering a SQL clarification continues SQL drafting directly unless the user pivoted to local schema/table discovery.
  if (answeringSqlClarification && !hasFindCue && !hasSchemaCue && !hasRelationCue) {
    return {
      taskKind: "draft_sql",
      searchQuery: trimmed,
      nextTopic: activeTopic,
      resolvedTables: pinnedTables.length ? resolveKeys(pinnedTables) : resolveKeys(boundTables),
      ontologyMatches: [],
    };
  }

  // 2. Check Ontology recipe only when SQL/listing intent is plausible (never block local discovery).
  if (!hasSchemaCue && !hasRelationCue && !hasFindCue && ontologyEntries.length) {
    const ontologyMatches = matchingOntologyDefinitions(ontologyEntries, trimmed);
    if (ontologyMatches.length) {
      return {
        taskKind: "ontology_recipe",
        searchQuery: trimmed,
        nextTopic: extractPrimaryTopic(trimmed) ?? activeTopic,
        resolvedTables: explicitTables,
        ontologyMatches,
      };
    }
  }

  // Topic inheritance vs reset calculation for discovery / follow-up queries.
  const freshTopic = extractPrimaryTopic(trimmed);
  const isReset = TOPIC_RESET_CUE.test(trimmed);
  const isAnaphoric = !isReset && ANAPHORIC_FOLLOWUP.test(trimmed);
  const shouldInheritTopic = Boolean(
    activeTopic
    && !isReset
    && (isAnaphoric || (!freshTopic && (hasFindCue || hasSchemaCue || hasRelationCue))),
  );
  const inheritedTopic = shouldInheritTopic ? activeTopic : undefined;
  const nextTopic = freshTopic && !inheritedTopic ? freshTopic : (inheritedTopic ?? freshTopic ?? activeTopic);
  const searchQuery = inheritedTopic ? `${inheritedTopic} ${trimmed}` : trimmed;

  // 3. Deterministic local routing by priority.
  if (hasFindCue && hasRelationCue) {
    return {
      taskKind: "find_tables_and_relationships",
      searchQuery,
      nextTopic,
      inheritedTopic,
      resolvedTables: explicitTables,
      ontologyMatches: [],
    };
  }

  if (hasSchemaCue && !hasSqlCue) {
    let resolved = explicitTables;
    if (!resolved.length && shouldInheritTopic && boundTables.length === 1) {
      resolved = resolveKeys(boundTables);
    }
    if (!resolved.length) {
      const candidates = localCandidates(searchQuery);
      const aliases = candidates.filter((candidate) => candidate.personalAlias);
      if (aliases.length === 1) {
        resolved = [aliases[0].table];
      } else if (aliases.length === 0 && (candidates.length === 1
        || (candidates.length > 1 && candidates[0].tableNameScore > 0 && candidates[0].score > candidates[1].score * 1.4))) {
        resolved = [candidates[0].table];
      }
    }
    return {
      taskKind: resolved.length ? "inspect_schema" : "find_tables",
      searchQuery,
      nextTopic,
      inheritedTopic,
      resolvedTables: resolved,
      ontologyMatches: [],
    };
  }

  if (hasRelationCue) {
    let resolved = explicitTables;
    if (resolved.length < 2) {
      // Try finding tables from the query text (e.g. "订单和明细怎么关联")
      const candidates = localCandidates(searchQuery);
      const merged = [...resolved];
      for (const c of candidates) {
        if (!merged.some((t) => objectId(t.key) === objectId(c.table.key))) merged.push(c.table);
        if (merged.length >= 2) break;
      }
      resolved = merged;
    }
    return {
      taskKind: "find_relationships",
      searchQuery,
      nextTopic,
      inheritedTopic,
      resolvedTables: resolved,
      ontologyMatches: [],
    };
  }

  if (hasFindCue && !hasSqlCue) {
    return {
      taskKind: "find_tables",
      searchQuery,
      nextTopic,
      inheritedTopic,
      resolvedTables: explicitTables,
      ontologyMatches: [],
    };
  }

  // If the user already pinned tables or explicitly asks a data/SQL question -> draft_sql.
  if (hasSqlCue || pinnedTables.length > 0) {
    return {
      taskKind: "draft_sql",
      searchQuery: trimmed,
      nextTopic: freshTopic ?? activeTopic,
      resolvedTables: pinnedTables.length ? resolveKeys(pinnedTables) : explicitTables,
      ontologyMatches: [],
    };
  }

  // If anaphoric follow-up with activeTopic (e.g. "明细表呢" without extra verbs) -> find_tables
  if (inheritedTopic) {
    return {
      taskKind: "find_tables",
      searchQuery,
      nextTopic,
      inheritedTopic,
      resolvedTables: explicitTables,
      ontologyMatches: [],
    };
  }

  // If the user typed a bare schema.table or table name (e.g., "orders") -> check if ambiguous or schema/find
  if (explicitTables.length === 1 && trimmed.toLocaleLowerCase() === objectLabel(explicitTables[0].key).toLocaleLowerCase()) {
    return {
      taskKind: "inspect_schema",
      searchQuery: trimmed,
      nextTopic: freshTopic ?? activeTopic,
      resolvedTables: explicitTables,
      ontologyMatches: [],
    };
  }

  // Ambiguous fallback: show evidence-backed local table candidates + follow-up actions, zero remote calls.
  return {
    taskKind: "find_tables",
    searchQuery,
    nextTopic,
    inheritedTopic,
    resolvedTables: explicitTables,
    ontologyMatches: [],
    ambiguousFallback: true,
  };
}

export function isSqlDraftRefinement(question: string): boolean {
  const trimmed = question.trim();
  if (!trimmed) return false;
  if (TOPIC_RESET_CUE.test(trimmed)) return false;
  if (SQL_REFINEMENT_CUE.test(trimmed)) return true;
  if (!extractPrimaryTopic(trimmed)) return true;
  if (STANDALONE_SQL_START.test(trimmed)) return false;
  return true;
}

export const MAX_GOAL_BRIEF_CHARS = 2000;

/**
 * Synthesizes a clean, label-free SQL draft goal brief for remote preview & editing.
 * Contains ONLY the active SQL goal and the user's own clarification answers—never
 * internal English tags ("Follow-up request:"), model prose, or local tool outputs.
 */
export function buildDraftGoalBrief(goal: string, clarificationAnswers: readonly string[]): { brief: string; overLimit: boolean } {
  const parts = [goal.trim(), ...clarificationAnswers.map((a) => a.trim())].filter(Boolean);
  const brief = parts.join("\n");
  return { brief, overLimit: [...brief].length > MAX_GOAL_BRIEF_CHARS };
}
