import { useRef } from "react";
import { useI18n } from "../../i18n";
import type { UpgradeCelebration } from "../../platform";
import { AgentPortraitCard } from "../agents/avatar/AgentPortraitCard";
import { getAvatarPortraitLabel, isValidPortraitId } from "../agents/avatar/avatar-registry";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";

export function UpgradeCelebrationNotice({ celebration, obscured, reduceMotion, onDismiss, onRestoreFocus }: {
  celebration?: UpgradeCelebration;
  obscured: boolean;
  reduceMotion: boolean;
  onDismiss: () => void;
  onRestoreFocus: () => void;
}) {
  const { t } = useI18n();
  const notice = useRef<HTMLElement>(null);
  const candidate = celebration?.portraitId;
  const portraitId = isValidPortraitId(candidate) ? candidate : undefined;
  const label = portraitId ? getAvatarPortraitLabel(portraitId, t) : undefined;
  const summary = celebration ? t("updates.celebration.title", { version: celebration.version }) : undefined;

  function dismiss() {
    if (notice.current?.contains(document.activeElement)) onRestoreFocus();
    onDismiss();
  }

  return <>
    <span className="upgrade-announcement" aria-live="polite" aria-atomic="true">{summary && label ? `${summary}. ${label}` : summary}</span>
    {celebration && <aside ref={notice} aria-label={t("updates.celebration.label")} className="upgrade-celebration" hidden={obscured} onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    }}>
      <AgentPortraitCard key={celebration.version} portraitId={portraitId} active={!obscured} reduceMotion={reduceMotion} portraitOnly header={<>
        <span className="upgrade-celebration-status"><ActionIcon name="check" />{summary}</span>
        <IconButton icon="close" className="upgrade-celebration-close" label={t("updates.celebration.close")} onClick={dismiss} />
      </>} />
    </aside>}
  </>;
}
