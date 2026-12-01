import { useI18n } from "../../../i18n";
import { ActionIcon } from "../../ActionIcon";
import type {
  AgentAvatarColor,
  AgentAvatarExpression,
  AgentAvatarShape,
} from "../../code-view/agents/agent-types";
import { AgentAvatar } from "./AgentAvatar";
import {
  AGENT_AVATAR_COLORS,
  AGENT_AVATAR_EXPRESSIONS,
  AGENT_AVATAR_SHAPES,
  randomizeAgentIdentity,
  type AgentAvatarIdentity,
} from "./avatar-registry";

export interface AgentAvatarPickerProps {
  value: AgentAvatarIdentity;
  onChange: (next: AgentAvatarIdentity) => void;
}

export function AgentAvatarPicker({
  value,
  onChange,
}: AgentAvatarPickerProps) {
  const { t } = useI18n();

  const update = (patch: Partial<AgentAvatarIdentity>) => {
    onChange({ ...value, ...patch });
  };

  return (
    <div className="agent-avatar-picker" role="region" aria-label={t("agentsWorkspace.rosterChangeAvatar")}>
      <div className="agent-avatar-picker-rows">
        <div className="agent-avatar-picker-field">
          <span className="agent-avatar-picker-label">{t("agentsWorkspace.rosterAvatarShape")}</span>
          <div
            className="agent-avatar-picker-row"
            role="radiogroup"
            aria-label={t("agentsWorkspace.rosterAvatarShape")}
          >
            {AGENT_AVATAR_SHAPES.map((shape: AgentAvatarShape) => (
              <button
                key={shape}
                type="button"
                role="radio"
                aria-checked={value.shape === shape}
                className="agent-avatar-picker-chip"
                data-selected={value.shape === shape ? "true" : "false"}
                onClick={() => update({ shape })}
                aria-label={shape}
              >
                <AgentAvatar shape={shape} color={value.color} expression={value.expression} size="xs" />
              </button>
            ))}
          </div>
        </div>

        <div className="agent-avatar-picker-field">
          <span className="agent-avatar-picker-label">{t("agentsWorkspace.rosterAvatarExpression")}</span>
          <div
            className="agent-avatar-picker-row"
            role="radiogroup"
            aria-label={t("agentsWorkspace.rosterAvatarExpression")}
          >
            {AGENT_AVATAR_EXPRESSIONS.map((expression: AgentAvatarExpression) => (
              <button
                key={expression}
                type="button"
                role="radio"
                aria-checked={value.expression === expression}
                className="agent-avatar-picker-chip"
                data-selected={value.expression === expression ? "true" : "false"}
                onClick={() => update({ expression })}
                aria-label={expression}
              >
                <AgentAvatar shape={value.shape} color={value.color} expression={expression} size="xs" />
              </button>
            ))}
          </div>
        </div>

        <div className="agent-avatar-picker-field">
          <span className="agent-avatar-picker-label">{t("agentsWorkspace.rosterAvatarColor")}</span>
          <div className="agent-avatar-picker-color-wrap">
            <div
              className="agent-avatar-picker-row agent-avatar-picker-row--colors"
              role="radiogroup"
              aria-label={t("agentsWorkspace.rosterAvatarColor")}
            >
              {AGENT_AVATAR_COLORS.map((color: AgentAvatarColor) => (
                <button
                  key={color}
                  type="button"
                  role="radio"
                  aria-checked={value.color === color}
                  className={`agent-avatar-color-swatch agent-avatar--${color}`}
                  data-selected={value.color === color ? "true" : "false"}
                  onClick={() => update({ color })}
                  aria-label={color}
                />
              ))}
            </div>
            <button
              type="button"
              className="agent-avatar-picker-random"
              onClick={() => onChange(randomizeAgentIdentity(value))}
              aria-label={t("agentsWorkspace.rosterRandomAvatar")}
              title={t("agentsWorkspace.rosterRandomAvatar")}
            >
              <ActionIcon name="refresh" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
