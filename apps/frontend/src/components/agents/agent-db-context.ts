import type { LocalContextSummary } from "../../platform/local-context-summary";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type {
  DatabaseInfo,
  DatabaseSnapshot,
  LogicalRelationship,
  ObjectAnnotation,
  SavedView,
  SemanticBundle,
  TableDefinition,
} from "../../platform/types";
import type { AgentContextItemSummary } from "../code-view/agents/agent-types";

export const MAX_DB_CONTEXT_CHARS = 12_000;

const UNTRUSTED_DB_CLOSE_RE = /<\/untrusted_db_metadata\s*>/gi;

function escapeXmlAttr(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

/**
 * Wraps compiled database schema metadata in a symmetric untrusted-data XML boundary
 * (escaping any closing tags in table/column comments) so comments cannot inject instructions.
 */
export function wrapUntrustedDbMetadata(sourceLabel: string, markdown: string): string {
  const trimmed = markdown.trim();
  if (!trimmed) return "";
  const safeSource = escapeXmlAttr(sourceLabel || "database");
  const safeBody = trimmed.replace(UNTRUSTED_DB_CLOSE_RE, "&lt;/untrusted_db_metadata&gt;");
  return `<untrusted_db_metadata source="${safeSource}">\n${safeBody}\n</untrusted_db_metadata>`;
}

/**
 * Water-filling fair budget allocator: splits total budget evenly across items and
 * redistributes unused remainder from smaller items to larger items so one wide
 * table cannot starve smaller tables or semantics.
 */
export function allocateBudgetFairly(sizes: readonly number[], budget: number): number[] {
  const alloc = sizes.map(() => 0);
  if (budget <= 0 || sizes.length === 0) return alloc;
  let active = sizes.map((_, idx) => idx).filter((idx) => sizes[idx] > 0);
  let remaining = Math.floor(budget);

  while (active.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / active.length);
    if (share === 0) {
      for (const idx of active) {
        if (remaining <= 0) break;
        if (alloc[idx] < sizes[idx]) {
          alloc[idx] += 1;
          remaining -= 1;
        }
      }
      break;
    }
    const nextActive: number[] = [];
    for (const idx of active) {
      const need = sizes[idx] - alloc[idx];
      const grant = Math.min(need, share);
      alloc[idx] += grant;
      remaining -= grant;
      if (grant < need) {
        nextActive.push(idx);
      }
    }
    active = nextActive;
  }
  return alloc;
}

export interface AgentDbContextSelection {
  selectedViewIds: string[];
  selectedTableIds: string[];
  selectedOntologyIds: string[];
  includeVirtualRelationships: boolean;
  includeLocalContext?: boolean;
}

export const EMPTY_DB_CONTEXT_SELECTION: AgentDbContextSelection = {
  selectedViewIds: [],
  selectedTableIds: [],
  selectedOntologyIds: [],
  includeVirtualRelationships: true,
  includeLocalContext: false,
};

export interface CompiledAgentDbContext {
  markdown: string;
  summary: AgentContextItemSummary[];
  charCount: number;
  truncated: boolean;
  selectedTableCount: number;
  resolvedTableKeys: string[];
  localTableCount: number;
  localJoinCount: number;
  attachmentDetail: string;
  logicalDatabaseName: string | null;
}

