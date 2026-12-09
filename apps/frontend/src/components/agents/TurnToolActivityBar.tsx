import type { AgentToolActivity } from "@nodalstudio/agent-renderer";
import { useState } from "react";
import { useI18n, type Translate } from "../../i18n";
import { ActionIcon } from "../ActionIcon";

const orchestrationLabels = {
  nodal_roster_list: "agentsWorkspace.orchestrator.tool.rosterList",
  nodal_plan_upsert: "agentsWorkspace.orchestrator.tool.planUpsert",
  nodal_step_dispatch: "agentsWorkspace.orchestrator.tool.stepDispatch",
  nodal_artifact_read: "agentsWorkspace.orchestrator.tool.artifactRead",
  nodal_ask_human: "agentsWorkspace.orchestrator.tool.askHuman",
  nodal_task_verdict: "agentsWorkspace.orchestrator.tool.taskVerdict",
} as const;

const activityTypes = {
  command_execution: { icon: "terminal", label: "agentsWorkspace.activity.command" },
  file_read: { icon: "document", label: "agentsWorkspace.activity.readFile" },
  directory_list: { icon: "folder", label: "agentsWorkspace.activity.listDirectory" },
  file_search: { icon: "search", label: "agentsWorkspace.activity.searchFiles" },
  file_change: { icon: "edit", label: "agentsWorkspace.activity.changeFile" },
  web_search: { icon: "search", label: "agentsWorkspace.activity.searchWeb" },
} as const;

const phaseLabels = {
  running: "agentsWorkspace.activity.running",
  completed: "agentsWorkspace.activity.completed",
  failed: "agentsWorkspace.activity.failed",
  unknown: "agentsWorkspace.activity.unknown",
} as const;

function legacyCategory(name: string) {
  switch (name) {
    case "run_command":
    case "command_execution":
    case "Bash":
      return "command_execution";
    case "read_file":
    case "view_file":
    case "Read":
      return "file_read";
    case "list_dir":
      return "directory_list";
    case "grep_search":
    case "find_by_name":
    case "Grep":
    case "Glob":
      return "file_search";
    case "file_change":
    case "Edit":
    case "Write":
      return "file_change";
    case "web_search":
      return "web_search";
    default:
      // Earlier Codex records use the command itself as the tool name.
      return /\s/.test(name) ? "command_execution" : "tool";
  }
}

function presentActivity(activity: AgentToolActivity, t: Translate) {
  const toolName = activity.label.split(".").at(-1) ?? activity.label;
  if (Object.hasOwn(orchestrationLabels, toolName)) {
    return {
      icon: "ai" as const,
      title: t(orchestrationLabels[toolName as keyof typeof orchestrationLabels]),
      detail: activity.detail,
    };
  }
  const type = Object.hasOwn(activityTypes, activity.category)
    ? activityTypes[activity.category as keyof typeof activityTypes]
    : undefined;
  const knownIdentifier = activity.label === activity.category || (
    !/\s/.test(activity.label) && legacyCategory(activity.label) !== "tool"
  );
  return {
    icon: type?.icon ?? "list" as const,
    title: t(type?.label ?? "agentsWorkspace.activity.tool"),
    detail: activity.detail ?? (knownIdentifier ? undefined : activity.label),
  };
}

export function TurnToolActivityBar({ toolsUsed, running, activities = [] }: {
  toolsUsed: readonly string[];
  running: boolean;
  activities?: readonly AgentToolActivity[];
}) {
  const { t, formatNumber } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const structuredNames = new Set(activities.map((activity) => activity.label));
  const rows = [
    ...activities,
    ...toolsUsed.filter((name) => !structuredNames.has(name)).map((name): AgentToolActivity => ({
      id: `legacy:${name}`, label: name, category: legacyCategory(name), phase: "unknown",
    })),
  ];
  const first = rows[0];
  if (!first) return null;

  const active = running && rows.some((activity) => activity.phase === "running");
  const count = rows.length;
  const failed = rows.filter((activity) => activity.phase === "failed").length;
  const single = count === 1 ? presentActivity(first, t) : undefined;
  const title = single?.title ?? t("agentsWorkspace.activity.summary", { count: formatNumber(count) });
  const phase = first.phase === "running" && !running ? "unknown" : first.phase;
  const summaryPhase = single ? phase : active ? "running" : failed > 0 ? "failed" : "unknown";
  const status = summaryPhase === "unknown" ? undefined
    : !single && summaryPhase === "failed" ? t("agentsWorkspace.activity.failedCount", { count: formatNumber(failed) })
    : t(phaseLabels[summaryPhase]);

  return (
    <div className="agents-tool-activity">
      <button
        type="button"
        className="agents-tool-activity-toggle"
        aria-expanded={expanded}
        aria-label={status ? `${title} ${status}` : title}
        onClick={() => setExpanded((open) => !open)}
      >
        <ActionIcon name={single?.icon ?? "list"} />
        <span>{title}</span>
        {status && (
          <span className="agents-tool-activity-status" data-phase={summaryPhase}>{status}</span>
        )}
        <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />
      </button>
      {expanded && (
        <ul className="agents-tool-activity-list">
          {rows.map((activity) => {
            const item = presentActivity(activity, t);
            const itemPhase = activity.phase === "running" && !running ? "unknown" : activity.phase;
            const result = (!single || !item.detail || itemPhase === "unknown" || activity.exitCode !== undefined) && (
              <span className="agents-tool-activity-status" data-phase={itemPhase}>
                {(!single || activity.exitCode === undefined) && t(phaseLabels[itemPhase])}
                {activity.exitCode !== undefined && (
                  <span>{t("agentsWorkspace.activity.exitCode", { code: formatNumber(activity.exitCode) })}</span>
                )}
              </span>
            );
            return (
              <li key={activity.id} className="agents-tool-activity-item">
                {!single && <ActionIcon name={item.icon} />}
                <div className="agents-tool-activity-item-body">
                  {!single && (
                    <div className="agents-tool-activity-item-label">
                      <span>{item.title}</span>
                      {result}
                    </div>
                  )}
                  {item.detail && <code>{item.detail}</code>}
                  {single && result}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
