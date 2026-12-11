import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { AgentTurnRenderer, type AgentTurnRendererProps } from "./renderer";

function browserActivityTitle(text: string): string | undefined {
  const match = /^::browser-complete\{title=("(?:[^"\\\r\n]|\\[^\r\n])*")\}$/u.exec(text.trim());
  if (!match) return;
  try {
    const title = JSON.parse(match[1]) as string;
    return title.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function AgentProgressMessages({ messages, ...rendererProps }: Pick<AgentTurnRendererProps,
  "onCopy" | "onOpenFilePath" | "knownTables" | "onLocateTable" | "worktreePath"> & {
  messages: readonly { id: string; text: string }[];
}) {
  const { t } = useI18n();
  return messages.map(({ id, text }) => {
    const title = browserActivityTitle(text);
    return title ? <div key={id} className="agents-browser-activity">
      <ActionIcon name="globe" />
      <span>{t("agentsWorkspace.activity.browserComplete", { title })}</span>
    </div> : <AgentTurnRenderer key={id}
      blocks={[{ type: "markdown", text, streaming: false }]}
      markdownClassName="agents-chat-markdown"
      {...rendererProps}
    />;
  });
}
