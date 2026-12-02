const SQL_LANGUAGES = new Set([
  "sql",
  "postgres",
  "postgresql",
  "psql",
  "mysql",
  "sqlite",
  "mariadb",
  "ddl",
  "dml",
  "plsql",
  "tsql",
]);

const SHELL_LANGUAGES = new Set([
  "sh",
  "bash",
  "zsh",
  "shell",
  "console",
  "terminal",
  "fish",
  "shellsession",
]);

const DISPLAY_NAMES: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  sql: "SQL",
  postgres: "PostgreSQL",
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  sqlite: "SQLite",
  rs: "Rust",
  rust: "Rust",
  py: "Python",
  python: "Python",
  go: "Go",
  golang: "Go",
  java: "Java",
  json: "JSON",
  jsonc: "JSON",
  yaml: "YAML",
  yml: "YAML",
  php: "PHP",
  md: "Markdown",
  markdown: "Markdown",
  sh: "Shell",
  bash: "Bash",
  zsh: "Zsh",
  shell: "Shell",
  css: "CSS",
  html: "HTML",
  xml: "XML",
  toml: "TOML",
  mermaid: "Mermaid",
  diff: "Diff",
  patch: "Diff",
};

export interface HighlightedSegment {
  text: string;
  className?: string;
}

export interface CodeHighlighterAdapter {
  /** Optional synchronous lookup for already-loaded language grammars to avoid flash. */
  highlightSync?: (code: string, language: string) => HighlightedSegment[][] | null;
  /** Asynchronous highlighter (e.g. Lezer, Shiki, Prism, Highlight.js). */
  highlightAsync?: (code: string, language: string) => Promise<HighlightedSegment[][] | null>;
}

export function isSqlLanguage(lang: string): boolean {
  return SQL_LANGUAGES.has(lang.trim().toLowerCase());
}

export function isShellLanguage(lang: string): boolean {
  return SHELL_LANGUAGES.has(lang.trim().toLowerCase());
}

export function stripTerminalControlChars(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  // Strip CSI/OSC ANSI escape sequences (including bracketed-paste breakout `\x1b[201~`)
  // and C0/C1 control bytes while preserving `\n` and `\t`.
  // eslint-disable-next-line no-control-regex
  const noAnsi = normalized.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, "");
  // eslint-disable-next-line no-control-regex
  return noAnsi.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function sanitizeShellSnippet(code: string): string {
  return stripTerminalControlChars(code)
    .split("\n")
    .map((line) => line.replace(/^\s*[$%]\s+/, ""))
    .join("\n")
    .trim();
}

export function formatCodeLanguageLabel(language: string): string {
  const key = language.trim().toLowerCase();
  if (!key) return "Plain Text";
  return DISPLAY_NAMES[key] ?? key.toUpperCase();
}
