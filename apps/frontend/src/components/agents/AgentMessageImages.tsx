import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { ImageBlockCard, parseAgentDocument } from "./renderer";

export function AgentMessageImages({ images, worktreePath, text }: {
  images?: readonly (string | null)[];
  worktreePath?: string | null;
  text?: string;
}) {
  const { t } = useI18n();
  if (!images?.length) return null;
  const shown = new Set(text && text.includes("![") ? parseAgentDocument(text)
    .flatMap((block) => block.type === "image" ? [block.src] : []) : []);
  const unique = images.filter((src) => {
    if (src === null) return true;
    if (shown.has(src)) return false;
    shown.add(src);
    return true;
  });
  if (!unique.length) return null;
  return <div className="agents-message-images">
    {unique.map((src, index) => src ? <ImageBlockCard key={index} src={src}
      alt={t("agentsWorkspace.renderer.messageImage")} worktreePath={worktreePath} showCaption={false} /> : <div key={index} className="agent-image-fallback">
      <ActionIcon name="codeDocument" />
      <span>{t("agentsWorkspace.renderer.imageUnavailable")}</span>
    </div>)}
  </div>;
}
