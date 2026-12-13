import { SaveReply } from "../../docs/SaveReply";
import { useI18n } from "../../../i18n";
import { ActionIcon } from "../../ActionIcon";
import type { CodexNativeMessage } from "../../code-view/agents/agent-types";
import { AgentMessageImages } from "../AgentMessageImages";
import { AgentProgressMessages } from "../AgentProgressMessages";
import { AgentUserPromptContent } from "../AgentUserPromptContent";
import { TurnToolActivityBar } from "../TurnToolActivityBar";
import { codexAnswerItems, splitNodalPrompt, type NativeConversationTurn } from "../conversation-timeline";
import { AgentTurnRenderer, type AgentTurnRendererProps } from "../renderer";

type HistoryMessageProps = Pick<AgentTurnRendererProps, "onCopy" | "onOpenFilePath" | "knownTables" | "onLocateTable" | "worktreePath">;
type MessageImages = { images?: readonly (string | null)[] };
type HistoryGroup = ({ id: string; role: "user"; text: string } & MessageImages)
  | { id: string; role: "assistant"; messages: (CodexNativeMessage & MessageImages)[] };

export function NativeHistoryTurn({ turn, engineLabel, ...messageProps }: HistoryMessageProps & {
  turn: NativeConversationTurn;
  engineLabel: string | null;
}) {
  const { t } = useI18n();
  const activities = turn.codex?.toolActivities ?? [];
  const groups: HistoryGroup[] = [];
  let activityIndex = -1;
  for (const item of turn.items) {
    if (item.role === "user") {
      groups.push({ id: item.id, role: "user", text: item.text, images: item.images });
      continue;
    }
    if (!item.text.trim() && !item.images?.length) continue;
    const message = { id: item.id, phase: turn.codex?.phases[item.id], text: item.text, images: item.images };
    const previous = groups.at(-1);
    if (previous?.role === "assistant") previous.messages.push(message);
    else groups.push({ id: item.id, role: "assistant", messages: [message] });
    activityIndex = groups.length - 1;
  }
  if (activityIndex < 0 && activities.length > 0) {
    activityIndex = groups.length;
    groups.push({ id: `tools:${turn.id}`, role: "assistant", messages: [] });
  }
  if (!groups.length) return null;

  return <div className="agents-chat-turn">
    {groups.map((group, index) => {
      if (group.role === "user") {
        const { prompt, context } = splitNodalPrompt(group.text);
        const visiblePrompt = turn.codex && group.images?.length
          ? prompt.replace(/^# Files mentioned by the user:\s*\n[\s\S]*?\n## My request:\s*/u, "") : prompt;
        return <article key={group.id} className="agents-chat-bubble-user" data-role="user" aria-label={t("agentsWorkspace.sessions.user")}>
          {visiblePrompt && <AgentUserPromptContent prompt={visiblePrompt} {...messageProps} />}
          <AgentMessageImages images={group.images} worktreePath={messageProps.worktreePath} text={visiblePrompt} />
          {context && <details className="agents-turn-context">
            <summary>{t("agentsWorkspace.evidence.runtimeContext")}</summary>
            <pre>{context}</pre>
          </details>}
        </article>;
      }
      const answers = turn.codex ? codexAnswerItems(group.messages) : group.messages.filter(({ text }) => text.trim());
      const progress = group.messages.filter((message) => message.text.trim() && !answers.includes(message));
      const replyText = answers.map(({ text }) => text).join("\n\n");
      return <article key={group.id} className="agents-chat-bubble-assistant" data-role="assistant"
        aria-label={engineLabel || t("agentsWorkspace.sessions.assistant")}>
        <TurnToolActivityBar toolsUsed={[]} activities={index === activityIndex ? activities : undefined} running={false}
          progress={progress.length > 0 ? <AgentProgressMessages messages={progress} {...messageProps} /> : null} />
        {answers.length > 0 && <AgentTurnRenderer
          blocks={answers.map(({ id, text }) => ({ id, text, type: "markdown", streaming: false }))}
          markdownClassName="agents-chat-markdown"
          {...messageProps}
        />}
        <AgentMessageImages images={group.messages.flatMap(({ images }) => images ?? [])}
          worktreePath={messageProps.worktreePath} text={replyText} />
        {replyText && <div className="agents-chat-reply-actions">
          <button type="button" className="agents-chat-reply-action" onClick={() => messageProps.onCopy(replyText)}>
            <ActionIcon name="copy" />
            <span>{t("agentsWorkspace.sessions.copyReply")}</span>
          </button>
          <SaveReply text={replyText} />
        </div>}
      </article>;
    })}
  </div>;
}
