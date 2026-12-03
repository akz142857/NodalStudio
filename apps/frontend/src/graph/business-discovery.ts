import type { Translate } from "../i18n";
import type { DatabaseSnapshot, DomainGroup, KnownRelationship, LogicalRelationship, ObjectKey, TableDefinition, KnowledgeState } from "../platform";

import { indexedText, normalizeSearchText, objectId, objectLabel, snapshotSearchIndex,
  splitIdentifierTokens, stemEnglish, type IndexedText } from "./snapshot-search-index";

export { objectId, objectLabel, splitIdentifierTokens, stemEnglish } from "./snapshot-search-index";

const tableKey = (schema: string, name: string): ObjectKey => ({ kind: "table", schema, name });

const dictionary: [string, string[]][] = [
  ["订单", ["order", "orders"]],
  ["明细", ["detail", "details", "item", "items", "line", "lines", "goods"]],
  ["商品", ["product", "products", "item", "items", "goods"]],
  ["客户", ["customer", "customers", "client", "clients"]],
  ["用户", ["user", "users"]],
  ["会员", ["member", "members", "vip"]],
  ["支付", ["payment", "payments", "pay"]],
  ["付款", ["payment", "payments", "pay"]],
  ["优惠券", ["coupon", "coupons", "voucher", "vouchers"]],
  ["券", ["coupon", "coupons", "voucher"]],
  ["购物车", ["cart", "carts", "basket"]],
  ["失败", ["failed", "failure", "error"]],
  ["权限", ["permission", "permissions", "role", "roles", "access"]],
  ["租户", ["tenant", "tenants"]],
  ["会话", ["session", "sessions"]],
  ["身份", ["identity", "identities"]],
  ["审计", ["audit", "audits"]],
  ["库存", ["stock", "inventory"]],
  ["账户", ["account", "accounts"]],
  ["账号", ["account", "accounts", "login"]],
  ["退款", ["refund", "refunds"]],
  ["发票", ["invoice", "invoices"]],
  ["物流", ["shipment", "shipments", "shipping", "logistics", "delivery"]],
  ["地址", ["address", "addresses"]],
  ["门店", ["store", "stores", "shop", "branch"]],
  ["渠道", ["channel", "channels"]],
  ["金额", ["amount", "price", "total"]],
  ["状态", ["status", "state"]],
  ["日志", ["log", "logs"]],
];

const asciiStopWords = new Set([
  "the", "a", "an", "of", "for", "to", "and", "or", "in", "on", "at", "by", "with", "from",
  "is", "are", "was", "were", "be", "has", "have", "do", "does", "did", "can", "could", "will", "would",
  "where", "which", "what", "who", "how", "when", "why",
  "find", "table", "tables", "column", "columns", "field", "fields", "schema",
  "show", "me", "list", "get", "tell", "about", "related", "follow", "up", "request", "previous",
]);

const chineseStopRegex = /(?:当前|目前|现在|请问|帮我|帮忙|查看|查询|列出|找出|查找|找到|看看|显示|统计|汇总|计算|起草|生成|制作|可视化|画一张|画一个|画个|画|做一张|做一个|做个|一张|一个|图表|图形|视图|折线图|柱状图|饼图|一下|哪些|什么|怎么|如何|是否|有没有|之间|能否|能不能|可以|相关|有关|关联|连接|关系|再问|再查|换个|还有|另外|以及|数据表|字段|结构|定义|记录|数据|最近|上个月|上一个|业务月|上月|只看|只用|只使用|哪里|哪张|哪几张|这个|这些|那个|那些|和|与|跟|及|或|的|了|吗|呢|啊|呀|吧|那|这|里|中|内|表|列|按|每|个|在)/gu;

const isAsciiTerm = (term: string) => /^[a-z0-9_.-]+$/i.test(term);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function discoveryTerm(term: string) {
  const ascii = isAsciiTerm(term);
  const tokens = splitIdentifierTokens(term).map((value) => ({ value, stem: stemEnglish(value) }));
  const boundary = ascii && term.length <= 2
    ? new RegExp(`(^|[^a-z0-9_])${escapeRegex(term)}($|[^a-z0-9_])`, "i")
    : undefined;
  return { term, ascii, tokens, boundary, stem: stemEnglish(term) };
}

