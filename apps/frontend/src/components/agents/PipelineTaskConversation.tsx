import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { getAgentOrchestratorArtifact } from "../../platform/agent-cli-driver";
import { readPipelineResult, type PipelineRun } from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";
import type { AgentRunRecord } from "../code-view/agents/agent-types";
import { AgentProgressMessages } from "./AgentProgressMessages";
import { TurnToolActivityBar } from "./TurnToolActivityBar";
import { codexAnswerItems } from "./conversation-timeline";
import type { PipelineRoleActivity } from "./pipeline-presence";
import { AgentTurnRenderer, type AgentMessageBlock } from "./renderer";
import { useAgentTurns, type AgentTurnsStore } from "./state/agent-turns-store";

export function PipelineTaskConversation({
  repoKey, activity, roleLabel, savedRun, pipelineRun, active, visible, choices, decisions,
  turnsStore, onSelect, onOpenTask, onCopy, onOpenFilePath,
}: {
  repoKey: string;
  activity: PipelineRoleActivity;
  roleLabel: string;
  savedRun?: AgentRunRecord;
  pipelineRun?: PipelineRun;
  active: boolean;
  visible: boolean;
  choices: readonly PipelineRoleActivity[];
  decisions?: ReactNode;
  turnsStore: AgentTurnsStore;
  onSelect: (activity: PipelineRoleActivity) => void;
  onOpenTask: () => void;
  onCopy: (text: string) => void;
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }) => void;
}) {
  const { t } = useI18n();
  const live = useAgentTurns(turnsStore, state => Object.values(state.byRequestId).find(
    turn => turn.runId === activity.runId && turn.repoKey === repoKey,
  ));
  const recent = useAgentTurns(turnsStore, state => state.recentTaskTurns[activity.runId]);
  const localSnapshot = live ?? (recent?.repoKey === repoKey ? recent : undefined);
  const result = pipelineRun ? readPipelineResult(pipelineRun) : null;
  const artifactId = typeof result?.artifactId === "string" ? result.artifactId : null;
  const report = useQuery({
    queryKey: ["agent-pipeline-report", artifactId],
    queryFn: () => getAgentOrchestratorArtifact(artifactId!),
    enabled: Boolean(artifactId),
    networkMode: "always",
    retry: false,
  });
  const nativeMessages = localSnapshot?.nativeMessages ?? savedRun?.nativeMessages ?? [];
  const answers = codexAnswerItems(nativeMessages);
  const progress = nativeMessages.filter(item => item.phase !== "final_answer" && item.phase !== "partial_answer"
    && !answers.includes(item) && item.text.trim());
  const content = pipelineRun && report.data?.planId === pipelineRun.planId && report.data.stepId === pipelineRun.stepId
    ? report.data.content : undefined;
  const reply = content || savedRun?.responseText || localSnapshot?.text;
  const output: AgentMessageBlock[] = answers.length && !content
    ? answers.map((item, index) => ({
      type: "markdown", id: item.id, text: item.text, streaming: Boolean(live) && index === answers.length - 1,
    }))
    : reply ? [{ type: "markdown", id: activity.runId, text: reply, streaming: Boolean(live) }] : [];
  const tools = localSnapshot?.toolsUsed ?? savedRun?.toolsUsed ?? [];
  const toolActivities = localSnapshot?.activities ?? savedRun?.toolActivities;
  const error = typeof result?.error === "string" ? result.error.replace(/^[a-z_]+::/, "") : savedRun?.errorMessage;
  const currentState = pipelineRun?.state ?? savedRun?.status;
  const finished = currentState === "completed";
  const failed = currentState === "failed" || currentState === "blocked"
    || currentState === "interrupted" || currentState === "cancelled";
  const status = finished || failed ? t(`agentPipeline.state.${currentState}`)
    : t(`agentPipeline.roster.${activity.phase}`);
  const stream = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  useLayoutEffect(() => {
    if (visible && following.current && stream.current) stream.current.scrollTop = stream.current.scrollHeight;
  }, [reply, tools.length, toolActivities, progress.length, status, visible]);

  const task = activity.task;
  const checkoutName = activity.worktreePath?.split(/[/\\]/).filter(Boolean).at(-1);
  return <div className="agents-task-conversation">
    <div className="agents-task-conversation-context">
      <div className="agents-task-conversation-heading">
        <div>
          <h3>{task.title}</h3>
          <small>{[roleLabel, activity.step?.engine && t(`agentPipeline.engine.${activity.step.engine}`)].filter(Boolean).join(" · ")}</small>
        </div>
        <span className="agents-pipeline-state" role="status" data-tone={failed ? "danger" : finished ? "success" : active && activity.running ? "active" : "neutral"}>
          {status}
        </span>
      </div>
      {choices.length > 1 && <select className="ds-select" aria-label={t("agentPipeline.drawer.chooseRun")} value={activity.runId}
        onChange={event => {
          const selected = choices.find(choice => choice.runId === event.target.value);
          if (selected) onSelect(selected);
        }}>
        {choices.map(choice => <option key={choice.runId} value={choice.runId}>
          {[choice.task.title, choice.step?.title].filter(Boolean).join(" · ")}
        </option>)}
      </select>}
      {activity.step?.title && <p className="agents-task-conversation-step">{activity.step.title}</p>}
      <p className="agents-task-conversation-goal">{activity.step?.goal || task.goal}</p>
      {checkoutName && <small className="agents-task-conversation-checkout" title={activity.worktreePath ?? undefined}>
        {t("agentsWorkspace.worktreeToolbarContext", { name: checkoutName })}
      </small>}
      <div className="agents-task-conversation-links">
        <Button size="small" variant="ghost" onClick={onOpenTask}>
          {t("agentPipeline.openTask")} <ActionIcon name="chevronRight" />
        </Button>
      </div>
    </div>
    <div className="agents-task-conversation-output" ref={stream} tabIndex={0}
      aria-label={t("agentPipeline.drawer.output")}
      onScroll={event => {
        const node = event.currentTarget;
        following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32;
        setShowLatest(!following.current);
      }}>
      {decisions}
      {error && <p role="alert" className="agents-task-conversation-error">{error}</p>}
      {(tools.length > 0 || progress.length > 0) && <TurnToolActivityBar toolsUsed={tools} activities={toolActivities} running={Boolean(live)}
        progress={progress.length > 0 ? <AgentProgressMessages messages={progress} onCopy={onCopy}
          onOpenFilePath={onOpenFilePath} worktreePath={activity.worktreePath ?? undefined} /> : null} />}
      {output.length > 0 ? <AgentTurnRenderer blocks={output} onCopy={onCopy} markdownClassName="agents-chat-markdown"
        onOpenFilePath={onOpenFilePath} worktreePath={activity.worktreePath ?? undefined} />
        : !error && <p className="agents-task-meta" role="status">{t(active || report.isFetching
          ? "agentPipeline.drawer.waitingOutput" : "agentPipeline.drawer.noOutput")}</p>}
    </div>
    {showLatest && <Button className="agents-task-conversation-latest" size="small" onClick={() => {
      following.current = true;
      setShowLatest(false);
      if (stream.current) stream.current.scrollTop = stream.current.scrollHeight;
    }}><ActionIcon name="chevronDown" /> {t("agentPipeline.drawer.latest")}</Button>}
  </div>;
}