export function formatTableId(schema: string, name: string): string {
  const identifier = (value: string) => /[."]/.test(value) || value.trim() !== value
    ? `"${value.replaceAll('"', '""')}"`
    : value;
  return `${identifier(schema)}.${identifier(name)}`;
}

/**
 * Return only a logical database name — never expose absolute local paths (e.g. SQLite file paths)
 * or connection strings / credentials.
 */
export function sanitizeLogicalDatabaseName(
  name: string | null | undefined,
  databaseType: DatabaseInfo["databaseType"],
): string {
  const raw = (name ?? "").trim();
  if (!raw) return databaseType;
  if (databaseType === "sqlite" || raw.includes("/") || raw.includes("\\")) {
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    return parts[parts.length - 1] ?? "sqlite";
  }
  return raw;
}

export function listSnapshotTables(snapshot: DatabaseSnapshot | undefined): TableDefinition[] {
  if (!snapshot) return [];
  return snapshot.schemas.flatMap((schema) => schema.tables);
}

function resolveViewTableIds(
  view: SavedView,
  tableMap: ReadonlyMap<string, TableDefinition>,
  activeLogicalRelationships: readonly LogicalRelationship[],
): string[] {
  const result = new Set<string>();
  const frontier = new Set<string>();
  for (const key of view.rootTableKeys) {
    const id = formatTableId(key.schema, key.name);
    if (tableMap.has(id)) {
      result.add(id);
      frontier.add(id);
    }
  }
  const depth = Math.max(0, Math.min(view.relationshipDepth, 2));
  for (let hop = 0; hop < depth && frontier.size > 0; hop += 1) {
    const nextFrontier = new Set<string>();
    for (const id of frontier) {
      const table = tableMap.get(id);
      if (table) {
        for (const fk of table.foreignKeys) {
          const refId = formatTableId(fk.referencedSchema, fk.referencedTable);
          if (tableMap.has(refId) && !result.has(refId)) {
            result.add(refId);
            nextFrontier.add(refId);
          }
        }
      }
      for (const rel of activeLogicalRelationships) {
        const srcId = formatTableId(rel.source.schema, rel.source.table);
        const tgtId = formatTableId(rel.target.schema, rel.target.table);
        if (srcId === id && tableMap.has(tgtId) && !result.has(tgtId)) {
          result.add(tgtId);
          nextFrontier.add(tgtId);
        } else if (tgtId === id && tableMap.has(srcId) && !result.has(srcId)) {
          result.add(srcId);
          nextFrontier.add(srcId);
        }
      }
    }
    frontier.clear();
    for (const nextId of nextFrontier) frontier.add(nextId);
  }
  return [...result];
}

function truncateMarkdown(text: string, budget: number): string {
  const suffix = "\n...(truncated)";
  const marker = budget >= suffix.length ? suffix : "";
  const end = Math.max(0, budget - marker.length);
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end) + marker;
}

function formatTableMarkdownWithBudget(
  table: TableDefinition,
  annotation: ObjectAnnotation | undefined,
  maxChars?: number,
): { markdown: string; truncated: boolean } {
  const id = formatTableId(table.key.schema, table.key.name);
  const pkSet = new Set(table.primaryKey?.columns ?? []);
  const headerLine = (() => {
    let line = `- **${id}**`;
    const metaNotes: string[] = [];
    if (annotation?.description?.trim()) metaNotes.push(annotation.description.trim());
    else if (table.comment?.trim()) metaNotes.push(table.comment.trim());
    if (annotation?.tags && annotation.tags.length > 0) {
      metaNotes.push(`tags: ${annotation.tags.join(", ")}`);
    }
    if (metaNotes.length > 0) {
      line += ` — ${metaNotes.join(" | ")}`;
    }
    return line;
  })();

  const columnLines = table.columns.map((col) => {
    const flags: string[] = [col.formattedType || col.typeName];
    if (pkSet.has(col.name)) flags.push("PK");
    if (!col.nullable) flags.push("NOT NULL");
    const comment = col.comment?.trim() ? ` — ${col.comment.trim()}` : "";
    return {
      isPk: pkSet.has(col.name),
      line: `  - \`${col.name}\` (${flags.join(", ")})${comment}`,
    };
  });

  const fkLines = table.foreignKeys.map(
    (fk) =>
      `  - FK \`${fk.columns.join(", ")}\` -> \`${fk.referencedSchema}.${fk.referencedTable}(${fk.referencedColumns.join(", ")})\``,
  );

  const fullMarkdown = [headerLine, ...columnLines.map((c) => c.line), ...fkLines].join("\n");
  if (maxChars === undefined || fullMarkdown.length <= maxChars) {
    return { markdown: fullMarkdown, truncated: false };
  }

  // Keep table header + PK columns + FKs intact first, then fill remaining non-PK columns within budget.
  const pkLines = columnLines.filter((c) => c.isPk).map((c) => c.line);
  const nonPkLines = columnLines.filter((c) => !c.isPk).map((c) => c.line);
  const baseLines = [headerLine, ...pkLines];
  const tailLines = [...fkLines];
  const baseSize = [...baseLines, ...tailLines].join("\n").length;

  const keptNonPk: string[] = [];
  let used = baseSize;
  for (let i = 0; i < nonPkLines.length; i += 1) {
    const remainingAfterThis = nonPkLines.length - i - 1;
    const omissionReserve = remainingAfterThis > 0
      ? `\n  - ...(${remainingAfterThis} column(s) omitted)`.length
      : 0;
    const candidate = nonPkLines[i];
    if (used + 1 + candidate.length + omissionReserve <= maxChars) {
      keptNonPk.push(candidate);
      used += 1 + candidate.length;
    } else {
      break;
    }
  }

  const omittedCount = nonPkLines.length - keptNonPk.length;
  const finalLines = [...baseLines, ...keptNonPk];
  if (omittedCount > 0) {
    finalLines.push(`  - ...(${omittedCount} column(s) omitted)`);
  }
  finalLines.push(...tailLines);
  const assembled = finalLines.join("\n");
  if (assembled.length > maxChars) {
    return { markdown: truncateMarkdown(assembled, maxChars), truncated: true };
  }
  return { markdown: assembled, truncated: true };
}