type DiscoveryTerm = ReturnType<typeof discoveryTerm>;

function matchesSingleAsciiToken(text: IndexedText, value: string, stem: string): boolean {
  if (value.length <= 2) return text.tokens.includes(value);
  if (text.stems.includes(stem)) return true;
  return value.length >= 4 && text.tokens.some((token) => token.startsWith(value));
}

function matchesIdentifier(text: IndexedText, { term, ascii, tokens }: DiscoveryTerm): boolean {
  if (text.lower === term) return true;
  if (!ascii) return text.lower.includes(term);
  return tokens.length > 0 && tokens.every(({ value, stem }) => matchesSingleAsciiToken(text, value, stem));
}

function matchesProse(text: IndexedText, { term, ascii, boundary, stem }: DiscoveryTerm): boolean {
  if (!text.lower) return false;
  if (!ascii) return text.lower.includes(term);
  if (boundary) return boundary.test(text.lower);
  return text.lower.includes(term) || matchesSingleAsciiToken(text, term, stem);
}

export function extractChineseTerms(question: string): { dictKeys: string[]; phrases: string[] } {
  const dictKeys = dictionary
    .filter(([word]) => question.includes(word))
    .map(([word]) => word);
  const stripped = question
    .replace(/[a-z0-9_.-]+/gi, " ")
    .replace(chineseStopRegex, " ");
  const phrases = [...new Set(
    (stripped.match(/[\u4e00-\u9fff]{2,}/gu) ?? []).filter((phrase) => !dictKeys.includes(phrase)),
  )];
  return { dictKeys, phrases };
}

export function extractQueryTerms(question: string, modelTerms: string[] = []): { directTerms: string[]; expandedTerms: string[] } {
  const asciiMatches = question.toLocaleLowerCase().match(/[a-z0-9]+(?:[._][a-z0-9]+)*/gi) ?? [];
  const asciiDirect: string[] = [];
  for (const raw of asciiMatches) {
    const lower = raw.toLocaleLowerCase();
    if (lower.includes(".") || lower.includes("_")) {
      if (!asciiStopWords.has(lower)) asciiDirect.push(lower);
      for (const part of splitIdentifierTokens(lower)) {
        if (part.length >= 2 && !asciiStopWords.has(part)) asciiDirect.push(part);
      }
    } else if (lower.length >= 2 && !asciiStopWords.has(lower)) {
      asciiDirect.push(lower);
    }
  }
  const { dictKeys, phrases } = extractChineseTerms(question);
  const directTerms = [...new Set([...asciiDirect, ...dictKeys, ...phrases])];
  const expandedRaw = [
    ...dictionary.filter(([word]) => question.includes(word)).flatMap(([, terms]) => terms),
    ...modelTerms.flatMap((term) => splitIdentifierTokens(term).filter((part) => part.length >= 2 && !asciiStopWords.has(part))),
  ];
  const expandedTerms = [...new Set(expandedRaw)].filter((term) => !directTerms.includes(term));
  return { directTerms, expandedTerms };
}

export interface DiscoveryEvidence {
  basis: "table" | "field" | "tableComment" | "fieldComment" | "confirmedNote" | "domain";
  terms: string[];
  column?: string;
  expanded: boolean;
}

export interface DiscoveryCandidate {
  table: TableDefinition;
  score: number;
  tableNameScore: number;
  personalAlias?: string;
  matchingColumns: string[];
  reasons: string[];
  evidences: DiscoveryEvidence[];
  direct: boolean;
  match: DiscoveryEvidence;
}

