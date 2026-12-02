import type { LanguageSupport } from "@codemirror/language";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import type { HighlightedSegment } from "@nodalstudio/agent-renderer";

export {
  formatCodeLanguageLabel,
  isShellLanguage,
  isSqlLanguage,
  sanitizeShellSnippet,
  stripTerminalControlChars,
  type HighlightedSegment,
} from "@nodalstudio/agent-renderer";

type LanguageLoader = () => Promise<LanguageSupport>;

const LANGUAGE_LOADERS: Record<string, LanguageLoader> = {
  js: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  javascript: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  mjs: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  cjs: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  jsx: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true })),
  ts: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
  typescript: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
  tsx: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true, jsx: true })),
  sql: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  postgres: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  postgresql: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  psql: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  mysql: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  sqlite: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  mariadb: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  ddl: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  dml: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  plsql: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  tsql: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  rs: () => import("@codemirror/lang-rust").then((m) => m.rust()),
  rust: () => import("@codemirror/lang-rust").then((m) => m.rust()),
  py: () => import("@codemirror/lang-python").then((m) => m.python()),
  python: () => import("@codemirror/lang-python").then((m) => m.python()),
  go: () => import("@codemirror/lang-go").then((m) => m.go()),
  golang: () => import("@codemirror/lang-go").then((m) => m.go()),
  java: () => import("@codemirror/lang-java").then((m) => m.java()),
  json: () => import("@codemirror/lang-json").then((m) => m.json()),
  jsonc: () => import("@codemirror/lang-json").then((m) => m.json()),
  yaml: () => import("@codemirror/lang-yaml").then((m) => m.yaml()),
  yml: () => import("@codemirror/lang-yaml").then((m) => m.yaml()),
  php: () => import("@codemirror/lang-php").then((m) => m.php()),
  md: () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
  markdown: () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
};

const supportCache = new Map<string, LanguageSupport>();
const inflightCache = new Map<string, Promise<LanguageSupport | null>>();

export function getCachedLanguageSupport(language: string): LanguageSupport | null {
  return supportCache.get(language.trim().toLowerCase()) ?? null;
}

export async function loadLanguageSupport(language: string): Promise<LanguageSupport | null> {
  const key = language.trim().toLowerCase();
  if (!key) return null;
  const cached = supportCache.get(key);
  if (cached) return cached;
  const loader = LANGUAGE_LOADERS[key];
  if (!loader) return null;

  let pending = inflightCache.get(key);
  if (!pending) {
    pending = loader()
      .then((support) => {
        supportCache.set(key, support);
        return support;
      })
      .catch(() => null)
      .finally(() => {
        inflightCache.delete(key);
      });
    inflightCache.set(key, pending);
  }
  return pending;
}

/**
 * Tokenizes source code into per-line syntax segments using Lezer's tree parser.
 */
export function highlightCodeToLines(
  code: string,
  support: LanguageSupport | null,
): HighlightedSegment[][] {
  if (!support || code.length > 64_000) {
    return code.split("\n").map((line) => (line ? [{ text: line }] : []));
  }

  let tree;
  try {
    tree = support.language.parser.parse(code);
  } catch {
    return code.split("\n").map((line) => (line ? [{ text: line }] : []));
  }
  const flat: HighlightedSegment[] = [];
  let cursor = 0;

  highlightTree(tree, classHighlighter, (from, to, classes) => {
    if (from > cursor) {
      flat.push({ text: code.slice(cursor, from) });
    }
    flat.push({ text: code.slice(from, to), className: classes });
    cursor = to;
  });

  if (cursor < code.length) {
    flat.push({ text: code.slice(cursor) });
  }

  const lines: HighlightedSegment[][] = [[]];
  for (const seg of flat) {
    const parts = seg.text.split("\n");
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      if (parts[i]) {
        lines[lines.length - 1].push(
          seg.className ? { text: parts[i], className: seg.className } : { text: parts[i] },
        );
      }
    }
  }
  return lines;
}
