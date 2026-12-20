import { useMemo, type ReactNode } from "react";
import type { AutonomyLevel } from "../../platform/agent-cli-driver";
import type { PipelineEngine } from "../../platform/agent-engine-registry";
import type { PipelinePolicy, ProjectPipeline } from "../../platform/agent-pipeline";
import type { LeadRequest } from "../../platform/lead-execution";
import type { AgentTaskRecord, PipelineCollaboration } from "../code-view/agents/agent-types";
import type { DocTaskReturnTarget } from "../docs/handoff";
import type { PipelineTeamChoices } from "./PipelineAssignments";
import { LeadExecution, type OpenTaskIntent, type Project } from "./lead-execution-context";

export interface LeadExecutionBridgeProps {
  enabled: boolean;
  repoKey: string;
  root: string;
  pipeline?: ProjectPipeline;
  policy?: PipelinePolicy;
  level: AutonomyLevel;
  allRepoTasks: readonly AgentTaskRecord[];
  approvals: Set<string>;
  availableEngines?: readonly PipelineEngine[];
  teamChoices?: PipelineTeamChoices;
  defaultCollaboration?: PipelineCollaboration | null;
  isCurrentRepo: () => boolean;
  onOpenTask: (task: AgentTaskRecord, intent?: OpenTaskIntent) => void;
  onRetryRequest: (request: LeadRequest) => void;
  onRefresh: () => void;
  errors: Record<string, string>;
  onOpenChanges?: (path: string, originTask?: DocTaskReturnTarget) => void;
  onOpenModelSettings?: () => void;
  onOpenTestSettings?: () => void;
  onOpenProjectSelector?: () => void;
  onRedetectTools?: () => void;
  children: ReactNode;
}

/**
 * Provides LeadExecution context with a full task map that INCLUDES stage === "done" tasks
 * (unlike the active-only board map) so LeadContext accurately hides freeze_task for
 * completed tasks, and supplies available pipeline engines for P0-04 team validation.
 */
export function LeadExecutionBridge({
  enabled,
  repoKey,
  root,
  pipeline,
  policy,
  level,
  allRepoTasks,
  approvals,
  availableEngines,
  teamChoices,
  defaultCollaboration,
  isCurrentRepo,
  onOpenTask,
  onRetryRequest,
  onRefresh,
  errors,
  onOpenChanges,
  onOpenModelSettings,
  onOpenTestSettings,
  onOpenProjectSelector,
  onRedetectTools,
  children,
}: LeadExecutionBridgeProps) {
  const leadTasksById = useMemo(
    () => new Map(
      allRepoTasks
        .filter(task => task.repoKey === repoKey && !task.isWorktreeSnapshot)
        .map(task => [task.id, task]),
    ),
    [allRepoTasks, repoKey],
  );

  const value: Project | null = enabled && pipeline && policy
    ? {
      repo: repoKey,
      root,
      pipeline,
      level,
      current: isCurrentRepo,
      tasks: leadTasksById,
      approvals,
      availableEngines,
      teamChoices,
      defaultCollaboration,
      open: onOpenTask,
      retry: onRetryRequest,
      refresh: onRefresh,
      errors,
      changes: onOpenChanges,
      openModelSettings: onOpenModelSettings,
      openTestSettings: onOpenTestSettings,
      openProjectSelector: onOpenProjectSelector,
      redetectTools: onRedetectTools,
    }
    : null;

  return <LeadExecution.Provider value={value}>{children}</LeadExecution.Provider>;
}
