import { invoke } from "../../platform/desktop-invoke";
import type { NativeHistoryPage } from "./native-session-reader";

export interface CodexSessionTarget {
  providerSessionId: string;
  profile: string;
  cwd: string;
  worktreePath: string;
}

export interface CodexSessionSummary extends CodexSessionTarget {
  branch: string | null;
  title: string;
  updatedAt: string;
  providerCreatedAt?: number;
  source: string;
  busy: boolean;
}

export interface CodexDiscoveryPage {
  sessions: CodexSessionSummary[];
  nextCursor: string | null;
}

export function discoverCodexSessions(projectPath: string, cursor: string | null = null, limit = 50, archived = false) {
  return invoke<CodexDiscoveryPage>("discover_codex_sessions", { projectPath, cursor, limit, archived });
}

/** A page is chronological. Its cursor fetches the next older page. */
export function readCodexSessionPage(
  projectPath: string,
  providerSessionId: string,
  profile: string,
  cursor: string | null = null,
) {
  return invoke<NativeHistoryPage>("read_codex_session_page", { projectPath, providerSessionId, profile, cursor });
}

export function validateCodexSessionExecution(projectPath: string, session: CodexSessionTarget) {
  return invoke<void>("validate_codex_session_execution", { projectPath, session });
}
