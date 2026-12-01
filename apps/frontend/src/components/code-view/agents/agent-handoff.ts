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

export function buildTeamPlanningPrompt(params: {
  projectName: string;
  repoKey: string;
  goalText: string;
  task?: AgentTaskRecord | null;
  installedTools: readonly { id: string; displayName: string; available: boolean }[];
  changedPaths?: readonly string[];
  databaseContextMarkdown?: string;
}): string {
  const {
    projectName,
    repoKey,
    goalText,
    task,
    installedTools,
    changedPaths = [],
    databaseContextMarkdown,
  } = params;
  const available = installedTools.filter((tool) => tool.available);
  const toolSummary = available.length > 0
    ? available.map((tool) => `- ${tool.displayName} (\`${tool.id}\`)`).join("\n")
    : "- Claude Code (`claude_code`), Codex (`codex`), Antigravity (`antigravity`), OpenCode (`opencode`)";

  const lines: string[] = [
    `# Team Planning Request: ${task?.title || projectName}`,
    "",
    `- **Project**: ${projectName} (\`${repoKey}\`)`,
  ];
  if (task?.targetCommit) {
    lines.push(`- **Version Anchor**: \`${task.targetCommit.slice(0, 10)}\``);
  }
  lines.push(
    "",
    "## Goal & Requirements",
    goalText.trim() || task?.goal.trim() || "(Describe the goal or feature to plan)",
  );
  if (task?.acceptanceCriteria.trim()) {
    lines.push("", "## Acceptance Criteria", task.acceptanceCriteria.trim());
  }
  lines.push("", "## Available Native Coding Tools on This Machine", toolSummary);
  if (changedPaths.length > 0) {
    lines.push(
      "",
      `## Changed Files (${changedPaths.length})`,
      ...changedPaths.slice(0, 30).map((p) => `- \`${p}\``),
    );
  }
  if (databaseContextMarkdown?.trim()) {
    lines.push("", "## Database Context", databaseContextMarkdown.trim());
  }
  lines.push(
    "",
    "## Instructions",
    "1. Decide whether a single Lead Agent is sufficient for this task, or if spawning specialist agents across the available native tools will meaningfully improve quality.",
    "2. If specialists are helpful, propose up to 3 focused specialists with clear non-overlapping mandates and handoff order.",
    "3. Output any proposed specialist agents in a fenced ```nodal-agents JSON array with fields: `label`, `mandate`, `mode` (`\"native_agent\"`), `nativeTool` (`\"claude_code\" | \"codex\" | \"antigravity\" | \"opencode\"`), and `reason`.",
  );
  return lines.join("\n");
}
