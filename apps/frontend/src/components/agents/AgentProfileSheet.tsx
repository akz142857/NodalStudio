import { useId, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { NativeAgentToolStatus } from "../../platform/agent-tools";
import { ActionIcon } from "../ActionIcon";
import {
  LEAD_AGENT_ID,
  type AgentNativeTool,
  type AgentRoleRecord,
} from "../code-view/agents/agent-types";
import { AgentEnginePicker } from "./AgentEnginePicker";
import {
  AgentAvatar,
  randomizeAgentIdentity,
  resolveAgentIdentity,
  type AgentAvatarIdentity,
} from "./avatar";

export interface AgentProfileUpdate {
  label: string;
  mandate: string;
  nativeTool: AgentNativeTool;
  identity: AgentAvatarIdentity;
  pinned: boolean;
}

export interface AgentProfileSheetProps {
  role: AgentRoleRecord;
  defaultTool: AgentNativeTool;
  toolLabels: Record<AgentNativeTool, string>;
  nativeTools: readonly NativeAgentToolStatus[];
  onDismiss: () => void;
  onSave: (update: AgentProfileUpdate) => Promise<void> | void;
  onDelete?: (roleId: string) => Promise<void> | void;
}

export function AgentProfileSheet({
  role,
  defaultTool,
  toolLabels,
  nativeTools,
  onDismiss,
  onSave,
  onDelete,
}: AgentProfileSheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const isLead = role.id === LEAD_AGENT_ID || role.isLead === true;

  const [label, setLabel] = useState(role.label);
  const [mandate, setMandate] = useState(role.mandate ?? "");
  const [nativeTool, setNativeTool] = useState<AgentNativeTool>(role.nativeTool ?? defaultTool);
  const [identity, setIdentity] = useState<AgentAvatarIdentity>(() => resolveAgentIdentity(role));
  const [pinned, setPinned] = useState<boolean>(isLead ? true : Boolean(role.pinned));
  const [busy, setBusy] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await onSave({
        label: label.trim() || role.label,
        mandate: mandate.trim(),
        nativeTool,
        identity,
        pinned: isLead ? true : pinned,
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (isLead || !onDelete || busy) return;
    setBusy(true);
    try {
      await onDelete(role.id);
    } finally {
      setBusy(false);
    }
  }

  function handleRandomizeAvatar() {
    setIdentity((current) => randomizeAgentIdentity(current));
  }

  return (
    <ModalSurface labelledBy={titleId} onDismiss={() => { if (!busy) onDismiss(); }}>
      <form
        className="agent-profile-sheet ds-surface"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <header className="agent-profile-sheet-header">
          <h2 id={titleId}>{t("agentsWorkspace.rosterEditAgent")}</h2>
          <button
            type="button"
            className="agent-profile-sheet-close"
            aria-label={t("agentsWorkspace.rosterClose")}
            disabled={busy}
            onClick={onDismiss}
          >
            <ActionIcon name="close" />
          </button>
        </header>

        <div className="agent-profile-sheet-body">
          {/* 1-click randomize avatar — zero complex pickers */}
          <div className="agent-profile-hero">
            <button
              type="button"
              className="agent-profile-hero-trigger"
              onClick={handleRandomizeAvatar}
            >
              <span className="agent-profile-hero-avatar-ring">
                <AgentAvatar
                  shape={identity.shape}
                  color={identity.color}
                  expression={identity.expression}
                  size="xl"
                  badge={isLead || pinned ? "star" : null}
                />
              </span>
              <span className="agent-profile-hero-link">
                <ActionIcon name="refresh" />
                <span>{t("agentsWorkspace.rosterRandomAvatar")}</span>
              </span>
            </button>
          </div>

          <section className="agent-profile-sheet-group">
            <label className="agent-profile-sheet-row">
              <span className="agent-profile-sheet-row-label">{t("agentsWorkspace.sheetFieldName")}</span>
              <input
                type="text"
                data-modal-focus
                value={label}
                maxLength={60}
                onChange={(event) => setLabel(event.currentTarget.value)}
                placeholder={t("agentsWorkspace.agentNamePlaceholder")}
                aria-label={t("agentsWorkspace.agentNamePlaceholder")}
              />
            </label>

            <label className="agent-profile-sheet-row agent-profile-sheet-row--multiline">
              <span className="agent-profile-sheet-row-label">{t("agentsWorkspace.sheetFieldMandate")}</span>
              <textarea
                rows={2}
                value={mandate}
                maxLength={400}
                onChange={(event) => setMandate(event.currentTarget.value)}
                placeholder={t("agentsWorkspace.sheetMandatePlaceholder")}
                aria-label={t("agentsWorkspace.sheetFieldMandate")}
              />
            </label>

            {!isLead && (
              <label className="agent-profile-sheet-row agent-profile-sheet-row--toggle">
                <span className="agent-profile-sheet-row-label">{t("agentsWorkspace.rosterPinAgent")}</span>
                <input
                  type="checkbox"
                  className="ds-switch"
                  checked={pinned}
                  onChange={(event) => setPinned(event.currentTarget.checked)}
                />
              </label>
            )}
          </section>

          <section className="agent-profile-engine-section">
            <span className="agent-profile-engine-heading">{t("agentsWorkspace.sheetFieldTool")}</span>
            <AgentEnginePicker
              value={nativeTool}
              toolLabels={toolLabels}
              nativeTools={nativeTools}
              onChange={setNativeTool}
            />
          </section>
        </div>

        <footer className="agent-profile-sheet-footer">
          <div className="agent-profile-sheet-footer-left">
            {!isLead && onDelete && (
              <Button
                type="button"
                variant="danger"
                size="small"
                disabled={busy}
                onClick={() => void handleDelete()}
              >
                {t("agentsWorkspace.removeAgent")}
              </Button>
            )}
          </div>
          <div className="agent-profile-sheet-footer-right">
            <Button type="button" disabled={busy} onClick={onDismiss}>
              {t("agentsWorkspace.rosterCancel")}
            </Button>
            <Button type="submit" variant="primary" busy={busy}>
              {t("agentsWorkspace.rosterDone")}
            </Button>
          </div>
        </footer>
      </form>
    </ModalSurface>
  );
}