export function formatDiscoveryEvidence(evidence: DiscoveryEvidence, t: Translate): string {
  const prefix = t(evidence.expanded ? "agent.evidenceHypothesis" : "agent.evidenceDirect");
  const terms = evidence.terms.join(", ");
  switch (evidence.basis) {
    case "table":
      return `${prefix} · ${t("agent.evidenceTableName", { terms })}`;
    case "field":
      return `${prefix} · ${t("agent.evidenceField", { column: evidence.column ?? "", terms })}`;
    case "tableComment":
      return `${prefix} · ${t("agent.evidenceTableComment", { terms })}`;
    case "fieldComment":
      return `${prefix} · ${t("agent.evidenceFieldComment", { column: evidence.column ?? "", terms })}`;
    case "confirmedNote":
      return evidence.column
        ? `${prefix} · ${t("agent.evidenceConfirmedColumnNote", { column: evidence.column, terms })}`
        : `${prefix} · ${t("agent.evidenceConfirmedNote", { terms })}`;
    case "domain":
      return `${prefix} · ${t("agent.evidenceDomain", { terms })}`;
  }
}

interface IndexedSemantics {
  memberships: Map<string, { group: DomainGroup; name: IndexedText }[]>;
  notes: Map<TableDefinition, { name: IndexedText; column: string }[]>;
  domains: Map<string, DomainGroup>;
}

const domainIndexes = new WeakMap<DomainGroup[], WeakMap<DatabaseSnapshot, Pick<IndexedSemantics, "domains" | "memberships">>>();
const noteIndexes = new WeakMap<KnowledgeState[], WeakMap<DatabaseSnapshot, IndexedSemantics["notes"]>>();

function discoverySemantics(snapshot: DatabaseSnapshot, domains: DomainGroup[], knowledge: KnowledgeState[]): IndexedSemantics {
  let byDomain = domainIndexes.get(domains);
  if (!byDomain) {
    byDomain = new WeakMap();
    domainIndexes.set(domains, byDomain);
  }
  let domainIndex = byDomain.get(snapshot);
  if (!domainIndex) {
    domainIndex = { domains: new Map(), memberships: new Map() };
    for (const group of domains) {
      if (group.sourceId !== snapshot.sourceId) continue;
      domainIndex.domains.set(group.id, group);
      const name = indexedText(group.name);
      for (const id of new Set(group.tableKeys.map(objectId))) {
        const entries = domainIndex.memberships.get(id) ?? [];
        entries.push({ group, name });
        domainIndex.memberships.set(id, entries);
      }
    }
    byDomain.set(snapshot, domainIndex);
  }

  let byKnowledge = noteIndexes.get(knowledge);
  if (!byKnowledge) {
    byKnowledge = new WeakMap();
    noteIndexes.set(knowledge, byKnowledge);
  }
  let notes = byKnowledge.get(snapshot);
  if (!notes) {
    notes = new Map();
    const index = snapshotSearchIndex(snapshot);
    for (const state of knowledge) {
      if (state.sourceId !== snapshot.sourceId || state.status !== "confirmed" || !state.confirmation) continue;
      const owner = index.knowledgeOwner(state);
      if (!owner) continue;
      const entries = notes.get(owner) ?? [];
      entries.push({ name: indexedText(state.confirmation.finalText), column: state.objectKey.kind === "column" ? state.objectKey.name : "" });
      notes.set(owner, entries);
    }
    byKnowledge.set(snapshot, notes);
  }
  return { ...domainIndex, notes };
}

