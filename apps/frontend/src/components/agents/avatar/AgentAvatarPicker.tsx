import { useI18n } from "../../../i18n";
import { AgentAvatar } from "./AgentAvatar";
import {
  AVATAR_PORTRAIT_REGISTRY,
  getAvatarPortraitLabel,
  HIDDEN_AVATAR_PORTRAIT_REGISTRY,
  type AgentAvatarIdentity,
} from "./avatar-registry";

export interface AgentAvatarPickerProps {
  value: AgentAvatarIdentity;
  hiddenUnlocked: boolean;
  onChange: (next: AgentAvatarIdentity) => void;
}

export function AgentAvatarPicker({
  value,
  hiddenUnlocked,
  onChange,
}: AgentAvatarPickerProps) {
  const { t } = useI18n();

  return (
    <div
      className="agent-avatar-picker"
      role="radiogroup"
      aria-label={t("agentsWorkspace.rosterChangeAvatar")}
    >
      <div className="agent-avatar-picker-grid">
        {AVATAR_PORTRAIT_REGISTRY.map((portrait) => {
          const isSelected = value.portraitId === portrait.id;
          const portraitLabel = getAvatarPortraitLabel(portrait.id, t);
          return (
            <button
              key={portrait.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className="agent-avatar-picker-tile"
              data-selected={isSelected ? "true" : "false"}
              onClick={() => onChange({ portraitId: portrait.id })}
              aria-label={portraitLabel}
              title={portraitLabel}
            >
              <AgentAvatar portraitId={portrait.id} size="md" />
            </button>
          );
        })}
      </div>

      {hiddenUnlocked && (
        <div className="agent-avatar-picker-grid agent-avatar-picker-grid--hidden">
          {HIDDEN_AVATAR_PORTRAIT_REGISTRY.map((portrait) => {
            const isSelected = value.portraitId === portrait.id;
            const portraitLabel = getAvatarPortraitLabel(portrait.id, t);
            return (
              <button
                key={portrait.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                className="agent-avatar-picker-tile agent-avatar-picker-tile--hidden"
                data-selected={isSelected ? "true" : "false"}
                onClick={() => onChange({ portraitId: portrait.id })}
                aria-label={portraitLabel}
                title={portraitLabel}
              >
                <AgentAvatar portraitId={portrait.id} size="md" />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
