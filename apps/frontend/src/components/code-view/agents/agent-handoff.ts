import type { AgentTaskRecord } from "./agent-types";

export function computeDiffFingerprint(changedPaths: readonly string[], headCommit: string | null): string {
  const sorted = [...changedPaths].sort();
  return `${headCommit ?? "no-head"}|${sorted.length}|${sorted.slice(0, 40).join(",")}`;
}

export function isVersionOutdated(params: {
  recordedTargetCommit: string | null;
  currentTargetCommit: string | null;
  isWorktreeSnapshot?: boolean;
  recordedDiffFingerprint?: string | null;
  currentDiffFingerprint?: string | null;
}): boolean {
  if (
    params.recordedTargetCommit
    && params.currentTargetCommit
    && params.recordedTargetCommit !== params.currentTargetCommit
  ) {
    return true;
  }
  if (
    params.isWorktreeSnapshot
    && params.recordedDiffFingerprint
    && params.currentDiffFingerprint
    && params.recordedDiffFingerprint !== params.currentDiffFingerprint
  ) {
    return true;
  }
  return false;
}

export function buildHandoffMarkdown(params: {
  projectName: string;
  task: AgentTaskRecord;
  roleLabel: string;
  nextAction: string;
  worktreePath?: string | null;
  contextPaths?: readonly string[];
  databaseContextMarkdown?: string;
}): string {
  const { projectName, task, roleLabel, nextAction, worktreePath, contextPaths, databaseContextMarkdown } = params;
  const lines: string[] = [
    `# Handoff: ${task.title} (rev ${task.revision})`,
    "",
    `- **Project**: ${projectName} (\`${task.repoKey}\`)`,
    `- **Stage**: ${task.stage}`,
    `- **Target Role**: ${roleLabel}`,
  ];
  if (worktreePath) {
    lines.push(`- **Worktree**: \`${worktreePath}\``);
  }
  if (task.baseCommit || task.targetCommit) {
    lines.push(
      `- **Version Anchor**: base \`${task.baseCommit?.slice(0, 10) ?? "none"}\` → target \`${task.targetCommit?.slice(0, 10) ?? "worktree"}\`${task.isWorktreeSnapshot ? " (Worktree Snapshot — uncommitted changes)" : ""}`,
    );
  }
  lines.push("", "## Goal", task.goal.trim() || "(none)");
  if (task.acceptanceCriteria.trim()) {
    lines.push("", "## Acceptance Criteria", task.acceptanceCriteria.trim());
  }
  const files = contextPaths && contextPaths.length > 0 ? contextPaths : task.contextPaths;
  if (files.length > 0) {
    lines.push("", "## Context Files", ...files.map((p) => `- \`${p}\``));
  }
  if (databaseContextMarkdown?.trim()) {
    lines.push("", "## Database Context", databaseContextMarkdown.trim());
  }
  if (nextAction.trim()) {
    lines.push("", "## Next Action", nextAction.trim());
  }
  return lines.join("\n");
}
