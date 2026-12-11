import { stripTerminalControlChars, type AgentToolActivity } from "@nodalstudio/agent-renderer";
import { useState, type ReactNode } from "react";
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
      group: "orchestration" as const,
    };
  }
  const type = Object.hasOwn(activityTypes, activity.category)
    ? activityTypes[activity.category as keyof typeof activityTypes]
    : undefined;
  const knownIdentifier = activity.label === activity.category || (
    !/\s/.test(activity.label) && legacyCategory(activity.label) !== "tool"
  );
  const detail = activity.detail ?? (knownIdentifier ? undefined : activity.label);
  const git = activity.category === "command_execution" && Boolean(detail
    && /(?:^|[\s/"'$])git(?:_bin)?(?=["'\s/]|$)/.test(detail));
  return {
    icon: type?.icon ?? "list" as const,
    title: t(type?.label ?? "agentsWorkspace.activity.tool"),
    detail,
    group: git ? "git" as const : "tools" as const,
  };
}

export function TurnToolActivityBar({ toolsUsed, running, activities = [], evidence = false, quiet = false, duration, progress }: {
  toolsUsed: readonly string[];
  running: boolean;
  activities?: readonly AgentToolActivity[];
  evidence?: boolean;
  quiet?: boolean;
  duration?: string | null;
  progress?: ReactNode;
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
  if (!first && !progress) return null;

  const active = running && rows.some((activity) => activity.phase === "running");
  const count = rows.length;
  const failed = rows.filter((activity) => activity.phase === "failed").length;
  const single = count === 1 ? presentActivity(first, t) : undefined;
  const progressLabel = t("agentsWorkspace.evidence.progressNotes");
  const toolTitle = evidence && !running ? t("agentsWorkspace.evidence.activities", { count: formatNumber(count) })
    : single?.title ?? t("agentsWorkspace.activity.summary", { count: formatNumber(count) });
  const title = first ? (progress ? t("agentsWorkspace.activity.turn") : toolTitle) : progressLabel;
  const phase = first?.phase === "running" && !running ? "unknown" : first?.phase ?? "unknown";
  const summaryPhase = quiet && !active ? "unknown" : single ? phase : active ? "running" : failed > 0 ? "failed" : "unknown";
  const status = summaryPhase === "unknown" ? undefined
    : !single && summaryPhase === "failed" ? t("agentsWorkspace.activity.failedCount", { count: formatNumber(failed) })
    : evidence && single?.group === "orchestration" && summaryPhase === "completed"
      ? t("agentsWorkspace.evidence.callReturned")
    : t(phaseLabels[summaryPhase]);
  const failure = rows.find((activity) => activity.phase === "failed");
  const entries = rows.map((activity) => ({ activity, item: presentActivity(activity, t) }));
  const current = running && entries.filter(({ activity }) => activity.phase === "running").at(-1);

  return (
    <div className="agents-tool-activity">
      <button
        type="button"
        className="agents-tool-activity-toggle"
        aria-expanded={expanded}
        aria-label={status ? `${title} ${status}` : title}
        onClick={() => setExpanded((open) => !open)}
      >
        <ActionIcon name={progress ? "list" : single?.icon ?? "list"} />
        <span>{title}</span>
        {evidence && current && !single && <span className="agents-tool-activity-status">
          {t(`agentsWorkspace.evidence.group.${current.item.group}`)} · {current.item.title}
        </span>}
        {duration && !running && <span className="agents-tool-activity-status">{duration}</span>}
        {status && (
          <span className="agents-tool-activity-status" data-phase={summaryPhase}>{status}</span>
        )}
        <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />
      </button>
      {evidence && !quiet && failure && !expanded && <span className="agents-evidence-failure">
        {t("agentsWorkspace.evidence.failedAction", { action: presentActivity(failure, t).title })}
      </span>}
      {expanded && progress && <div className="agents-tool-progress">
        {first && <div className="agents-evidence-group">{progressLabel}</div>}
        {progress}
      </div>}
      {expanded && first && (
        <ul className="agents-tool-activity-list">
          {entries.map(({ activity, item }, index) => {
            const itemPhase = activity.phase === "running" && !running ? "unknown" : activity.phase;
            const groupHeading = evidence && entries[index - 1]?.item.group !== item.group;
            const rowStatus = item.group === "orchestration" && itemPhase === "completed"
              ? t("agentsWorkspace.evidence.callReturned") : t(phaseLabels[itemPhase]);
            const truncated = activity.detailTruncated || (!activity.detail && activity.label.length === 240);
            const output = activity.output && stripTerminalControlChars(activity.output);
            const label = evidence && (!single || item.group === "orchestration");
            const result = (!single || label || !item.detail || itemPhase === "unknown" || activity.exitCode !== undefined) && (
              <span className="agents-tool-activity-status" data-phase={itemPhase}>
                {(!single || activity.exitCode === undefined) && rowStatus}
                {activity.exitCode !== undefined && (
                  <span>{t("agentsWorkspace.activity.exitCode", { code: formatNumber(activity.exitCode) })}</span>
                )}
              </span>
            );
            return (
              <li key={activity.id}>
                {groupHeading && <div className="agents-evidence-group">{t(`agentsWorkspace.evidence.group.${item.group}`)}</div>}
                <div className="agents-tool-activity-item">
                  {(!single || label) && <ActionIcon name={item.icon} />}
                  <div className="agents-tool-activity-item-body">
                    {(!single || label) && (
                      <div className="agents-tool-activity-item-label">
                        <span>{item.title}</span>
                        {result}
                      </div>
                    )}
                    {item.detail && (evidence ? <details className="agents-evidence-command">
                      <summary>{t(truncated ? "agentsWorkspace.evidence.commandExcerpt" : "agentsWorkspace.evidence.details")}</summary>
                      <code>{item.detail}</code>
                    </details> : <code>{item.detail}</code>)}
                    {output && <details className="agents-tool-output">
                      <summary>{t(activity.outputTruncated ? "agentsWorkspace.activity.outputExcerpt" : "agentsWorkspace.activity.output")}</summary>
                      <pre dir="ltr">{output}</pre>
                    </details>}
                    {single && !label && result}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
