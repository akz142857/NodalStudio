import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useI18n } from "../../../i18n";
import type { AgentAvatarPortraitId } from "../../code-view/agents/agent-types";
import { ActionIcon } from "../../ActionIcon";
import { AVATAR_PORTRAIT_GROUPS, getAvatarPortraitSpec } from "./avatar-registry";
import { useCardReveal } from "./use-card-reveal";
import "./agent-portrait-card.css";

function portraitTheme(portraitId?: AgentAvatarPortraitId) {
  if (portraitId === "taoist-brows") return "jade";
  if (portraitId === "nikola-tesla") return "circuit";
  if (portraitId === "pablo-picasso") return "atelier";
  const group = AVATAR_PORTRAIT_GROUPS.find(({ portraits }) => portraits.some(({ id }) => id === portraitId));
  if (group?.id === "prehistoric") return "fossil";
  return group?.id === "mythic" ? "mythic" : "studio";
}

export function AgentPortraitCard({ portraitId, header, active, reduceMotion, portraitOnly = false }: {
  portraitId?: AgentAvatarPortraitId;
  header: ReactNode;
  active: boolean;
  reduceMotion: boolean;
  portraitOnly?: boolean;
}) {
  const { t } = useI18n();
  const card = useRef<HTMLDivElement>(null);
  const foilHost = useRef<HTMLDivElement>(null);
  const [failedSrc, setFailedSrc] = useState<string>();
  const theme = portraitTheme(portraitId);
  const portrait = portraitId ? getAvatarPortraitSpec(portraitId) : undefined;
  const src = portrait?.src;
  const label = portrait ? t(portrait.labelKey) : undefined;
  const field = theme === "circuit" ? t("agentsWorkspace.avatar.field.electricalEngineering")
    : theme === "atelier" ? t("agentsWorkspace.avatar.field.modernArt") : undefined;
  const foilTheme = !portraitOnly && (theme === "jade" || theme === "circuit") ? theme : undefined;
  useCardReveal(card, foilHost, { active, reduceMotion, foilTheme });

  return <div ref={card} className="agent-portrait-card" data-theme={theme} data-portrait-only={portraitOnly || undefined}
    style={!portraitOnly && portrait ? { "--portrait-card-backdrop": portrait.backgroundColor } as CSSProperties : undefined}>
    <div className="agent-portrait-card-header">{header}</div>
    <div className="agent-portrait-card-art" aria-hidden="true">
      {!portraitOnly && <>
        <div className="agent-portrait-card-pattern" />
        <div className="agent-portrait-card-sheen" />
        <div ref={foilHost} className="agent-portrait-card-foil" />
      </>}
      {src && src !== failedSrc ? <img src={src} alt="" width={128} height={128} data-cutout={portrait?.transparent}
        onError={() => setFailedSrc(src)} />
        : <span className="agent-portrait-card-placeholder"><ActionIcon name="badge" /></span>}
    </div>
    <div className="agent-portrait-card-caption">
      {label && <strong>{label}</strong>}
      {field && <span>{field}</span>}
    </div>
  </div>;
}