/** Entire snapshot search, independent of canvas filters. Saved annotations are intentionally absent. */
export function discoverTables(
  snapshot: DatabaseSnapshot,
  question: string,
  domains: DomainGroup[],
  includeComments: boolean,
  domainId = "",
  modelTerms: string[] = [],
  knowledge: KnowledgeState[] = [],
): DiscoveryCandidate[] {
  const requestedName = normalizeSearchText(question);
  if (!requestedName) return [];
  const index = snapshotSearchIndex(snapshot);
  const exactTier = (table: TableDefinition) => {
    const entry = index.byTable.get(table);
    return requestedName === entry?.qualified.lower ? 2 : requestedName === entry?.name.lower ? 1 : 0;
  };
  const { directTerms, expandedTerms } = extractQueryTerms(requestedName, modelTerms);
  if (!directTerms.length && !expandedTerms.length) return [];
  const termsByOrigin = [[directTerms.map(discoveryTerm), false], [expandedTerms.map(discoveryTerm), true]] as const;
  const semantics = discoverySemantics(snapshot, domains, knowledge);
  const domain = semantics.domains.get(domainId);
  if (domainId && !domain) return [];

  return index.tables.flatMap(({ table, id, name, qualified, comment, columns: indexedColumns }) => {
    const memberships = semantics.memberships.get(id) ?? [];
    if (domain && !memberships.some(({ group }) => group === domain)) return [];
    const reasons = new Set<string>();
    const evidences: DiscoveryEvidence[] = [];
    const columns = new Set<string>();
    let score = 0;
    let tableNameScore = 0;
    let fieldPoints = 0;
    let direct = false;
    let match: DiscoveryEvidence | undefined;

    const tableNameMatchedStems = new Set<string>();
    const recordEvidence = (ev: DiscoveryEvidence, label: string) => {
      if (!match || (match.expanded && !ev.expanded)) match = ev;
      evidences.push(ev);
      direct ||= !ev.expanded;
      if (ev.column) columns.add(ev.column);
      reasons.add(`${ev.expanded ? "Term hypothesis" : "Direct match"} · ${label}${ev.column ? ` ${ev.column}` : ""}: ${ev.terms.join(", ")}`);
    };

    for (const [terms, expandedTerm] of termsByOrigin) {
      const tableHits = terms.filter((term) => matchesIdentifier(name, term) || (term.term.includes(".") && matchesIdentifier(qualified, term))).map(({ term }) => term);
      if (tableHits.length) {
        const distinctStems = new Set(tableHits.map((t) => isAsciiTerm(t) ? stemEnglish(t) : t));
        for (const s of distinctStems) tableNameMatchedStems.add(s);
        const pts = (expandedTerm ? 22 : 44) * distinctStems.size;
        tableNameScore += pts;
        score += pts;
        recordEvidence({ basis: "table", terms: tableHits, expanded: expandedTerm }, "Table name");
      }
    }
    if (tableNameMatchedStems.size >= 2) {
      const bonus = 24 * (tableNameMatchedStems.size - 1);
      tableNameScore += bonus;
      score += bonus;
    }

    const proseFields: { value: IndexedText; weightDirect: number; weightExpanded: number; label: string; basis: "tableComment" | "confirmedNote" | "domain"; column: string }[] = [
      ...(includeComments ? [{ value: comment, weightDirect: 18, weightExpanded: 9, label: "Database comment", basis: "tableComment" as const, column: "" }] : []),
      ...(semantics.notes.get(table) ?? []).map(({ name, column }) => ({
        value: name,
        weightDirect: 26,
        weightExpanded: 13,
        label: "Confirmed team statement",
        basis: "confirmedNote" as const,
        column,
      })),
      ...memberships.map(({ name }) => ({ value: name, weightDirect: 12, weightExpanded: 6, label: "Domain name", basis: "domain" as const, column: "" })),
    ];

    for (const field of proseFields) {
      for (const [terms, expandedTerm] of termsByOrigin) {
        const hits = terms.filter((term) => matchesProse(field.value, term)).map(({ term }) => term);
        if (!hits.length) continue;
        score += (expandedTerm ? field.weightExpanded : field.weightDirect) * hits.length;
        recordEvidence({ basis: field.basis, terms: hits, column: field.column || undefined, expanded: expandedTerm }, field.label);
      }
    }

    // Column hits use diminishing returns capped at 20 points so wide tables do not drown out table-name matches.
    const MAX_FIELD_POINTS = 20;
    for (const { column, name, comment } of indexedColumns) {
      for (const [terms, expandedTerm] of termsByOrigin) {
        const nameHits = terms.filter((term) => matchesIdentifier(name, term)).map(({ term }) => term);
        if (nameHits.length) {
          const base = fieldPoints === 0 ? (expandedTerm ? 6 : 12) : (expandedTerm ? 1 : 2);
          const added = Math.max(0, Math.min(base, MAX_FIELD_POINTS - fieldPoints));
          fieldPoints += added;
          score += added;
          recordEvidence({ basis: "field", terms: nameHits, column: column.name, expanded: expandedTerm }, "Field");
        }
        if (includeComments && comment.lower) {
          const commentHits = terms.filter((term) => matchesProse(comment, term)).map(({ term }) => term);
          if (commentHits.length) {
            const base = fieldPoints === 0 ? (expandedTerm ? 4 : 8) : (expandedTerm ? 1 : 2);
            const added = Math.max(0, Math.min(base, MAX_FIELD_POINTS - fieldPoints));
            fieldPoints += added;
            score += added;
            recordEvidence({ basis: "fieldComment", terms: commentHits, column: column.name, expanded: expandedTerm }, "Database field comment");
          }
        }
      }
    }

    if (!match) return [];
    const tier = exactTier(table);
    if (tier === 2) { score += 10000; tableNameScore += 10000; }
    else if (tier === 1) { score += 5000; tableNameScore += 5000; }
    return [{ table, score, tableNameScore, matchingColumns: [...columns], reasons: [...reasons], evidences, direct, match }];
  }).sort((a, b) => exactTier(b.table) - exactTier(a.table) || b.score - a.score || objectId(a.table.key).localeCompare(objectId(b.table.key)));
}

