import type { DatabaseType, QueryExecutionResult } from "../../platform/types";

export interface ExplainPlanNode {
  id: string;
  nodeType: string;
  joinType?: string;
  relation?: string;
  indexName?: string;
  details: string[];
  estimatedRows?: number;
  actualRows?: number;
  loops?: number;
  totalCost?: number;
  exclusiveCost?: number;
  actualTotalTimeMs?: number;
  exclusiveTimeMs?: number;
  sharePercent?: number;
  warning?: "seqScan" | "highShare";
  rawProperties: Record<string, unknown>;
  children: ExplainPlanNode[];
}

export interface ParsedExplainPlan {
  dialect: "postgreSql" | "mySql" | "sqlite";
  metricKind: "actualTime" | "cost" | "structural";
  planningTimeMs?: number;
  executionTimeMs?: number;
  totalCost?: number;
  roots: ExplainPlanNode[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function extractSinglePayload(result: QueryExecutionResult): unknown {
  if (result.columns.length !== 1 || result.rows.length === 0) return undefined;
  const colName = result.columns[0].name.toLowerCase();
  const isExplainCol = colName === "query plan" || colName === "explain" || colName.includes("plan");
  if (!isExplainCol) return undefined;

  if (result.rows.length === 1) {
    const cell = result.rows[0][0];
    if (cell.kind === "json") {
      if (cell.raw && !cell.truncated) {
        try {
          return JSON.parse(cell.raw);
        } catch {
          return cell.value;
        }
      }
      return cell.value;
    }
    if (cell.kind === "text" && !cell.truncated) {
      const trimmed = cell.value.trim();
      if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        try {
          return JSON.parse(trimmed);
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  // Some drivers return JSON plan split line-by-line across multiple rows
  const lines: string[] = [];
  for (const row of result.rows) {
    const cell = row[0];
    if (cell.kind === "text" && !cell.truncated) lines.push(cell.value);
    else return undefined;
  }
  const joined = lines.join("\n").trim();
  if (!joined.startsWith("[") && !joined.startsWith("{")) return undefined;
  try {
    return JSON.parse(joined);
  } catch {
    return undefined;
  }
}

function parsePgNode(
  raw: Record<string, unknown>,
  pathId: string,
): ExplainPlanNode {
  const nodeType = asString(raw["Node Type"]) ?? "Plan Node";
  const joinType = asString(raw["Join Type"]);
  const relationName = asString(raw["Relation Name"]);
  const cteName = asString(raw["CTE Name"]);
  const subplanName = asString(raw["Subplan Name"]);
  const parentRel = asString(raw["Parent Relationship"]);
  const alias = asString(raw["Alias"]);
  const baseRelation = relationName ?? cteName;
  const relation = baseRelation && alias && alias !== baseRelation
    ? `${baseRelation} ${alias}`
    : baseRelation ?? alias;
  const indexName = asString(raw["Index Name"]);
  const details: string[] = [];
  if (subplanName) details.push(subplanName);
  else if (parentRel && parentRel !== "Outer" && parentRel !== "Inner") details.push(parentRel);
  if (relation) details.push(relation);
  if (indexName) details.push(`index ${indexName}`);

  const detailFields: Array<[string, string]> = [
    ["Index Cond", "Index Cond"],
    ["Hash Cond", "Hash Cond"],
    ["Merge Cond", "Merge Cond"],
    ["Join Filter", "Join Filter"],
    ["Filter", "Filter"],
    ["Recheck Cond", "Recheck Cond"],
    ["Sort Key", "Sort Key"],
    ["Group Key", "Group Key"],
    ["Cache Key", "Cache Key"],
  ];
  for (const [key, label] of detailFields) {
    const val = raw[key];
    if (typeof val === "string" && val.trim()) {
      details.push(`${label}: ${val}`);
    } else if (Array.isArray(val) && val.length > 0) {
      details.push(`${label}: ${val.map(String).join(", ")}`);
    }
  }

  const rawPlans = Array.isArray(raw["Plans"]) ? raw["Plans"] : [];
  const children: ExplainPlanNode[] = [];
  rawPlans.forEach((child, idx) => {
    const childRec = asRecord(child);
    if (childRec) children.push(parsePgNode(childRec, `${pathId}.${idx}`));
  });

  const loops = asNumber(raw["Actual Loops"]) ?? 1;
  const totalCost = asNumber(raw["Total Cost"]);
  const actualSingleMs = asNumber(raw["Actual Total Time"]);
  const actualTotalTimeMs = actualSingleMs !== undefined ? actualSingleMs * loops : undefined;

  const childCostSum = children.reduce((sum, child) => sum + (child.totalCost ?? 0), 0);
  const exclusiveCost = totalCost !== undefined ? Math.max(0, totalCost - childCostSum) : undefined;

  const childTimeSum = children.reduce((sum, child) => sum + (child.actualTotalTimeMs ?? 0), 0);
  const exclusiveTimeMs = actualTotalTimeMs !== undefined
    ? Math.max(0, actualTotalTimeMs - childTimeSum)
    : undefined;

  const rawProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k !== "Plans") rawProps[k] = v;
  }

  return {
    id: pathId,
    nodeType,
    joinType,
    relation,
    indexName,
    details,
    estimatedRows: asNumber(raw["Plan Rows"]),
    actualRows: asNumber(raw["Actual Rows"]),
    loops: asNumber(raw["Actual Loops"]),
    totalCost,
    exclusiveCost,
    actualTotalTimeMs,
    exclusiveTimeMs,
    rawProperties: rawProps,
    children,
  };
}

function assignShares(
  nodes: ExplainPlanNode[],
  totalMetric: number,
  metricKind: "actualTime" | "cost",
) {
  const visit = (node: ExplainPlanNode) => {
    const exclusive = metricKind === "actualTime" ? node.exclusiveTimeMs : node.exclusiveCost;
    if (exclusive !== undefined && totalMetric > 0) {
      node.sharePercent = Math.min(100, Math.max(0, (exclusive / totalMetric) * 100));
    } else {
      node.sharePercent = 0;
    }
    if (/seq scan|full table scan|^scan /i.test(node.nodeType)) {
      node.warning = "seqScan";
    } else if ((node.sharePercent ?? 0) >= 40) {
      node.warning = "highShare";
    }
    node.children.forEach(visit);
  };
  nodes.forEach(visit);
}

function parsePgExplain(payload: unknown): ParsedExplainPlan | undefined {
  const rootObj = Array.isArray(payload) ? asRecord(payload[0]) : asRecord(payload);
  if (!rootObj) return undefined;
  const planObj = asRecord(rootObj["Plan"]);
  if (!planObj || !asString(planObj["Node Type"])) return undefined;

  const planningTimeMs = asNumber(rootObj["Planning Time"]);
  const executionTimeMs = asNumber(rootObj["Execution Time"]);
  const hasActual = asNumber(planObj["Actual Total Time"]) !== undefined;
  const rootNode = parsePgNode(planObj, "0");

  const metricKind = hasActual ? "actualTime" : "cost";
  const totalMetric = metricKind === "actualTime"
    ? (rootNode.actualTotalTimeMs ?? executionTimeMs ?? 0)
    : (rootNode.totalCost ?? 0);

  // Use sum of exclusive metrics if root total is smaller due to parallel workers/loops
  const sumExclusive = (node: ExplainPlanNode): number => {
    const val = metricKind === "actualTime" ? (node.exclusiveTimeMs ?? 0) : (node.exclusiveCost ?? 0);
    return val + node.children.reduce((acc, child) => acc + sumExclusive(child), 0);
  };
  const denominator = Math.max(totalMetric, sumExclusive(rootNode));
  assignShares([rootNode], denominator, metricKind);

  return {
    dialect: "postgreSql",
    metricKind,
    planningTimeMs,
    executionTimeMs,
    totalCost: rootNode.totalCost,
    roots: [rootNode],
  };
}

function parseMysqlTableNode(raw: Record<string, unknown>, pathId: string): ExplainPlanNode {
  const tableName = asString(raw["table_name"]) ?? "table";
  const accessType = asString(raw["access_type"]) ?? "scan";
  const key = asString(raw["key"]);
  const costInfo = asRecord(raw["cost_info"]);
  const readCost = asNumber(costInfo?.["read_cost"]) ?? 0;
  const evalCost = asNumber(costInfo?.["eval_cost"]) ?? 0;
  const exclusiveCost = readCost + evalCost;
  const prefixCost = asNumber(costInfo?.["prefix_cost"]) ?? exclusiveCost;

  const isFullScan = accessType.toUpperCase() === "ALL";
  const nodeType = isFullScan
    ? "Full Table Scan"
    : accessType.toLowerCase() === "index"
      ? "Index Scan"
      : `Index Lookup (${accessType})`;

  const details: string[] = [tableName];
  if (key) details.push(`index ${key}`);
  const attachedCond = asString(raw["attached_condition"]);
  if (attachedCond) details.push(`Filter: ${attachedCond}`);

  const children: ExplainPlanNode[] = [];
  const materialized = asRecord(raw["materialized_from_subquery"]);
  const subBlock = asRecord(materialized?.["query_block"]);
  if (subBlock) {
    children.push(parseMysqlQueryBlock(subBlock, `${pathId}.0`));
  }
  const attachedSubs = raw["attached_subqueries"];
  if (Array.isArray(attachedSubs)) {
    attachedSubs.forEach((entry, idx) => {
      const entryBlock = asRecord(asRecord(entry)?.["query_block"]);
      if (entryBlock) {
        children.push(parseMysqlQueryBlock(entryBlock, `${pathId}.sub.${idx}`));
      }
    });
  }

  return {
    id: pathId,
    nodeType,
    relation: tableName,
    indexName: key,
    details,
    estimatedRows: asNumber(raw["rows_examined_per_scan"]) ?? asNumber(raw["rows_produced_per_join"]),
    totalCost: prefixCost,
    exclusiveCost,
    rawProperties: raw,
    children,
  };
}

function sumSubtreeExclusiveCost(node: ExplainPlanNode): number {
  return (node.exclusiveCost ?? 0)
    + node.children.reduce((acc, child) => acc + sumSubtreeExclusiveCost(child), 0);
}

function parseMysqlQueryBlock(block: Record<string, unknown>, pathId: string): ExplainPlanNode {
  const costInfo = asRecord(block["cost_info"]);
  const queryCost = asNumber(costInfo?.["query_cost"]);
  const selectId = asNumber(block["select_id"]);
  const children: ExplainPlanNode[] = [];

  const collectInner = (container: Record<string, unknown>, baseId: string): ExplainPlanNode[] => {
    const nodes: ExplainPlanNode[] = [];
    const unionResult = asRecord(container["union_result"]);
    if (unionResult) {
      const specs = Array.isArray(unionResult["query_specifications"])
        ? unionResult["query_specifications"]
        : [];
      const unionChildren: ExplainPlanNode[] = [];
      specs.forEach((spec, idx) => {
        const specBlock = asRecord(asRecord(spec)?.["query_block"]);
        if (specBlock) unionChildren.push(parseMysqlQueryBlock(specBlock, `${baseId}.u.${idx}`));
      });
      nodes.push({
        id: `${baseId}.union`,
        nodeType: "Union",
        details: unionResult["using_temporary_table"] ? ["Using temporary"] : [],
        exclusiveCost: 0,
        rawProperties: unionResult,
        children: unionChildren,
      });
      return nodes;
    }
    const ordering = asRecord(container["ordering_operation"]);
    if (ordering) {
      const inner = collectInner(ordering, `${baseId}.ord`);
      nodes.push({
        id: `${baseId}.ordering`,
        nodeType: ordering["using_filesort"] ? "Sort (Filesort)" : "Ordering",
        details: ordering["using_temporary_table"] ? ["Using temporary"] : [],
        exclusiveCost: asNumber(asRecord(ordering["cost_info"])?.["sort_cost"]) ?? 0,
        rawProperties: ordering,
        children: inner,
      });
      return nodes;
    }
    const dupRemoval = asRecord(container["duplicates_removal"]);
    if (dupRemoval) {
      const inner = collectInner(dupRemoval, `${baseId}.dup`);
      nodes.push({
        id: `${baseId}.distinct`,
        nodeType: "Distinct",
        details: dupRemoval["using_temporary_table"] ? ["Using temporary"] : [],
        exclusiveCost: 0,
        rawProperties: dupRemoval,
        children: inner,
      });
      return nodes;
    }
    const windowing = asRecord(container["windowing"]);
    if (windowing) {
      const inner = collectInner(windowing, `${baseId}.win`);
      nodes.push({
        id: `${baseId}.windowing`,
        nodeType: "Windowing",
        details: windowing["using_temporary_table"] ? ["Using temporary"] : [],
        exclusiveCost: 0,
        rawProperties: windowing,
        children: inner,
      });
      return nodes;
    }
    const bufferResult = asRecord(container["buffer_result"]);
    if (bufferResult) {
      const inner = collectInner(bufferResult, `${baseId}.buf`);
      nodes.push({
        id: `${baseId}.buffer`,
        nodeType: "Buffer Result",
        details: bufferResult["using_temporary_table"] ? ["Using temporary"] : [],
        exclusiveCost: 0,
        rawProperties: bufferResult,
        children: inner,
      });
      return nodes;
    }
    const grouping = asRecord(container["grouping_operation"]);
    if (grouping) {
      const inner = collectInner(grouping, `${baseId}.grp`);
      nodes.push({
        id: `${baseId}.grouping`,
        nodeType: "Group Aggregate",
        details: grouping["using_temporary_table"] ? ["Using temporary"] : [],
        exclusiveCost: 0,
        rawProperties: grouping,
        children: inner,
      });
      return nodes;
    }
    const nestedLoop = container["nested_loop"];
    if (Array.isArray(nestedLoop)) {
      const loopChildren: ExplainPlanNode[] = [];
      nestedLoop.forEach((entry, idx) => {
        const entryRec = asRecord(entry);
        const tableRec = asRecord(entryRec?.["table"]);
        if (tableRec) loopChildren.push(parseMysqlTableNode(tableRec, `${baseId}.nl.${idx}`));
      });
      nodes.push({
        id: `${baseId}.nested_loop`,
        nodeType: "Nested Loop",
        details: [`${loopChildren.length} tables`],
        exclusiveCost: 0,
        rawProperties: { tables: loopChildren.length },
        children: loopChildren,
      });
      return nodes;
    }
    const singleTable = asRecord(container["table"]);
    if (singleTable) {
      nodes.push(parseMysqlTableNode(singleTable, `${baseId}.tbl`));
    }
    return nodes;
  };

  children.push(...collectInner(block, pathId));
  const attachedSubs = block["attached_subqueries"];
  if (Array.isArray(attachedSubs)) {
    attachedSubs.forEach((entry, idx) => {
      const entryBlock = asRecord(asRecord(entry)?.["query_block"]);
      if (entryBlock) {
        children.push(parseMysqlQueryBlock(entryBlock, `${pathId}.sub.${idx}`));
      }
    });
  }
  const childSum = children.reduce((acc, c) => acc + sumSubtreeExclusiveCost(c), 0);
  const exclusiveCost = queryCost !== undefined ? Math.max(0, queryCost - childSum) : 0;

  return {
    id: pathId,
    nodeType: selectId !== undefined ? `Query Block #${selectId}` : "Query Block",
    details: queryCost !== undefined ? [`cost ${queryCost.toFixed(2)}`] : [],
    totalCost: queryCost,
    exclusiveCost,
    rawProperties: costInfo ?? {},
    children,
  };
}

function parseMysqlExplain(payload: unknown): ParsedExplainPlan | undefined {
  const rootObj = asRecord(payload);
  const queryBlock = asRecord(rootObj?.["query_block"]);
  if (!queryBlock) return undefined;

  const rootNode = parseMysqlQueryBlock(queryBlock, "0");
  const totalMetric = Math.max(rootNode.totalCost ?? 0, sumSubtreeExclusiveCost(rootNode));
  assignShares([rootNode], totalMetric, "cost");

  return {
    dialect: "mySql",
    metricKind: "cost",
    totalCost: rootNode.totalCost,
    roots: [rootNode],
  };
}

function parseSqliteExplain(result: QueryExecutionResult): ParsedExplainPlan | undefined {
  if (result.columns.length !== 4 || result.rows.length === 0) return undefined;
  const names = result.columns.map((c) => c.name.toLowerCase());
  const isModern = names[0] === "id" && names[1] === "parent" && names[2] === "notused" && names[3] === "detail";
  const isLegacy = names[0] === "selectid" && names[1] === "order" && names[2] === "from" && names[3] === "detail";
  if (!isModern && !isLegacy) return undefined;

  const idIdx = 0;
  const parentIdx = 1;
  const detailIdx = 3;

  const byId = new Map<string, ExplainPlanNode>();
  const parentMap = new Map<string, string>();
  const orderedIds: string[] = [];

  for (let index = 0; index < result.rows.length; index += 1) {
    const row = result.rows[index];
    const idCell = row[idIdx];
    const parentCell = row[parentIdx];
    const detailCell = row[detailIdx];
    if (
      (idCell.kind !== "number" && !(idCell.kind === "text" && /^\d+$/.test(idCell.value.trim())))
      || (parentCell.kind !== "number" && !(parentCell.kind === "text" && /^\d+$/.test(parentCell.value.trim())))
      || detailCell.kind !== "text"
    ) {
      return undefined;
    }
    const rawId = String(idCell.value).trim();
    const id = byId.has(rawId) ? `${rawId}#${index}` : rawId;
    const parent = String(parentCell.value).trim();
    const detail = detailCell.value;
    const isScan = /^SCAN\b/i.test(detail);
    const isSearch = /^SEARCH\b/i.test(detail);
    const nodeType = isScan ? "Table Scan" : isSearch ? "Index Search" : "Plan Step";

    byId.set(id, {
      id,
      nodeType,
      details: detail ? [detail] : [],
      warning: isScan ? "seqScan" : undefined,
      rawProperties: { id: rawId, parent, detail },
      children: [],
    });
    parentMap.set(id, parent);
    orderedIds.push(id);
  }

  const wouldCreateCycle = (candidateParentId: string, childId: string): boolean => {
    let cursor: string | undefined = candidateParentId;
    const seen = new Set<string>([childId]);
    while (cursor !== undefined) {
      if (seen.has(cursor)) return true;
      seen.add(cursor);
      const next = parentMap.get(cursor);
      cursor = next && byId.has(next) ? next : undefined;
    }
    return false;
  };

  const roots: ExplainPlanNode[] = [];
  for (const id of orderedIds) {
    const node = byId.get(id)!;
    const parentId = parentMap.get(id);
    const parentNode = parentId && isModern ? byId.get(parentId) : undefined;
    if (parentNode && parentNode !== node && !wouldCreateCycle(parentNode.id, id)) {
      parentNode.children.push(node);
    } else {
      roots.push(node);
    }
  }

  return {
    dialect: "sqlite",
    metricKind: "structural",
    roots,
  };
}

export function parseExplainResult(
  result?: QueryExecutionResult,
  dialect?: DatabaseType,
): ParsedExplainPlan | undefined {
  if (!result || result.rows.length === 0) return undefined;
  if (!dialect || dialect === "sqlite") {
    const sqlitePlan = parseSqliteExplain(result);
    if (sqlitePlan) return sqlitePlan;
  }

  const payload = extractSinglePayload(result);
  if (!payload) return undefined;
  if (dialect === "postgreSql") return parsePgExplain(payload);
  if (dialect === "mySql") return parseMysqlExplain(payload);
  return parsePgExplain(payload) ?? parseMysqlExplain(payload);
}

function stripLeadingSqlComments(sql: string): string {
  let rest = sql;
  while (true) {
    rest = rest.trimStart();
    if (rest.startsWith("--")) {
      const nl = rest.indexOf("\n");
      rest = nl >= 0 ? rest.slice(nl + 1) : "";
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2);
      if (end < 0) return "";
      rest = rest.slice(end + 2);
      continue;
    }
    return rest;
  }
}

export function buildExplainStatement(sql: string, dialect: DatabaseType): string | undefined {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  const effective = stripLeadingSqlComments(trimmed);
  if (!effective) return undefined;
  if (/^explain\b/i.test(effective)) return trimmed;
  if (dialect === "postgreSql") return `EXPLAIN (FORMAT JSON) ${trimmed}`;
  if (dialect === "mySql") return `EXPLAIN FORMAT=JSON ${trimmed}`;
  return `EXPLAIN QUERY PLAN ${trimmed}`;
}

export function formatSharePercent(share?: number): string {
  if (share === undefined || !Number.isFinite(share)) return "";
  if (share > 0 && share < 1) return "<1%";
  return `${Math.round(share)}%`;
}