function formatOntologyMarkdown(entry: ConfirmedDefinition): string {
  const def = entry.definition;
  const orderTable = formatTableId(def.order.table.schema, def.order.table.name);
  const payTable = formatTableId(def.payment.table.schema, def.payment.table.name);
  const lines = [
    `- **${def.name}** (rev ${entry.revision}, tz: ${def.timeZone})`,
    `  - Order: \`${orderTable}.${def.order.idColumn}\` (${def.order.name})`,
    `  - Payment: \`${payTable}.${def.payment.orderIdColumn}\` -> status \`${def.payment.statusColumn} = '${def.payment.successValue}'\`, time \`${def.payment.paidAtColumn}\``,
  ];
  return lines.join("\n");
}

function formatLocalContextSection(
  localContext: LocalContextSummary | undefined,
  tableMap: ReadonlyMap<string, TableDefinition>,
): { markdown: string; summaryText: string; tableCount: number; joinCount: number } | null {
  if (!localContext?.hasAny) return null;
  // LocalContextSummary formats table refs as `${schema}.${name}` without quoting,
  // while tableMap uses `formatTableId(schema, name)` which quotes dotted/special identifiers.
  const aliasToCanonical = new Map<string, string>();
  for (const [canonicalId, table] of tableMap.entries()) {
    aliasToCanonical.set(canonicalId, canonicalId);
    const unquoted = `${table.key.schema}.${table.key.name}`;
    if (!aliasToCanonical.has(unquoted)) {
      aliasToCanonical.set(unquoted, canonicalId);
    }
  }
  const resolveId = (id: string) => aliasToCanonical.get(id);

  const working: string[] = [];
  const workingSet = new Set<string>();
  for (const rawId of localContext.workingTables) {
    const resolved = resolveId(rawId);
    if (resolved && !workingSet.has(resolved)) {
      workingSet.add(resolved);
      working.push(resolved);
    }
  }
  const frequent: string[] = [];
  const frequentSet = new Set<string>();
  for (const rawId of localContext.frequentTables) {
    const resolved = resolveId(rawId);
    if (resolved && !workingSet.has(resolved) && !frequentSet.has(resolved)) {
      frequentSet.add(resolved);
      frequent.push(resolved);
    }
  }
  const joins: Array<{ tableA: string; tableB: string }> = [];
  for (const pair of localContext.frequentJoins) {
    const a = resolveId(pair.tableA);
    const b = resolveId(pair.tableB);
    if (a && b && a !== b) {
      joins.push({ tableA: a, tableB: b });
    }
  }
  const saved: string[] = [];
  const savedSet = new Set<string>();
  for (const rawId of localContext.savedQueryTables) {
    const resolved = resolveId(rawId);
    if (resolved && !savedSet.has(resolved)) {
      savedSet.add(resolved);
      saved.push(resolved);
    }
  }

  const lines: string[] = [];
  const parts: string[] = [];
  if (working.length > 0) {
    lines.push(`- Working set tables: ${working.map((id) => `\`${id}\``).join(", ")}`);
    parts.push(`${working.length} working table(s)`);
  }
  if (frequent.length > 0) {
    lines.push(`- Frequent tables: ${frequent.map((id) => `\`${id}\``).join(", ")}`);
    parts.push(`${frequent.length} frequent table(s)`);
  }
  if (joins.length > 0) {
    lines.push(`- Frequent JOIN pairs: ${joins.map((j) => `\`${j.tableA}\` <-> \`${j.tableB}\``).join(", ")}`);
    parts.push(`${joins.length} join habit(s)`);
  }
  if (saved.length > 0) {
    lines.push(`- Saved query tables: ${saved.map((id) => `\`${id}\``).join(", ")}`);
    parts.push(`${saved.length} saved-query table(s)`);
  }
  if (lines.length === 0) return null;
  const uniqueLocalTables = new Set([...working, ...frequent, ...saved]);
  return {
    markdown: ["### Local Working Context", ...lines].join("\n"),
    summaryText: `local working context (${parts.join(", ")})`,
    tableCount: uniqueLocalTables.size,
    joinCount: joins.length,
  };
}

/**
 * Compile explicitly selected database schema metadata, virtual relationships, confirmed
 * ontology definitions, and optional auditable local working context into a compact Markdown
 * block with strict privacy and token-budget guards.
 */
export function compileAgentDatabaseContext(params: {
  snapshot: DatabaseSnapshot | undefined;
  semantics: SemanticBundle | undefined;
  ontologyDefinitions?: readonly ConfirmedDefinition[];
  selection: AgentDbContextSelection;
  localContext?: LocalContextSummary;
  maxChars?: number;
}): CompiledAgentDbContext {
  const {
    snapshot,
    semantics,
    ontologyDefinitions = [],
    selection,
    localContext,
    maxChars = MAX_DB_CONTEXT_CHARS,
  } = params;

  if (!snapshot) {
    return {
      markdown: "",
      summary: [],
      charCount: 0,
      truncated: false,
      selectedTableCount: 0,
      resolvedTableKeys: [],
      localTableCount: 0,
      localJoinCount: 0,
      attachmentDetail: "",
      logicalDatabaseName: null,
    };
  }

  const logicalDbName = sanitizeLogicalDatabaseName(snapshot.database.name, snapshot.database.databaseType);
  const allTables = listSnapshotTables(snapshot);
  const tableMap = new Map<string, TableDefinition>(
    allTables.map((table) => [formatTableId(table.key.schema, table.key.name), table]),
  );
  const localSection = selection.includeLocalContext === true
    ? formatLocalContextSection(localContext, tableMap)
    : null;

  const hasAnySelection = selection.selectedViewIds.length > 0
    || selection.selectedTableIds.length > 0
    || selection.selectedOntologyIds.length > 0
    || localSection !== null;

  if (!hasAnySelection) {
    return {
      markdown: "",
      summary: [],
      charCount: 0,
      truncated: false,
      selectedTableCount: 0,
      resolvedTableKeys: [],
      localTableCount: 0,
      localJoinCount: 0,
      attachmentDetail: "",
      logicalDatabaseName: logicalDbName,
    };
  }

  const annotationMap = new Map<string, ObjectAnnotation>(
    (semantics?.annotations ?? [])
      .filter((ann) => ann.objectKey.kind === "table")
      .map((ann) => [formatTableId(ann.objectKey.schema, ann.objectKey.name), ann]),
  );
  const activeLogicalRels = (semantics?.logicalRelationships ?? []).filter((rel) => rel.status === "active");

  const selectedViews = (semantics?.savedViews ?? []).filter((view) =>
    selection.selectedViewIds.includes(view.id),
  );
  const resolvedTableIds = new Set<string>();
  for (const view of selectedViews) {
    for (const id of resolveViewTableIds(view, tableMap, activeLogicalRels)) {
      resolvedTableIds.add(id);
    }
  }
  for (const id of selection.selectedTableIds) {
    if (tableMap.has(id)) resolvedTableIds.add(id);
  }

  const selectedOntology = ontologyDefinitions.filter((entry) =>
    selection.selectedOntologyIds.includes(entry.id),
  );

  if (resolvedTableIds.size === 0 && selectedOntology.length === 0 && !localSection) {
    return {
      markdown: "",
      summary: [],
      charCount: 0,
      truncated: false,
      selectedTableCount: 0,
      resolvedTableKeys: [],
      localTableCount: 0,
      localJoinCount: 0,
      attachmentDetail: "",
      logicalDatabaseName: logicalDbName,
    };
  }

  const headerSections: string[] = [
    `### Database: ${logicalDbName} (${snapshot.database.databaseType})`,
    "_Schema metadata & confirmed semantics only — no table row data or credentials._",
  ];

  if (selectedViews.length > 0) {
    headerSections.push(
      "#### Model Views",
      ...selectedViews.map(
        (view) => `- **${view.name}** (${view.rootTableKeys.map((k) => `${k.schema}.${k.name}`).join(", ")})`,
      ),
    );
  }

  const tailSections: string[] = [];
  if (selection.includeVirtualRelationships && resolvedTableIds.size > 0) {
    const relevantRels = activeLogicalRels.filter((rel) => {
      const srcId = formatTableId(rel.source.schema, rel.source.table);
      const tgtId = formatTableId(rel.target.schema, rel.target.table);
      return resolvedTableIds.has(srcId) || resolvedTableIds.has(tgtId);
    });
    if (relevantRels.length > 0) {
      tailSections.push("#### Virtual Relationships");
      for (const rel of relevantRels) {
        const src = `${rel.source.schema}.${rel.source.table}(${rel.source.columns.join(", ")})`;
        const tgt = `${rel.target.schema}.${rel.target.table}(${rel.target.columns.join(", ")})`;
        const note = rel.note?.trim() ? ` — ${rel.note.trim()}` : "";
        tailSections.push(`- \`${src}\` -> \`${tgt}\` [${rel.cardinality}${rel.name ? `, ${rel.name}` : ""}]${note}`);
      }
    }
  }

  if (selectedOntology.length > 0) {
    tailSections.push("#### Confirmed Ontology Definitions");
    for (const entry of selectedOntology) {
      tailSections.push(formatOntologyMarkdown(entry));
    }
  }

  if (localSection) {
    tailSections.push(localSection.markdown);
  }

  const budget = Math.max(0, Math.min(MAX_DB_CONTEXT_CHARS, Math.floor(maxChars) || 0));
  const orderedTableIds = [...resolvedTableIds].sort();
  const resolvedTables = orderedTableIds
    .map((id) => ({ id, table: tableMap.get(id) }))
    .filter((entry): entry is { id: string; table: TableDefinition } => Boolean(entry.table));

  let fairTruncated = false;
  const tableSections: string[] = [];
  if (resolvedTables.length > 0) {
    const fullTableMarkdowns = resolvedTables.map(({ id, table }) =>
      formatTableMarkdownWithBudget(table, annotationMap.get(id)).markdown,
    );
    const fullAllSections = [
      ...headerSections,
      "#### Tables",
      ...fullTableMarkdowns,
      ...tailSections,
    ];
    const fullLength = fullAllSections.join("\n\n").length;

    if (fullLength <= budget) {
      tableSections.push("#### Tables", ...fullTableMarkdowns);
    } else {
      // Reserve space for header, virtual relationships, ontology, and local context first,
      // then apply Water-Filling fair budget allocation across all selected tables.
      const nonTableOverhead = [...headerSections, "#### Tables", ...tailSections].join("\n\n").length
        + resolvedTables.length * 2;
      const availableForTables = budget - nonTableOverhead;
      if (availableForTables >= resolvedTables.length * 80) {
        const allocations = allocateBudgetFairly(
          fullTableMarkdowns.map((md) => md.length),
          availableForTables,
        );
        tableSections.push("#### Tables");
        resolvedTables.forEach(({ id, table }, idx) => {
          const formatted = formatTableMarkdownWithBudget(
            table,
            annotationMap.get(id),
            allocations[idx],
          );
          if (formatted.truncated) fairTruncated = true;
          tableSections.push(formatted.markdown);
        });
      } else if (availableForTables > 0) {
        // Tight budget: emit compact table headers within `availableForTables` so tail sections
        // (virtual relationships, confirmed ontology, local working context) are never truncated off.
        fairTruncated = true;
        tableSections.push("#### Tables");
        const compactLines: string[] = [];
        let usedChars = 0;
        for (let i = 0; i < resolvedTables.length; i += 1) {
          const { id, table } = resolvedTables[i];
          const pkNames = table.primaryKey?.columns.length ? `, PK: ${table.primaryKey.columns.join(",")}` : "";
          const line = `- \`${id}\` (${table.columns.length} cols${pkNames})`;
          const remainingCount = resolvedTables.length - i - 1;
          const omitReserve = remainingCount > 0 ? `\n- ...(${remainingCount} more table(s))`.length : 0;
          if (usedChars + (compactLines.length > 0 ? 1 : 0) + line.length + omitReserve <= availableForTables) {
            compactLines.push(line);
            usedChars += (compactLines.length > 1 ? 1 : 0) + line.length;
          } else {
            const left = resolvedTables.length - i;
            compactLines.push(`- ...(${left} more table(s))`);
            break;
          }
        }
        if (compactLines.length > 0) {
          tableSections.push(compactLines.join("\n"));
        }
      } else {
        fairTruncated = true;
        tableSections.push("#### Tables", `- (${resolvedTables.length} table(s) omitted due to budget)`);
      }
    }
  }

  const rawMarkdown = [...headerSections, ...tableSections, ...tailSections].join("\n\n");
  const hardTruncated = rawMarkdown.length > budget;
  const truncated = fairTruncated || hardTruncated;
  const markdown = hardTruncated ? truncateMarkdown(rawMarkdown, budget) : rawMarkdown;

  const summaryParts: string[] = [];
  if (selectedViews.length > 0) summaryParts.push(`${selectedViews.length} view(s)`);
  if (orderedTableIds.length > 0) summaryParts.push(`${orderedTableIds.length} table(s)`);
  if (selectedOntology.length > 0) summaryParts.push(`${selectedOntology.length} ontology`);

  const summary: AgentContextItemSummary[] = [];
  if (summaryParts.length > 0) {
    summary.push({
      kind: "database",
      path: `${logicalDbName}: ${summaryParts.join(", ")}`,
      truncated,
      charCount: markdown.length,
    });
  }
  if (localSection) {
    summary.push({
      kind: "database",
      path: `${logicalDbName}: ${localSection.summaryText}`,
      truncated,
      charCount: Math.min(localSection.markdown.length, markdown.length),
    });
  }

  const localTableCount = localSection?.tableCount ?? 0;
  const localJoinCount = localSection?.joinCount ?? 0;
  const detailParts: string[] = [...summaryParts];
  if (localTableCount > 0) detailParts.push(`${localTableCount} local table(s)`);
  if (localJoinCount > 0) detailParts.push(`${localJoinCount} JOIN(s)`);

  const mcpTableKeySet = new Set<string>(orderedTableIds);
  for (const entry of selectedOntology) {
    mcpTableKeySet.add(formatTableId(entry.definition.order.table.schema, entry.definition.order.table.name));
    mcpTableKeySet.add(formatTableId(entry.definition.payment.table.schema, entry.definition.payment.table.name));
  }

  return {
    markdown,
    summary,
    charCount: markdown.length,
    truncated,
    selectedTableCount: orderedTableIds.length,
    resolvedTableKeys: Array.from(mcpTableKeySet),
    localTableCount,
    localJoinCount,
    attachmentDetail: detailParts.join(", "),
    logicalDatabaseName: logicalDbName,
  };
}
