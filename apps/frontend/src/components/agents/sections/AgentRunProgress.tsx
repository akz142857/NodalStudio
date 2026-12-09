import type { AgentToolActivity } from "@nodalstudio/agent-renderer";
import { useEffect, useState } from "react";
import { useI18n, type Translate } from "../../../i18n";
import type { AgentNativeTool } from "../../code-view/agents/agent-types";
import { useLiveTurnForSession, type AgentTurnsStore, type LiveTurnStream } from "../state/agent-turns-store";

function activityLabel(activity: AgentToolActivity, t: Translate) {
  const command = (activity.detail ?? activity.label).replace(/^(?:\S*\/)?(?:zsh|bash|sh)\s+-lc\s+['"]?/, "");
  if (/github[^\s]*\.fetch_workflow_job_logs$/i.test(activity.label)) return t("agentsWorkspace.progress.ciLogs");
  if (activity.category === "web_search") return t("agentsWorkspace.progress.webSearch");
  if (activity.category === "file_change") return t("agentsWorkspace.progress.fileChange");
  if (activity.category === "file_read") return t("agentsWorkspace.progress.readFiles");
  if (activity.category === "directory_list") return t("agentsWorkspace.progress.listDirectory");
  if (activity.category === "file_search") return t("agentsWorkspace.progress.searchFiles");
  if (activity.category !== "command_execution") return t("agentsWorkspace.progress.tool");
  if (/^git\s+(?:--no-pager\s+)?diff\b/.test(command)) return t("agentsWorkspace.progress.gitDiff");
  if (/^(?:cat|nl|sed|head|tail)\s/.test(command)) return t("agentsWorkspace.progress.readFiles");
  if (/^(?:rg|grep|find)\s/.test(command)) return t("agentsWorkspace.progress.searchFiles");
  if (/^(?:go test|cargo test|pnpm (?:test|.*\bexec vitest)|npm test)\b/.test(command)) return t("agentsWorkspace.progress.tests");
  return t("agentsWorkspace.progress.command");
}

function Elapsed({ startedAt, lastEventAt }: { startedAt: number; lastEventAt: number }) {
  const { t, formatNumber } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
  const idle = Math.floor((now - lastEventAt) / 1000);
  const duration = elapsed < 60
    ? t("agentsWorkspace.progress.seconds", { seconds: formatNumber(elapsed) })
    : t("agentsWorkspace.progress.minutesSeconds", {
      minutes: formatNumber(Math.floor(elapsed / 60)), seconds: formatNumber(elapsed % 60),
    });

  return <span className="agents-run-progress-time">
    {t("agentsWorkspace.progress.elapsed", { duration })}
    {idle >= 30 && <span>{t("agentsWorkspace.progress.noEvents", { seconds: formatNumber(idle) })}</span>}
  </span>;
}

function AgentRunProgress({ turn, tool }: { turn: LiveTurnStream; tool: string }) {
  const { t } = useI18n();
  const current = turn.activities?.slice().reverse().find((activity) => activity.phase === "running");
  const latest = turn.activities?.find((activity) => activity.id === turn.lastActivityId) ?? turn.activities?.at(-1);
  const label = turn.lastSignal === "done" || turn.lastSignal === "error"
    ? t("agentsWorkspace.progress.finishing")
    : current ? activityLabel(current, t)
    : latest && latest.phase !== "unknown" && turn.lastSignal === "tool" ? t(
      latest.phase === "failed" ? "agentsWorkspace.progress.toolFailed" : "agentsWorkspace.progress.toolFinished",
      { tool: activityLabel(latest, t) },
    )
    : turn.lastSignal === "delta" ? t("agentsWorkspace.progress.receiving")
    : turn.lastSignal === "tool" ? t("agentsWorkspace.progress.tool")
    : turn.lastEventAtMs ? t("agentsWorkspace.progress.waiting", { tool })
    : t("agentsWorkspace.progress.starting", { tool });

  return <div className="agents-run-progress">
    <span className="agents-chat-status-dot" data-status="running" aria-hidden="true" />
    <span className="agents-run-progress-label" role="status">{label}</span>
    <Elapsed startedAt={turn.startedAtMs} lastEventAt={turn.lastEventAtMs ?? turn.startedAtMs} />
  </div>;
}

export function ActiveAgentRunProgress({ store, repoKey, sessionId, toolLabels }: {
  store: AgentTurnsStore;
  repoKey: string;
  sessionId: string;
  toolLabels: Record<AgentNativeTool, string>;
}) {
  const turn = useLiveTurnForSession(store, repoKey, sessionId);
  return turn ? <AgentRunProgress turn={turn} tool={toolLabels[turn.tool]} /> : null;
}
