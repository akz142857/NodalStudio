import { useI18n } from "../../i18n";
import { isKeyboardComposing } from "../keyboard-composition";

const labels = {
  chat: "agentsWorkspace.viewModeChat",
  terminal: "agentsWorkspace.viewModeTerminal",
  mission: "agentsWorkspace.inspectorTab.mission",
  context: "agentsWorkspace.inspectorTab.context",
} as const;

export type AgentConversationTab = keyof typeof labels;

export function AgentConversationTabs({
  id,
  activeTab,
  sessionPanelId,
  terminal = false,
  terminalStatusId,
  taskAttention = 0,
  onSelect,
}: {
  id: string;
  activeTab: AgentConversationTab;
  sessionPanelId: string;
  terminal?: boolean;
  terminalStatusId?: string;
  taskAttention?: number;
  onSelect: (tab: AgentConversationTab) => void;
}) {
  const { t } = useI18n();
  const tabs: readonly AgentConversationTab[] = terminal
    ? ["chat", "terminal", "mission", "context"]
    : ["chat", "mission", "context"];

  return (
    <div className="agents-workspace-segmented" role="tablist" aria-label={t("agentsWorkspace.conversationTabsLabel")}>
      {tabs.map((tab, index) => (
        <button key={tab} id={`${id}-tab-${tab}`} type="button" role="tab" aria-selected={activeTab === tab}
          aria-controls={tab === "chat" || tab === "terminal" ? sessionPanelId : activeTab === tab ? `${id}-details` : undefined}
          aria-describedby={tab === "terminal" ? terminalStatusId : undefined}
          tabIndex={activeTab === tab ? 0 : -1}
          onClick={() => onSelect(tab)}
          onKeyDown={event => {
            if (isKeyboardComposing(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            let nextIndex: number;
            if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
            else if (event.key === "ArrowLeft") nextIndex = (index + tabs.length - 1) % tabs.length;
            else if (event.key === "Home") nextIndex = 0;
            else if (event.key === "End") nextIndex = tabs.length - 1;
            else return;
            const next = tabs[nextIndex];
            if (!next) return;
            event.preventDefault();
            onSelect(next);
            event.currentTarget.ownerDocument.getElementById(`${id}-tab-${next}`)?.focus();
          }}
        >
          {t(labels[tab])}
          {tab === "mission" && taskAttention > 0 && (
            <span className="agents-conversation-tab-badge" aria-hidden="true">{taskAttention > 99 ? "99+" : taskAttention}</span>
          )}
        </button>
      ))}
    </div>
  );
}
