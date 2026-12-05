import { useId } from "react";
import { useI18n } from "../../../i18n";
import { AgentAvatar } from "./AgentAvatar";
import {
  AVATAR_PORTRAIT_GROUPS,
  AVATAR_PORTRAIT_REGISTRY,
  getAvatarPortraitLabel,
  HIDDEN_AVATAR_PORTRAIT_REGISTRY,
  type AgentAvatarIdentity,
} from "./avatar-registry";

export interface AgentAvatarPickerProps {
  id: string;
  value: AgentAvatarIdentity;
  hiddenUnlocked: boolean;
  disabled?: boolean;
  onChange: (next: AgentAvatarIdentity) => void;
}

const HAS_PLACEHOLDERS = AVATAR_PORTRAIT_REGISTRY.some(({ placeholder }) => Boolean(placeholder));

export function AgentAvatarPicker({
  id,
  value,
  hiddenUnlocked,
  disabled,
  onChange,
}: AgentAvatarPickerProps) {
  const { t } = useI18n();
  const radioName = useId();
  const placeholderNoteId = useId();
  const placeholderStatusId = useId();
  const groups = hiddenUnlocked
    ? [...AVATAR_PORTRAIT_GROUPS, {
        labelKey: "agentsWorkspace.hiddenAvatarsTitle" as const,
        portraits: HIDDEN_AVATAR_PORTRAIT_REGISTRY,
      }]
    : AVATAR_PORTRAIT_GROUPS;

  return (
    <div
      id={id}
      className="agent-avatar-picker"
      role="radiogroup"
      aria-label={t("agentsWorkspace.rosterChangeAvatar")}
      aria-describedby={HAS_PLACEHOLDERS ? placeholderNoteId : undefined}
    >
      {HAS_PLACEHOLDERS && (
        <>
          <p id={placeholderNoteId} className="agent-avatar-picker-note">
            {t("agentsWorkspace.avatar.placeholderGuide")}
          </p>
          <span id={placeholderStatusId} className="visually-hidden">{t("agentsWorkspace.avatar.placeholder")}</span>
        </>
      )}
      {groups.map((group) => (
        <div key={group.labelKey} role="group" aria-labelledby={`${id}-${group.labelKey}`}>
          <h3 id={`${id}-${group.labelKey}`} className="agent-avatar-picker-heading">{t(group.labelKey)}</h3>
          <div className="agent-avatar-picker-grid">
            {group.portraits.map((portrait) => {
              const portraitLabel = getAvatarPortraitLabel(portrait.id, t);
              return (
                <label
                  key={portrait.id}
                  className="agent-avatar-picker-tile"
                  data-hidden={portrait.isHidden ? "true" : undefined}
                  title={portraitLabel}
                >
                  <input
                    className="visually-hidden"
                    type="radio"
                    name={radioName}
                    value={portrait.id}
                    aria-label={portraitLabel}
                    aria-describedby={portrait.placeholder ? placeholderStatusId : undefined}
                    checked={value.portraitId === portrait.id}
                    disabled={disabled}
                    onChange={() => onChange({ portraitId: portrait.id })}
                  />
                  <AgentAvatar portraitId={portrait.id} size="md" />
                  <span>{portraitLabel}</span>
                </label>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