export function knownRelationships(snapshot: DatabaseSnapshot, logical: LogicalRelationship[]) {
  const tables = new Map(snapshot.schemas.flatMap((s) => s.tables).map((t) => [objectId(t.key), t]));
  const relationships: KnownRelationship[] = [];
  const gaps: string[] = [];
  const valid = (r: KnownRelationship) => r.sourceColumns.length > 0 && r.sourceColumns.length === r.targetColumns.length
    && r.sourceColumns.every((c) => tables.get(objectId(r.source))?.columns.some((column) => column.name === c))
    && r.targetColumns.every((c) => tables.get(objectId(r.target))?.columns.some((column) => column.name === c));
  for (const table of tables.values()) {
    for (const fk of table.foreignKeys) {
      const r: KnownRelationship = { id: `physical|${JSON.stringify([table.key.schema, table.key.name, fk.name])}`, kind: "physical", source: table.key, target: tableKey(fk.referencedSchema, fk.referencedTable), sourceColumns: fk.columns, targetColumns: fk.referencedColumns };
      if (valid(r)) relationships.push(r);
      else gaps.push(`${objectLabel(table.key)} · ${fk.name}: endpoint table or field is missing from this snapshot.`);
    }
  }
  for (const relation of logical.filter((r) => r.sourceId === snapshot.sourceId && r.status === "active")) {
    const r: KnownRelationship = { id: `logical|${relation.id}`, kind: "logical", source: tableKey(relation.source.schema, relation.source.table), target: tableKey(relation.target.schema, relation.target.table), sourceColumns: relation.source.columns, targetColumns: relation.target.columns };
    const endpointIdentity = (item: LogicalRelationship) => JSON.stringify([item.source.schema, item.source.table, item.source.columns, item.target.schema, item.target.table, item.target.columns]);
    const compatible = valid(r) && r.sourceColumns.every((name, index) => {
      const a = tables.get(objectId(r.source))!.columns.find((c) => c.name === name)!;
      const b = tables.get(objectId(r.target))!.columns.find((c) => c.name === r.targetColumns[index])!;
      return a.typeSchema.toLowerCase() === b.typeSchema.toLowerCase() && a.typeName.toLowerCase() === b.typeName.toLowerCase();
    });
    const duplicate = logical.some((other) => other.id !== relation.id && endpointIdentity(other) === endpointIdentity(relation));
    const physical = relationships.some((p) => p.kind === "physical" && objectId(p.source) === objectId(r.source) && objectId(p.target) === objectId(r.target) && JSON.stringify(p.sourceColumns) === JSON.stringify(r.sourceColumns) && JSON.stringify(p.targetColumns) === JSON.stringify(r.targetColumns));
    const self = objectId(r.source) === objectId(r.target) && JSON.stringify(r.sourceColumns) === JSON.stringify(r.targetColumns);
    if (compatible && !duplicate && !physical && !self) relationships.push(r);
    else gaps.push(`${objectLabel(r.source)} → ${objectLabel(r.target)}: logical relationship needs review or has been superseded.`);
  }
  return { relationships: relationships.sort((a, b) => a.id.localeCompare(b.id)), gaps };
}

