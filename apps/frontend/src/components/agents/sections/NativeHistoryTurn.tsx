import { Fragment } from "react";
import type { AgentTurnRendererProps } from "@nodalstudio/agent-renderer";
import { useI18n } from "../../../i18n";
import { AgentUserPromptContent } from "../AgentUserPromptContent";
import { splitNodalPrompt, type NativeConversationTurn } from "../conversation-timeline";
import { AgentTurnRenderer, buildTurnMessageBlocks } from "../renderer";

type HistoryMessageProps = Pick<AgentTurnRendererProps, "onCopy" | "onOpenFilePath" | "knownTables" | "onLocateTable" | "worktreePath">;

export function NativeHistoryTurn({ turn, engineLabel, ...messageProps }: HistoryMessageProps & {
  turn: NativeConversationTurn;
  engineLabel: string | null;
}) {
  const { t } = useI18n();
  const activities = turn.codex?.toolActivities ?? [];
  const firstAnswer = turn.items.findIndex((item) => {
    const phase = turn.codex?.phases[item.id];
    return item.role === "assistant" && (phase === "partial_answer" || phase === "final_answer");
  });
  const lastReply = turn.items.reduce((last, item, index) => item.role === "assistant" ? index : last, -1);
  const tracePosition = firstAnswer >= 0 ? firstAnswer : lastReply >= 0 ? lastReply : turn.items.length;
  const trace = activities.length > 0 && <AgentTurnRenderer
    blocks={buildTurnMessageBlocks({ toolActivities: activities }, null)}
    {...messageProps}
  />;
  if (!turn.items.length && !trace) return null;
  return <div className="agents-native-turn">
    {turn.items.map((item, index) => {
      const user = item.role === "user";
      const { prompt, context } = user ? splitNodalPrompt(item.text) : { prompt: item.text, context: undefined };
      return <Fragment key={item.id}>
        {index === tracePosition && trace}
        <article className="agents-native-message" data-role={item.role}>
          <strong>{user ? t("agentsWorkspace.sessions.user") : engineLabel}</strong>
          {user ? <AgentUserPromptContent prompt={prompt} {...messageProps} /> : <AgentTurnRenderer
            blocks={buildTurnMessageBlocks({ responseText: item.text }, null)}
            markdownClassName="agents-chat-markdown"
            {...messageProps}
          />}
          {context && <details className="agents-turn-context">
            <summary>{t("agentsWorkspace.evidence.runtimeContext")}</summary>
            <pre>{context}</pre>
          </details>}
        </article>
      </Fragment>;
    })}
    {tracePosition === turn.items.length && trace}
    {!trace && <small className="agents-native-evidence-note">{t("agentsWorkspace.evidence.unavailable")}</small>}
  </div>;
}
