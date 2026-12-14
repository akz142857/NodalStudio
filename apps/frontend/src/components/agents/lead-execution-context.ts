import { createContext } from "react";
import type { AutonomyLevel } from "../../platform/agent-cli-driver";
import type { ProjectPipeline } from "../../platform/agent-pipeline";
import type { LeadRequest } from "../../platform/lead-execution";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";

export interface Project {
  root: string;
  repo: string;
  level: AutonomyLevel;
  pipeline: ProjectPipeline;
  tasks: Map<string, AgentTaskRecord>;
  approvals: Set<string>;
  current: () => boolean;
  refresh: () => void;
  open: (task: AgentTaskRecord) => void;
  retry: (request: LeadRequest) => void;
  changes?: (path: string) => void;
  errors: Record<string, string>;
}

export const LeadExecution = createContext<Project | null>(null);