export interface LocalPath { tables: ObjectKey[]; relationships: KnownRelationship[] }

export interface KnownPathsResult {
  paths: LocalPath[];
  truncated: boolean;
  maxDepth: number;
}

function pathSortKey(path: LocalPath): string {
  const hops = String(path.relationships.length).padStart(2, "0");
  const logicalCount = String(path.relationships.filter((r) => r.kind === "logical").length).padStart(2, "0");
  const edgeIds = path.relationships.map((r) => r.id).join("|");
  return `${hops}:${logicalCount}:${edgeIds}`;
}

/** Enumerates simple paths up to maxDepth (including parallel FKs), deterministically sorted and capped. */
export function findKnownPaths(
  root: ObjectKey,
  target: ObjectKey,
  relationships: KnownRelationship[],
  maxDepth = 2,
  maxPaths = 8,
): KnownPathsResult {
  if (objectId(root) === objectId(target) || maxDepth < 1 || maxPaths < 1) {
    return { paths: [], truncated: false, maxDepth };
  }
  const neighbors = new Map<string, { next: ObjectKey; edge: KnownRelationship }[]>();
  for (const edge of relationships) {
    if (objectId(edge.source) === objectId(edge.target)) continue;
    for (const [from, next] of [[edge.source, edge.target], [edge.target, edge.source]] as const) {
      const id = objectId(from);
      const entries = neighbors.get(id) ?? [];
      entries.push({ next, edge });
      neighbors.set(id, entries);
    }
  }
  const targetId = objectId(target);
  const found: LocalPath[] = [];
  const seenSignatures = new Set<string>();
  const MAX_EXPLORED_FOUND = maxPaths * 4;
  let truncated = false;

  const queue: LocalPath[] = [{ tables: [root], relationships: [] }];
  for (let index = 0; index < queue.length; index++) {
    const path = queue[index];
    if (path.relationships.length >= maxDepth) continue;
    const lastId = objectId(path.tables[path.tables.length - 1]);
    const pathTableIds = new Set(path.tables.map(objectId));
    for (const { next, edge } of neighbors.get(lastId) ?? []) {
      const nextId = objectId(next);
      if (pathTableIds.has(nextId)) continue;
      const extended: LocalPath = {
        tables: [...path.tables, next],
        relationships: [...path.relationships, edge],
      };
      if (nextId === targetId) {
        const sig = extended.relationships.map((r) => r.id).join("|");
        if (!seenSignatures.has(sig)) {
          seenSignatures.add(sig);
          found.push(extended);
          if (found.length > MAX_EXPLORED_FOUND) {
            truncated = true;
            break;
          }
        }
      } else if (extended.relationships.length < maxDepth) {
        queue.push(extended);
      }
    }
    if (truncated) break;
  }

  found.sort((a, b) => pathSortKey(a).localeCompare(pathSortKey(b)));
  if (found.length > maxPaths) truncated = true;
  return { paths: found.slice(0, maxPaths), truncated, maxDepth };
}

export function findKnownPath(root: ObjectKey, target: ObjectKey, relationships: KnownRelationship[], maxDepth = 2): LocalPath | undefined {
  return findKnownPaths(root, target, relationships, maxDepth, 1).paths[0];
}

export function findSelfRelationships(tableKeyInput: ObjectKey, relationships: KnownRelationship[]): KnownRelationship[] {
  const id = objectId(tableKeyInput);
  return relationships.filter((r) => objectId(r.source) === id && objectId(r.target) === id);
}

export function hasParallelEdgesBetween(tables: ObjectKey[], relationships: KnownRelationship[]): boolean {
  const included = new Set(tables.map(objectId));
  const pairCounts = new Map<string, number>();
  for (const r of relationships) {
    const a = objectId(r.source);
    const b = objectId(r.target);
    if (a === b || !included.has(a) || !included.has(b)) continue;
    const pair = a < b ? `${a}|${b}` : `${b}|${a}`;
    const count = (pairCounts.get(pair) ?? 0) + 1;
    if (count > 1) return true;
    pairCounts.set(pair, count);
  }
  return false;
}

