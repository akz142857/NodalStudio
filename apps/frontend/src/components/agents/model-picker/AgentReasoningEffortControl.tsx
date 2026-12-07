import { useId } from "react";
import { useI18n } from "../../../i18n";
import type { AgentReasoningEffort } from "../../code-view/agents/agent-types";
import { getEffortLabel } from "./engine-capabilities";
import "./model-picker.css";

export function AgentReasoningEffortControl({ stops, value, disabled, onChange }: {
  stops: readonly AgentReasoningEffort[];
  value: AgentReasoningEffort;
  disabled?: boolean;
  onChange: (effort: AgentReasoningEffort) => void;
}) {
  const { t } = useI18n();
  const name = useId();
  if (stops.length < 2) return null;

  return (
    <div className="agent-cap-effort-field">
      <span id={`${name}-label`} className="agent-cap-section-label">
        {t("agentsWorkspace.modelPicker.effortLabel")}
      </span>
      <div className="agent-cap-effort-segmented" role="radiogroup" aria-labelledby={`${name}-label`}>
        {stops.map((stop) => (
          <label key={stop} className="agent-cap-effort-seg-btn">
            <input
              type="radio"
              name={name}
              checked={stop === value}
              disabled={disabled}
              onChange={() => onChange(stop)}
            />
            <span>{getEffortLabel(stop, t)}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
