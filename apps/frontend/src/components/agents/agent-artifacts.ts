import {
  formatCodeLanguageLabel,
  isShellLanguage,
  isSqlLanguage,
  parseAgentDocument,
  sanitizeShellSnippet,
  type AgentTableRef,
} from "./renderer";

export interface ExtractedFileRef {
  key: string;
  relativePath: string;
  basename: string;
  line?: number;
  column?: number;
}

export interface ExtractedTableRef {
  key: string;
  schema: string;
  name: string;
}

export interface ExtractedSqlBlock {
  id: string;
  language: string;
  sql: string;
  preview: string;
}

export interface ExtractedCommandBlock {
  id: string;
  language: string;
  command: string;
  preview: string;
}

export interface ExtractedChecklistItem {
  id: string;
  text: string;
  checked: boolean;
}

export interface SessionArtifacts {
  files: ExtractedFileRef[];
  tables: ExtractedTableRef[];
  sqlBlocks: ExtractedSqlBlock[];
  commands: ExtractedCommandBlock[];
  tasks: ExtractedChecklistItem[];
  totalCount: number;
}

const INLINE_FILE_CODE_RE = /`((?:\/(?!\/)|[a-zA-Z]:[\\/]|[a-zA-Z0-9_@.+[\]()-]+[\\/])(?:[a-zA-Z0-9_@.+[\]()-]+[\\/])*[a-zA-Z0-9_@.+[\]()-]+\.[a-zA-Z0-9]{1,10})(?::(\d+)(?::(\d+))?)?`/g;
const LOCAL_MD_LINK_RE = /\[[^\]]+\]\((file:\/\/)?((?:\/(?!\/)|[a-zA-Z]:[\\/]|[a-zA-Z0-9_@.+[\]()-]+[\\/])[^\s#?)]+\.[a-zA-Z0-9]{1,10})(?:(?::|#L)(\d+)(?::(\d+)|-L\d+)?)?\)/g;
const INLINE_CODE_SPAN_RE = /`([^`\n]{1,120})`/g;
const SQL_TABLE_CLAUSE_RE = /\b(?:from|join|into|update|table|on)\s+(?:only\s+)?(?:if\s+(?:not\s+)?exists\s+)?((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[a-zA-Z0-9_]+)(?:\.(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[a-zA-Z0-9_]+)){0,2})/gi;

function stripSqlCommentsAndStrings(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");
}

function extractBasename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function firstMeaningfulLine(text: string): string {
  const line = text
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item.length > 0 && !item.startsWith("#") && !item.startsWith("--"));
  const fallback = text.trim().split("\n")[0] ?? "";
  const chosen = line ?? fallback;
  return chosen.length > 90 ? `${chosen.slice(0, 89)}…` : chosen;
}

function scanTextForFileRefs(text: string, out: ExtractedFileRef[], seen: Set<string>) {
  INLINE_FILE_CODE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_FILE_CODE_RE.exec(text)) !== null) {
    const relativePath = match[1];
    if (!relativePath || /^https?:\/\//i.test(relativePath)) continue;
    const line = match[2] ? Number.parseInt(match[2], 10) : undefined;
    const column = match[3] ? Number.parseInt(match[3], 10) : undefined;
    const key = `${relativePath}:${line ?? ""}:${column ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      relativePath,
      basename: extractBasename(relativePath),
      line,
      column,
    });
  }
  LOCAL_MD_LINK_RE.lastIndex = 0;
  while ((match = LOCAL_MD_LINK_RE.exec(text)) !== null) {
    const isFileUri = Boolean(match[1]);
    let relativePath = match[2];
    if (!relativePath || /^https?:\/\//i.test(relativePath)) continue;
    if (isFileUri) {
      relativePath = relativePath.replace(/^\/([a-zA-Z]:\/)/, "$1");
      try {
        relativePath = decodeURIComponent(relativePath);
      } catch {
        // Keep raw path if percent-encoding is malformed.
      }
    }
    const line = match[3] ? Number.parseInt(match[3], 10) : undefined;
    const column = match[4] ? Number.parseInt(match[4], 10) : undefined;
    const key = `${relativePath}:${line ?? ""}:${column ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      relativePath,
      basename: extractBasename(relativePath),
      line,
      column,
    });
  }
}

interface TableLookup {
  byQualified: Map<string, AgentTableRef>;
  byBare: Map<string, AgentTableRef>;
}

function createTableLookup(knownTables?: readonly AgentTableRef[]): TableLookup | null {
  if (!knownTables || knownTables.length === 0) return null;
  const byQualified = new Map<string, AgentTableRef>();
  const byBareCounts = new Map<string, AgentTableRef[]>();
  for (const tbl of knownTables) {
    byQualified.set(`${tbl.schema}.${tbl.name}`.toLowerCase(), tbl);
    const bare = tbl.name.toLowerCase();
    const list = byBareCounts.get(bare);
    if (list) list.push(tbl);
    else byBareCounts.set(bare, [tbl]);
  }
  const byBare = new Map<string, AgentTableRef>();
  for (const [bare, list] of byBareCounts) {
    if (list.length === 1) {
      byBare.set(bare, list[0]);
    } else {
      const preferred = list.find((t) => t.schema === "public" || t.schema === "main");
      if (preferred) byBare.set(bare, preferred);
    }
  }
  return { byQualified, byBare };
}

function stripOuterQuotes(part: string): string {
  if (
    (part.startsWith("\"") && part.endsWith("\""))
    || (part.startsWith("`") && part.endsWith("`"))
    || (part.startsWith("[") && part.endsWith("]"))
  ) {
    return part.slice(1, -1);
  }
  return part;
}

function recordTableCandidate(
  rawToken: string,
  lookup: TableLookup | null,
  out: ExtractedTableRef[],
  seen: Set<string>,
) {
  if (!lookup) return;
  const trimmed = rawToken.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\")) return;
  // Support 1-, 2-, or 3-part SQL names (catalog.schema.table -> use last 2 segments).
  const rawParts = trimmed.split(".");
  if (rawParts.length > 3) return;
  const parts = (rawParts.length === 3 ? rawParts.slice(1) : rawParts).map(stripOuterQuotes);
  const cleaned = parts.join(".");
  if (!cleaned || /["`[\]]/.test(cleaned)) return;
  const lower = cleaned.toLowerCase();
  const matched = parts.length === 2
    ? lookup.byQualified.get(lower)
    : lookup.byBare.get(lower);
  if (!matched) return;
  const key = `${matched.schema}.${matched.name}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ key, schema: matched.schema, name: matched.name });
}

function scanTextForTableRefs(
  text: string,
  lookup: TableLookup | null,
  out: ExtractedTableRef[],
  seen: Set<string>,
) {
  if (!lookup) return;
  INLINE_CODE_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_CODE_SPAN_RE.exec(text)) !== null) {
    recordTableCandidate(match[1], lookup, out, seen);
  }
}

export function extractSessionArtifacts(
  texts: readonly string[],
  knownTables?: readonly AgentTableRef[],
): SessionArtifacts {
  const tableLookup = createTableLookup(knownTables);
  const files: ExtractedFileRef[] = [];
  const seenFiles = new Set<string>();
  const tables: ExtractedTableRef[] = [];
  const seenTables = new Set<string>();
  const sqlBlocks: ExtractedSqlBlock[] = [];
  const seenSql = new Set<string>();
  const commands: ExtractedCommandBlock[] = [];
  const seenCmds = new Set<string>();
  const tasks: ExtractedChecklistItem[] = [];
  const taskIndexByText = new Map<string, number>();

  const scanBlocks = (blocks: ReturnType<typeof parseAgentDocument>, tIdx: number, depth: number) => {
    for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
      const block = blocks[bIdx];
      switch (block.type) {
        case "heading":
          scanTextForFileRefs(block.text, files, seenFiles);
          scanTextForTableRefs(block.text, tableLookup, tables, seenTables);
          break;
        case "blockquote":
        case "callout":
          if (block.blocks) {
            scanBlocks(block.blocks, tIdx, depth + 1);
            break;
          }
          // Fall through for single-paragraph callouts.
        case "paragraph":
          for (const line of block.lines) {
            scanTextForFileRefs(line, files, seenFiles);
            scanTextForTableRefs(line, tableLookup, tables, seenTables);
          }
          break;
        case "disclosure":
          if (block.kind === "details" && depth < 2) {
            if (block.summary) {
              scanTextForFileRefs(block.summary, files, seenFiles);
              scanTextForTableRefs(block.summary, tableLookup, tables, seenTables);
            }
            if (block.body) {
              scanBlocks(block.blocks ?? parseAgentDocument(block.body), tIdx, depth + 1);
            }
          }
          break;
        case "image": {
          const src = block.src.trim();
          if (
            src
            && !/^(?:data:|blob:|https?:|mailto:|javascript:)/i.test(src)
          ) {
            scanTextForFileRefs(`[${block.alt || "image"}](${src})`, files, seenFiles);
          }
          break;
        }
        case "table":
          for (const h of block.headers) {
            scanTextForFileRefs(h, files, seenFiles);
            scanTextForTableRefs(h, tableLookup, tables, seenTables);
          }
          for (const row of block.rows) {
            for (const cell of row) {
              scanTextForFileRefs(cell, files, seenFiles);
              scanTextForTableRefs(cell, tableLookup, tables, seenTables);
            }
          }
          break;
        case "list":
          for (let iIdx = 0; iIdx < block.items.length; iIdx += 1) {
            const item = block.items[iIdx];
            scanTextForFileRefs(item.text, files, seenFiles);
            scanTextForTableRefs(item.text, tableLookup, tables, seenTables);
            if (item.checked !== undefined) {
              const normalizedTask = item.text.trim();
              if (normalizedTask) {
                const existingIdx = taskIndexByText.get(normalizedTask);
                if (existingIdx !== undefined) {
                  tasks[existingIdx] = {
                    ...tasks[existingIdx],
                    checked: item.checked,
                  };
                } else {
                  taskIndexByText.set(normalizedTask, tasks.length);
                  tasks.push({
                    id: `task-${tIdx}-${depth}-${bIdx}-${iIdx}${depth ? `-${tasks.length}` : ""}`,
                    text: normalizedTask,
                    checked: item.checked,
                  });
                }
              }
            }
            if (item.blocks) scanBlocks(item.blocks, tIdx, depth + 1);
          }
          break;
        case "code": {
          if (block.unclosed) break;
          const trimmed = block.code.trim();
          if (!trimmed) break;
          if (isSqlLanguage(block.language)) {
            if (tableLookup) {
              const strippedSql = stripSqlCommentsAndStrings(trimmed);
              SQL_TABLE_CLAUSE_RE.lastIndex = 0;
              let sqlMatch: RegExpExecArray | null;
              while ((sqlMatch = SQL_TABLE_CLAUSE_RE.exec(strippedSql)) !== null) {
                recordTableCandidate(sqlMatch[1], tableLookup, tables, seenTables);
              }
            }
            if (!seenSql.has(trimmed)) {
              seenSql.add(trimmed);
              sqlBlocks.push({
                id: `sql-${tIdx}-${depth}-${bIdx}`,
                language: formatCodeLanguageLabel(block.language),
                sql: trimmed,
                preview: firstMeaningfulLine(trimmed),
              });
            }
          } else if (isShellLanguage(block.language)) {
            const sanitized = sanitizeShellSnippet(trimmed);
            if (sanitized && !seenCmds.has(sanitized)) {
              seenCmds.add(sanitized);
              commands.push({
                id: `cmd-${tIdx}-${depth}-${bIdx}`,
                language: formatCodeLanguageLabel(block.language),
                command: sanitized,
                preview: firstMeaningfulLine(sanitized),
              });
            }
          }
          break;
        }
        default:
          break;
      }
    }
  };

  for (let tIdx = 0; tIdx < texts.length; tIdx += 1) {
    const raw = texts[tIdx];
    if (!raw || !raw.trim()) continue;
    scanBlocks(parseAgentDocument(raw), tIdx, 0);
  }

  const slicedFiles = files.slice(0, 32);
  const slicedTables = tables.slice(0, 24);
  const slicedSql = sqlBlocks.reverse().slice(0, 16);
  const slicedCommands = commands.reverse().slice(0, 16);
  const slicedTasks = tasks.slice(0, 24);

  return {
    files: slicedFiles,
    tables: slicedTables,
    sqlBlocks: slicedSql,
    commands: slicedCommands,
    tasks: slicedTasks,
    totalCount: slicedFiles.length + slicedTables.length + slicedSql.length + slicedCommands.length + slicedTasks.length,
  };
}
