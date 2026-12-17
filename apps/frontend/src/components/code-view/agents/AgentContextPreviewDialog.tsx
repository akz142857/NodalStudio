import { DialogGrip } from "../../../design-system/DialogGrip";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import type { AgentProviderKind } from "../../../platform/agent-models";
import type { AgentContextItemSummary } from "./agent-types";

export interface PreparedAgentSend {
  connectionId: string;
  connectionName: string;
  provider: AgentProviderKind;
  endpoint: string;
  endpointHost: string;
  model: string;
  isOverride: boolean;
  prompt: string;
  contextText: string;
  contextSummary: AgentContextItemSummary[];
  baseCommit: string | null;
  targetCommit: string | null;
}

export function AgentContextPreviewDialog({
  prepared,
  sending,
  onConfirm,
  onCancel,
}: {
  prepared: PreparedAgentSend;
  sending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const totalChars = prepared.prompt.length + prepared.contextText.length;

  return (
    <ModalSurface
      label={t("codeReview.agents.previewTitle")}
      onDismiss={sending ? () => undefined : onCancel}
    >
      <div className="agent-preview-dialog">
        <h3>{t("codeReview.agents.previewTitle")}</h3>
        <dl className="agent-preview-meta">
          <div>
            <dt>{t("codeReview.agents.previewDestination")}</dt>
            <dd>{`${prepared.connectionName} (${prepared.provider} · ${prepared.endpointHost})`}</dd>
          </div>
          <div>
            <dt>{t("codeReview.agents.model")}</dt>
            <dd>{prepared.model}</dd>
          </div>
          {prepared.targetCommit && (
            <div>
              <dt>{t("codeReview.agents.versionAnchor")}</dt>
              <dd>{prepared.targetCommit.slice(0, 10)}</dd>
            </div>
          )}
          <div>
            <dt>{t("codeReview.agents.previewSize")}</dt>
            <dd>{t("codeReview.agents.charCount", { count: totalChars })}</dd>
          </div>
        </dl>

        <div className="agent-preview-section">
          <h4>{t("codeReview.agents.previewContext")}</h4>
          {prepared.contextSummary.length === 0 ? (
            <p className="agent-preview-empty">{t("codeReview.agents.previewNoFiles")}</p>
          ) : (
            <ul className="agent-preview-files">
              {prepared.contextSummary.map((item, idx) => (
                <li key={`${item.kind}-${item.path ?? idx}`}>
                  <span>{item.path ?? item.kind}</span>
                  <span className="agent-preview-badge">
                    {t("codeReview.agents.charCount", { count: item.charCount })}
                    {item.truncated ? ` · ${t("codeReview.agents.truncated")}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="agent-preview-section">
          <h4>{t("codeReview.agents.promptLabel")}</h4>
          <pre className="agent-preview-prompt">{prepared.prompt}</pre>
        </div>

        <div className="agent-preview-actions">
          <Button type="button" disabled={sending} onClick={onCancel}>
            {t("codeReview.cancel")}
          </Button>
          <Button type="button" variant="primary" disabled={sending} onClick={onConfirm}>
            {sending ? t("codeReview.agents.sending") : t("codeReview.agents.confirmSend")}
          </Button>
        </div>
        <DialogGrip windowKey="agent-context" />
      </div>
    </ModalSurface>
  );
}