export interface ColumnNameClue {
  sourceTable: ObjectKey;
  sourceColumn: string;
  targetTable: ObjectKey;
  targetColumn: string;
  reason: "sharedKeyColumn" | "tablePrefixId";
}

/** Unconfirmed structural clues based on column naming only. Never treated as confirmed relationships. */
export function findColumnNameClues(source: TableDefinition, target: TableDefinition): ColumnNameClue[] {
  if (objectId(source.key) === objectId(target.key)) return [];
  const clues: ColumnNameClue[] = [];
  const seen = new Set<string>();
  const add = (clue: ColumnNameClue) => {
    const key = `${objectId(clue.sourceTable)}.${clue.sourceColumn}|${objectId(clue.targetTable)}.${clue.targetColumn}`;
    if (!seen.has(key)) { seen.add(key); clues.push(clue); }
  };
  const sourceStem = stemEnglish(source.key.name);
  const targetStem = stemEnglish(target.key.name);
  const sourceCols = new Map(source.columns.map((c) => [c.name.toLocaleLowerCase(), c.name]));
  const targetCols = new Map(target.columns.map((c) => [c.name.toLocaleLowerCase(), c.name]));

  // e.g. orders.id <-> orders_goods.order_id / orders_id
  for (const [parent, child, parentStem, parentCols, childCols] of [
    [source, target, sourceStem, sourceCols, targetCols],
    [target, source, targetStem, targetCols, sourceCols],
  ] as const) {
    const pkCol = parentCols.get("id") ?? parentCols.get(`${parentStem}_id`) ?? parentCols.get(`${parent.key.name.toLocaleLowerCase()}_id`);
    if (pkCol) {
      for (const candidateName of [`${parentStem}_id`, `${parent.key.name.toLocaleLowerCase()}_id`, `${parentStem}id`]) {
        const childCol = childCols.get(candidateName);
        if (childCol) {
          add({ sourceTable: child.key, sourceColumn: childCol, targetTable: parent.key, targetColumn: pkCol, reason: "tablePrefixId" });
        }
      }
    }
  }
  // Shared non-generic key column names (e.g. order_id, tenant_id, user_id)
  const generic = new Set(["id", "created_at", "updated_at", "deleted_at", "status", "state", "type", "name", "code", "remark", "note", "version"]);
  for (const [lower, name] of sourceCols) {
    if (generic.has(lower)) continue;
    const matchTarget = targetCols.get(lower);
    if (matchTarget && (lower.endsWith("_id") || lower.endsWith("_no") || lower.endsWith("_code") || lower.endsWith("_uuid") || lower.endsWith("_key"))) {
      add({ sourceTable: source.key, sourceColumn: name, targetTable: target.key, targetColumn: matchTarget, reason: "sharedKeyColumn" });
    }
  }
  return clues.slice(0, 6);
}

export function neighborhood(snapshot: DatabaseSnapshot, root: ObjectKey, relationships: KnownRelationship[], depth: number, path?: LocalPath) {
  const keys = new Set([objectId(root)]);
  for (let hop = 0; hop < depth; hop++) {
    const before = new Set(keys);
    for (const edge of relationships) {
      if (before.has(objectId(edge.source))) keys.add(objectId(edge.target));
      if (before.has(objectId(edge.target))) keys.add(objectId(edge.source));
    }
  }
  // Preserve the selected complete path even when a dense neighborhood is truncated.
  const ordered = [...new Set([objectId(root), ...(path?.tables.map(objectId) ?? []), ...keys])];
  const included = new Set(ordered.slice(0, 100));
  return { omitted: Math.max(0, ordered.length - included.size), snapshot: { ...snapshot, schemas: snapshot.schemas.map((schema) => ({ ...schema, views: [], enums: [], tables: schema.tables.filter((table) => included.has(objectId(table.key))) })) } };
}
