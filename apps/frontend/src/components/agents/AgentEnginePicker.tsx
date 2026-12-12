import { useRef } from "react";
import { useI18n } from "../../i18n";
import { isInstalledAgentCli, type NativeAgentToolStatus } from "../../platform/agent-tools";
import { ActionIcon } from "../ActionIcon";
import {
  AGENT_NATIVE_TOOLS,
  type AgentNativeTool,
} from "../code-view/agents/agent-types";

export interface AgentEnginePickerProps {
  value: AgentNativeTool;
  toolLabels: Record<AgentNativeTool, string>;
  nativeTools: readonly NativeAgentToolStatus[];
  locked?: boolean;
  onChange: (toolId: AgentNativeTool) => void;
}

export function AgentEnginePicker({
  value,
  toolLabels,
  nativeTools,
  locked = false,
  onChange,
}: AgentEnginePickerProps) {
  const { t } = useI18n();
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  return (
    <div
      className="agent-profile-engine-grid"
      role="radiogroup"
      aria-label={t("agentsWorkspace.sheetFieldTool")}
      aria-disabled={locked || undefined}
      data-locked={locked ? "true" : "false"}
    >
      {AGENT_NATIVE_TOOLS.map((toolId, index) => {
        const selected = value === toolId;
        const status = nativeTools.find((item) => item.id === toolId);
        const available = isInstalledAgentCli(status);
        return (
          <button
            key={toolId}
            ref={(node) => {
              radioRefs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={locked && !selected}
            tabIndex={selected ? 0 : -1}
            className="agent-profile-engine-card"
            data-selected={selected ? "true" : "false"}
            data-available={available ? "true" : "false"}
            onClick={() => {
              if (!locked) onChange(toolId);
            }}
            onKeyDown={(event) => {
              if (locked) return;
              let nextIndex: number;
              if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                nextIndex = (index + 1) % AGENT_NATIVE_TOOLS.length;
              } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                nextIndex = (index - 1 + AGENT_NATIVE_TOOLS.length) % AGENT_NATIVE_TOOLS.length;
              } else if (event.key === "Home") {
                nextIndex = 0;
              } else if (event.key === "End") {
                nextIndex = AGENT_NATIVE_TOOLS.length - 1;
              } else {
                return;
              }
              event.preventDefault();
              const nextTool = AGENT_NATIVE_TOOLS[nextIndex];
              if (!nextTool) return;
              radioRefs.current[nextIndex]?.focus();
              onChange(nextTool);
            }}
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
