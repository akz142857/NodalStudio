import { createContext } from "react";
import type { AutonomyLevel } from "../../platform/agent-cli-driver";
import type { PipelineEngine } from "../../platform/agent-engine-registry";
import type { ProjectPipeline } from "../../platform/agent-pipeline";
import type { LeadRequest } from "../../platform/lead-execution";
import type { AgentTaskRecord, PipelineCollaboration } from "../code-view/agents/agent-types";
import type { PipelineTeamChoices } from "./PipelineAssignments";

export interface Project {
  root: string;
  repo: string;
  level: AutonomyLevel;
  pipeline: ProjectPipeline;
  tasks: Map<string, AgentTaskRecord>;
  approvals: Set<string>;
  availableEngines?: readonly PipelineEngine[];
  teamChoices?: PipelineTeamChoices;
  defaultCollaboration?: PipelineCollaboration | null;
  current: () => boolean;
  refresh: () => void;
  open: (task: AgentTaskRecord) => void;
  retry: (request: LeadRequest) => void;
  changes?: (path: string) => void;
  errors: Record<string, string>;
}

export const LeadExecution = createContext<Project | null>(null);
