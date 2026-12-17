import "./sync-review.css";
import { useId, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { idForGlobalNoteEntity, isGlobalNoteAliasEntity } from "../../platform/global-note";
import type {
  ConnectionSyncConflictStrategy,
  PendingSyncReviewItem,
  SyncEntityKind,
  SyncReviewDecision,
  SyncReviewResolution,
  SyncSecurityWarning,
} from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import { SyncReviewDiff } from "./SyncReviewDiff";
import { SettingsGroup } from "./SettingsControls";

const entityKindLabels = {
  connection: "connectionFolder.scopeConnections",
  sshTag: "connectionSync.extraSshTag",
  sshHost: "connectionSync.extraSshHost",
  modelView: "connectionSync.extraModelView",
  modelRelationship: "connectionSync.extraModelRelationship",
  workspaceRecord: "connectionSync.extraWorkspaceRecord",
} as const satisfies Record<SyncEntityKind, string>;

const warningLabels = {
  connectionEndpointChanged: "connectionFolder.warnConnectionEndpoint",
  connectionTlsDowngraded: "connectionFolder.warnConnectionTls",
  connectionSshChanged: "connectionFolder.warnConnectionSsh",
  sshHostEndpointChanged: "connectionFolder.warnSshEndpoint",
  sshProxyOrTunnelsChanged: "connectionFolder.warnSshTunnels",
  sshAutoConnectRequested: "connectionFolder.warnSshAutoConnect",
  agentEndpointHostChanged: "connectionFolder.warnAgentHost",
  agentProviderChanged: "connectionFolder.warnAgentProvider",
} as const satisfies Record<SyncSecurityWarning, string>;

function canKeepBoth(item: PendingSyncReviewItem): boolean {
  return (
    item.reason !== "securityBoundary"
    && !item.localDeleted
    && !item.remoteDeleted
    && item.entityKind !== "modelRelationship"
    && !(item.entityKind === "workspaceRecord" && isGlobalNoteAliasEntity(item.entityId))
  );
}

export function SyncPendingReviewsPanel({
  items,
  defaultStrategy,
  busy,
  blockedReason,
  onBack,
  onConfirm,
}: {
  items: PendingSyncReviewItem[];
  defaultStrategy: ConnectionSyncConflictStrategy;
  busy: boolean;
  blockedReason?: string;
  onBack: () => void;
  onConfirm: (resolutions: SyncReviewResolution[]) => void;
}) {
  const { t, formatDate } = useI18n();
  const id = useId();
  const locked = busy || Boolean(blockedReason);
  // Explicit deferrals are not eligible for bulk selection.
  const [choices, setChoices] = useState<Partial<Record<string, SyncReviewDecision | "later">>>({});
  const resolutions = items.flatMap(({ reviewId }) => {
    const decision = choices[reviewId];
    return decision && decision !== "later" ? [{ reviewId, decision }] : [];
  });
  const bulk = items.filter((item) => item.reason === "conflict" && !item.warnings.length
    && !item.localDeleted && !item.remoteDeleted && !choices[item.reviewId]
    && (defaultStrategy !== "keepBoth" || canKeepBoth(item)));
  function fillDefaults() {
    const next = { ...choices };
    for (const item of bulk) next[item.reviewId] = defaultStrategy;
    setChoices(next);
  }

  return (
    <SettingsGroup title={t("connectionFolder.reviewTitle")}>
      {items.length > 1 && <div className="sync-review-summary">
        <span>{t("connectionFolder.reviewDescription")}</span>
        {bulk.length > 1 && <Button size="small" disabled={locked} onClick={fillDefaults}>
          {t("connectionFolder.applyDefaultAll", {
            count: bulk.length,
            strategy: t(defaultStrategy === "keepBoth" ? "connectionSync.keepBoth" :
              defaultStrategy === "keepLocal" ? "connectionFolder.decisionKeepLocal" : "connectionFolder.decisionKeepRemote"),
          })}
        </Button>}
      </div>}
      <ul className="sync-review-list">
        {items.map((item) => {
          const { reviewId, warnings } = item;
          const decision = choices[reviewId];
          const isNote = item.entityKind === "workspaceRecord" && idForGlobalNoteEntity(item.entityId) !== undefined;
          const isAlias = item.entityKind === "workspaceRecord" && isGlobalNoteAliasEntity(item.entityId);
          const title = isAlias ? t("globalNote.name") : isNote ? t("globalNote.editor") : item.title;
          const security = item.reason === "securityBoundary" || warnings.length > 0;
          const remoteLabel = item.remoteDeleted ? t("connectionFolder.decisionDeleteLocally")
            : item.localDeleted ? t("connectionFolder.decisionRestoreRemote")
              : t("connectionFolder.useDevice", { device: item.remoteDeviceName });
          const localLabel = t(item.localDeleted ? "connectionFolder.decisionKeepDeleted" : "connectionFolder.decisionKeepLocal");
          const effects = new Set(warnings.map((warning) => warningLabels[warning]));
          if (item.assessment?.clearSshCredentials) effects.add("connectionFolder.warnSshEndpoint");
          if (item.assessment?.disableSshAutoConnect || warnings.includes("sshHostEndpointChanged")) {
            effects.add("connectionFolder.warnSshTunnels");
          }
          if (warnings.includes("sshAutoConnectRequested")) effects.delete("connectionFolder.warnSshTunnels");

          function option(value: SyncReviewDecision | "later", label: string) {
            return <label>
              <input type="radio" name={id + reviewId} checked={decision === value}
                onChange={() => setChoices((prev) => ({ ...prev, [reviewId]: value }))} />
              {label}
            </label>;
          }
          return <li key={reviewId}>
            <header>
              <h3>{title}</h3>
              <span className="sync-review-badge" data-security={security}>
                {security && <ActionIcon name="warning" />}
                {t(security ? "connectionFolder.reasonSecurity" : "connectionFolder.reasonConflict")}
              </span>
            </header>
            <div className="sync-review-meta">
              {t(isNote ? "globalNote.editor" : entityKindLabels[item.entityKind])}
              {item.detail && " · " + item.detail}
              {" · "}{t("connectionFolder.fromDevice", { device: item.remoteDeviceName })}
              {item.remoteHlc?.wallMs ? " · " + formatDate(new Date(item.remoteHlc.wallMs), "local", { dateStyle: "medium", timeStyle: "short" }) : ""}
            </div>
            {item.localDeleted && <strong>{t("connectionFolder.localDeleted")}</strong>}
            {item.remoteDeleted && <strong>{t("connectionFolder.remoteDeleted", { device: item.remoteDeviceName })}</strong>}
            <SyncReviewDiff item={item} />
            {effects.size > 0 && <div className="sync-review-effects">
              <strong>{t("connectionFolder.remoteEffects", { device: item.remoteDeviceName })}</strong>
              {Array.from(effects, (effect) => <span key={effect}>{t(effect)}</span>)}
            </div>}
            <fieldset className="sync-review-options" aria-label={title} disabled={locked}>
              {option("keepLocal", localLabel)}
              {option("keepRemote", remoteLabel)}
              {canKeepBoth(item) && option("keepBoth", t(isNote ? "globalNote.keepBoth" : "connectionFolder.decisionKeepBoth"))}
              {items.length > 1 && option("later", t("connectionFolder.later"))}
            </fieldset>
            {decision === "keepLocal" && <p className="setting-inline-note">{t("connectionFolder.localEffect")}</p>}
          </li>;
        })}
      </ul>
      <div className="setting-action-row connection-folder-actions sync-review-footer">
        <span role="status">{blockedReason ?? (resolutions.length
          ? t("connectionFolder.selected", { count: resolutions.length, total: items.length })
          : t("connectionFolder.selectHint"))}</span>
        <Button disabled={busy} onClick={onBack}>{t("connectionSync.back")}</Button>
        <Button variant="primary" disabled={locked || !resolutions.length} onClick={() => onConfirm(resolutions)}>
          {t("connectionFolder.confirmDecisions")}
        </Button>
      </div>
    </SettingsGroup>
  );
}
