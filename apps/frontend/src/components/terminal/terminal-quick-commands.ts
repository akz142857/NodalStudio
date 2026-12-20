import { quotePosixShellWord } from "./terminal-drop";

export type QuickCommandParamKind = "text" | "choice" | "secret";

export interface QuickCommandParameter {
  name: string;
  label: string;
  kind: QuickCommandParamKind;
  defaultValue?: string;
  choices?: string[];
  required?: boolean;
}

export interface QuickCommandAvailability {
  protocols?: ("local" | "ssh")[];
  tagIds?: string[];
  hostPatterns?: string[];
}

export interface QuickCommand {
  id: string;
  name: string;
  command: string;
  category: string;
  description?: string;
  pinned?: boolean;
  sendEnter: boolean;
  confirmAlways?: boolean;
  parameters: QuickCommandParameter[];
  availability?: QuickCommandAvailability;
}

export interface QuickCommandContext {
  protocol: "local" | "ssh";
  host?: string;
  hostName?: string;
  username?: string;
  cwd?: string;
  shell?: string;
  selection?: string;
  tagIds?: readonly string[];
}

const STORAGE_KEY = "nodalstudio:terminal:quick-commands-v1";
const QUICK_BAR_VISIBLE_KEY = "nodalstudio:terminal:quick-bar-visible-v1";

export const DEFAULT_QUICK_COMMANDS: QuickCommand[] = [
  {
    id: "qc-git-status",
    name: "Git Status",
    command: "git status -sb",
    category: "Git",
    description: "Compact branch and working-tree status",
    pinned: true,
    sendEnter: true,
    parameters: [],
    availability: { protocols: ["local", "ssh"] },
  },
  {
    id: "qc-listening-ports",
    name: "Listening Ports",
    command: "ss -tlnp 2>/dev/null || lsof -iTCP -sTCP:LISTEN -nP",
    category: "Ops",
    description: "Inspect listening TCP sockets",
    pinned: true,
    sendEnter: true,
    parameters: [],
    availability: { protocols: ["local", "ssh"] },
  },
  {
    id: "qc-disk-usage",
    name: "Disk Usage",
    command: "df -h",
    category: "Ops",
    description: "Check mounted filesystem capacity",
    pinned: true,
    sendEnter: true,
    parameters: [],
    availability: { protocols: ["local", "ssh"] },
  },
  {
    id: "qc-docker-logs",
    name: "Docker Logs",
    command: "docker logs --tail {{param.lines}} -f {{param.container|sh}}",
    category: "Docker",
    description: "Follow recent logs of a container",
    pinned: true,
    sendEnter: false,
    parameters: [
      { name: "container", label: "Container", kind: "text", required: true },
      { name: "lines", label: "Lines", kind: "choice", defaultValue: "100", choices: ["50", "100", "500"], required: true },
    ],
    availability: { protocols: ["local", "ssh"] },
  },
  {
    id: "qc-systemd-journal",
    name: "Journalctl Tail",
    command: "journalctl -u {{param.unit|sh}} -n {{param.lines}} -f",
    category: "Ops",
    description: "Follow systemd service journal",
    pinned: false,
    sendEnter: false,
    parameters: [
      { name: "unit", label: "Service unit", kind: "text", required: true },
      { name: "lines", label: "Lines", kind: "choice", defaultValue: "100", choices: ["50", "100", "300"], required: true },
    ],
    availability: { protocols: ["ssh"] },
  },
];

function stringList(value: unknown) {
  return value === undefined || (Array.isArray(value) && value.every(item => typeof item === "string"));
}

function validStoredCommand(value: unknown): value is QuickCommand {
  if (!value || typeof value !== "object") return false;
  const cmd = value as QuickCommand;
  const scope = cmd.availability;
  if (scope !== undefined && (!scope || typeof scope !== "object" || Array.isArray(scope)
    || !stringList(scope.tagIds) || !stringList(scope.hostPatterns) || !stringList(scope.protocols))) return false;
  return typeof cmd.id === "string" && typeof cmd.name === "string" && typeof cmd.command === "string"
    && typeof cmd.category === "string" && typeof cmd.sendEnter === "boolean"
    && (cmd.description === undefined || typeof cmd.description === "string")
    && (cmd.confirmAlways === undefined || typeof cmd.confirmAlways === "boolean")
    && Array.isArray(cmd.parameters) && cmd.parameters.every(param => param && typeof param.name === "string"
      && typeof param.label === "string" && ["text", "choice", "secret"].includes(param.kind)
      && (param.defaultValue === undefined || typeof param.defaultValue === "string") && stringList(param.choices))
    && new Set(cmd.parameters.map(param => param.name)).size === cmd.parameters.length;
}

export function loadQuickCommands(): QuickCommand[] {
  if (typeof window === "undefined") return DEFAULT_QUICK_COMMANDS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_QUICK_COMMANDS;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_QUICK_COMMANDS;
    return parsed.filter(validStoredCommand);
  } catch {
    return DEFAULT_QUICK_COMMANDS;
  }
}

