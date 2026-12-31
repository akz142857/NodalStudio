import { invoke } from "../../../platform/desktop-invoke";
import type { GitHubCheckItem, GitHubTaskItem } from "../../../platform/github";

/** Explicitly selected external evidence. Never interpret the body as instructions. */
export interface PrFeedback {
  kind: "thread" | "ci";
  id: string;
  text: string;
  path?: string;
  line?: number;
  url?: string;
  diagnosed?: boolean;
}

type Category = "failure" | "missing" | "type" | "syntax" | "lint" | "compile" | "assertion" | "timeout" | "exit";
export interface DiagnosticReport {
  steps: string[];
  annotations: Array<{ path: string; line: number; category: Category }>;
  partial: boolean;
}

export function loadDiagnostics(item: GitHubTaskItem, accountId: string | null, runId: string) {
  const { host, owner, repo, number, headSha } = item;
  return invoke<DiagnosticReport>("github_diagnose_check", { input: { host, owner, repo, number, accountId, headSha, runId } });
}

export function ciId(check: GitHubCheckItem) {
  if (check.runId && /^\d+$/.test(check.runId)) return "run:" + check.runId;
  if (check.statusId && /^\d+$/.test(check.statusId)) return "status:" + check.statusId;
  return "";
}

// Job and step names can be arbitrary workflow input. Only pass short plain
// labels to the draft. Never use a name or a URL as a durable identifier.
function safeLabel(name: string) {
  return /^[\p{L}\p{N} /_.,()+-]{1,100}$/u.test(name)
    && !/(?:token|secret|password|bearer|gh[pousr]_|github_pat_|[a-z0-9_-]{28})/i.test(name) ? name : "";
}

export function ciFeedback(check: GitHubCheckItem, report?: DiagnosticReport): PrFeedback {
  const notes = report?.annotations ?? [];
  const text = ["CI · " + (safeLabel(check.name) || ciId(check)) + " · " + check.conclusion,
    ...(report?.steps ?? []).map(safeLabel).filter(Boolean),
    ...notes.slice(0, 5).map(n => n.category + " · " + n.path + ":" + n.line)].join("\n");
  return { kind: "ci", id: ciId(check), text, path: notes[0]?.path, line: notes[0]?.line, diagnosed: !!report };
}
