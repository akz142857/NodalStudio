import { useI18n } from "../../i18n";
import type { NativeAgentToolStatus } from "../../platform/agent-tools";
import { ActionIcon } from "../ActionIcon";
import {
  AGENT_NATIVE_TOOLS,
  type AgentNativeTool,
} from "../code-view/agents/agent-types";

export interface AgentEnginePickerProps {
  value: AgentNativeTool;
  toolLabels: Record<AgentNativeTool, string>;
  nativeTools: readonly NativeAgentToolStatus[];
  onChange: (toolId: AgentNativeTool) => void;
}

export function AgentEnginePicker({
  value,
  toolLabels,
  nativeTools,
  onChange,
}: AgentEnginePickerProps) {
  const { t } = useI18n();

  return (
    <div
      className="agent-profile-engine-grid"
      role="radiogroup"
      aria-label={t("agentsWorkspace.sheetFieldTool")}
    >
      {AGENT_NATIVE_TOOLS.map((toolId) => {
        const selected = value === toolId;
        const status = nativeTools.find((item) => item.id === toolId);
        const available = status ? status.available : true;
        return (
          <button
            key={toolId}
            type="button"
            role="radio"
            aria-checked={selected}
            className="agent-profile-engine-card"
            data-selected={selected ? "true" : "false"}
            data-available={available ? "true" : "false"}
            onClick={() => onChange(toolId)}
          >
            <span className="agent-profile-engine-card-main">
              <span className="agent-profile-engine-name">{toolLabels[toolId]}</span>
              <span className="agent-profile-engine-status">
                <span className="agent-profile-engine-dot" aria-hidden="true" />
                <span>
                  {available
                    ? t("agentsWorkspace.installedBadge")
                    : t("agentsWorkspace.notDetectedBadge")}
                </span>
              </span>
            </span>
            {selected && (
              <span className="agent-profile-engine-check" aria-hidden="true">
                <ActionIcon name="check" />
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