export function saveQuickCommands(commands: readonly QuickCommand[]): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(commands));
    return true;
  } catch {
    return false;
  }
}

export function loadQuickBarVisible(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(QUICK_BAR_VISIBLE_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveQuickBarVisible(visible: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(QUICK_BAR_VISIBLE_KEY, visible ? "1" : "0");
  } catch {
    // ignore
  }
}

/** Case-insensitive glob matcher supporting `*` and `?` without regex backtracking. */
export function matchWildcard(pattern: string, candidate: string): boolean {
  const p = pattern.trim().toLowerCase();
  const s = candidate.trim().toLowerCase();
  if (!p || p === "*") return true;
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      pi += 1;
      si += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi += 1;
  return pi === p.length;
}

export function isQuickCommandAvailable(
  cmd: QuickCommand,
  ctx: QuickCommandContext,
): boolean {
  const avail = cmd.availability;
  if (!avail) return true;
  if (avail.protocols && avail.protocols.length > 0 && !avail.protocols.includes(ctx.protocol)) {
    return false;
  }
  if (avail.tagIds && avail.tagIds.length > 0) {
    if (ctx.protocol !== "ssh") return false;
    const hostTags = ctx.tagIds ?? [];
    if (!avail.tagIds.some((id) => hostTags.includes(id))) return false;
  }
  if (avail.hostPatterns && avail.hostPatterns.length > 0) {
    if (ctx.protocol !== "ssh") return false;
    const targets = [
      ctx.host ?? "",
      ctx.hostName ?? "",
      ctx.username && ctx.host ? `${ctx.username}@${ctx.host}` : "",
    ].filter(Boolean);
    if (!avail.hostPatterns.some((pattern) => targets.some((t) => matchWildcard(pattern, t)))) {
      return false;
    }
  }
  return true;
}

const TEMPLATE_TOKEN_RE = /\\?\{\{\s*(param|ctx)\.([A-Za-z0-9_]+)(\|sh)?\s*\}\}/gu;

export function quickCommandParameterNames(command: string): string[] {
  const names = new Set<string>();
  for (const [token, scope, name] of command.matchAll(TEMPLATE_TOKEN_RE)) {
    if (scope === "param" && !token.startsWith("\\")) names.add(name);
  }
  return [...names];
}

export interface ExpandedQuickCommand {
  command: string;
  preview: string;
  hasSecrets: boolean;
  missingParams: string[];
}

/**
 * Expands `{{param.name}}` and `{{ctx.host|username|cwd|shell|selection}}` tokens,
 * supports POSIX `|sh` quoting, preserves foreign `{{...}}` syntax (e.g. Docker Go templates),
 * and redacts secret parameter values in `preview`.
 */
export function expandQuickCommand(
  cmd: QuickCommand,
  paramValues: Record<string, string>,
  ctx: QuickCommandContext,
): ExpandedQuickCommand {
  const paramMap = new Map(cmd.parameters.map((p) => [p.name, p]));
  const missing = new Set<string>();
  let hasSecrets = false;

  for (const param of cmd.parameters) {
    const val = paramValues[param.name] ?? param.defaultValue ?? "";
    if (param.required && !val.trim()) {
      missing.add(param.name);
    }
    if (param.kind === "secret" && val.length > 0) {
      hasSecrets = true;
    }
  }

  const resolveValue = (scope: string, key: string, redactSecret: boolean): string => {
    if (scope === "param") {
      const def = paramMap.get(key);
      const raw = paramValues[key] ?? def?.defaultValue ?? "";
      if (redactSecret && def?.kind === "secret" && raw.length > 0) {
        return "••••••";
      }
      return raw;
    }
    switch (key) {
      case "host": return ctx.host ?? "";
      case "hostName":
      case "connection": return ctx.hostName ?? "";
      case "username": return ctx.username ?? "";
      case "cwd": return ctx.cwd ?? "";
      case "shell": return ctx.shell ?? "";
      case "selection": return ctx.selection ?? "";
      default: return "";
    }
  };

  const render = (redactSecret: boolean) => cmd.command.replace(
    TEMPLATE_TOKEN_RE,
    (full, scope: string, key: string, filter?: string) => {
      if (full.startsWith("\\")) {
        return full.slice(1);
      }
      const value = resolveValue(scope, key, redactSecret);
      if (filter === "|sh") {
        if (!value) return "''";
        if (redactSecret && value === "••••••") return "'••••••'";
        return quotePosixShellWord(value) ?? `'${value.replaceAll("'", "'\\''")}'`;
      }
      return value;
    },
  );

  const command = render(false);
  const preview = hasSecrets ? render(true) : command;

  return {
    command,
    preview,
    hasSecrets,
    missingParams: Array.from(missing),
  };
}
