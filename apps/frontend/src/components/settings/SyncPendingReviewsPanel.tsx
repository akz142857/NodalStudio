import { useMemo, useState } from "react";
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

function formatDiffValue(value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "string") return value === "" ? "—" : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    const raw = JSON.stringify(value);
    return raw.length > 96 ? `${raw.slice(0, 93)}…` : raw;
  } catch {
    return "…";
  }
}

function canKeepBoth(item: PendingSyncReviewItem): boolean {
  return (
    item.reason !== "securityBoundary"
    && !item.localDeleted
    && !item.remoteDeleted
    && item.entityKind !== "modelRelationship"
    && !(item.entityKind === "workspaceRecord" && isGlobalNoteAliasEntity(item.entityId))
  );
}

function defaultDecisionForItem(
  item: PendingSyncReviewItem,
  defaultStrategy: ConnectionSyncConflictStrategy,
): SyncReviewDecision {
  // Security-boundary items are ALWAYS fail-closed (`keepLocal`) until explicitly approved per item.
  if (item.reason === "securityBoundary") return "keepLocal";
  if (defaultStrategy === "keepBoth" && !canKeepBoth(item)) return "keepLocal";
  return defaultStrategy;
}

export function SyncPendingReviewsPanel({
  items,
  defaultStrategy,
  busy,
  onBack,
  onConfirm,
}: {
  items: PendingSyncReviewItem[];
  defaultStrategy: ConnectionSyncConflictStrategy;
  busy: boolean;
  onBack: () => void;
  onConfirm: (resolutions: SyncReviewResolution[]) => void;
}) {
  const { t, formatDate } = useI18n();
  const itemsSignature = useMemo(() => items.map((item) => item.reviewId).join("|"), [items]);
  const [panelState, setPanelState] = useState<{
    sig: string;
    overrides: Record<string, SyncReviewDecision>;
    expandedDiffs: Record<string, boolean>;
  }>({ sig: itemsSignature, overrides: {}, expandedDiffs: {} });
  const overrides = useMemo(
    () => (panelState.sig === itemsSignature ? panelState.overrides : {}),
    [itemsSignature, panelState.overrides, panelState.sig],
  );
  const expandedDiffs = panelState.sig === itemsSignature ? panelState.expandedDiffs : {};

  function setItemDecision(reviewId: string, decision: SyncReviewDecision) {
    setPanelState((prev) => ({
      sig: itemsSignature,
      overrides: { ...(prev.sig === itemsSignature ? prev.overrides : {}), [reviewId]: decision },
      expandedDiffs: prev.sig === itemsSignature ? prev.expandedDiffs : {},
    }));
  }

  function expandItemDiffs(reviewId: string) {
    setPanelState((prev) => ({
      sig: itemsSignature,
      overrides: prev.sig === itemsSignature ? prev.overrides : {},
      expandedDiffs: { ...(prev.sig === itemsSignature ? prev.expandedDiffs : {}), [reviewId]: true },
    }));
  }

  const resolvedMap = useMemo(() => {
    const map: Record<string, SyncReviewDecision> = {};
    for (const item of items) {
      const candidate = overrides[item.reviewId] ?? defaultDecisionForItem(item, defaultStrategy);
      map[item.reviewId] = candidate === "keepBoth" && !canKeepBoth(item) ? "keepLocal" : candidate;
    }
    return map;
  }, [defaultStrategy, items, overrides]);

  function applyDefaultToAll() {
    const next: Record<string, SyncReviewDecision> = {};
    for (const item of items) {
      // Never auto-trust security-boundary items; keep them fail-closed at `keepLocal`.
      next[item.reviewId] = defaultDecisionForItem(item, defaultStrategy);
    }
    setPanelState((prev) => ({
      sig: itemsSignature,
      overrides: next,
      expandedDiffs: prev.sig === itemsSignature ? prev.expandedDiffs : {},
    }));
  }

  function submit() {
    onConfirm(
      items.map((item) => ({
        reviewId: item.reviewId,
        decision: resolvedMap[item.reviewId],
      })),
    );
  }

  return (
    <SettingsGroup title={t("connectionFolder.reviewTitle")}>
      <p className="setting-inline-note">{t("connectionFolder.reviewDescription")}</p>
      <div className="setting-action-row connection-folder-actions">
        <Button disabled={busy} onClick={applyDefaultToAll}>
          {t("connectionFolder.applyDefaultAll")}
        </Button>
      </div>
      <ul className="connection-sync-preview">
        {items.map((item) => {
          const decision = resolvedMap[item.reviewId];
          const noteId = item.entityKind === "workspaceRecord" ? idForGlobalNoteEntity(item.entityId) : undefined;
          const isNote = noteId !== undefined;
          const isNoteAlias = item.entityKind === "workspaceRecord" && isGlobalNoteAliasEntity(item.entityId);
          const title = isNoteAlias ? t("globalNote.name") : isNote ? t("globalNote.editor") : item.title;
          const isSecurity = item.reason === "securityBoundary";
          const allowKeepBoth = canKeepBoth(item);
          const showAllDiffs = Boolean(expandedDiffs[item.reviewId]);
          const visibleDiffs = showAllDiffs ? item.diffs : item.diffs.slice(0, 6);
          const remainingDiffs = item.diffs.length - visibleDiffs.length;
          const remoteTime = item.remoteHlc?.wallMs
            ? formatDate(new Date(item.remoteHlc.wallMs).toISOString(), "local")
            : null;
          const keepLocalLabel = item.localDeleted
            ? "connectionFolder.decisionKeepDeleted"
            : "connectionFolder.decisionKeepLocal";
          const keepRemoteLabel = isSecurity
            ? "connectionFolder.decisionTrustRemote"
            : item.remoteDeleted
              ? "connectionFolder.decisionDeleteLocally"
              : item.localDeleted
                ? "connectionFolder.decisionRestoreRemote"
                : "connectionFolder.decisionKeepRemote";
          return (
            <li key={item.reviewId}>
              <div className="connection-sync-preview-heading">
                {isSecurity ? <ActionIcon name="warning" /> : null}
                <span>
                  {t(isSecurity ? "connectionFolder.reasonSecurity" : "connectionFolder.reasonConflict")}
                  {" · "}
                  {t(isNote ? "globalNote.editor" : entityKindLabels[item.entityKind])}
                  {" · "}
                  {t("connectionFolder.fromDevice", { device: item.remoteDeviceName })}
                  {remoteTime ? ` · ${remoteTime}` : ""}
                </span>
              </div>
              <div className="connection-sync-details">
                <strong>{title}</strong>
                {item.detail ? <span>{item.detail}</span> : null}
                {item.localDeleted ? <span>{t("connectionFolder.localDeleted")}</span> : null}
                {item.remoteDeleted ? (
                  <span>{t("connectionFolder.remoteDeleted", { device: item.remoteDeviceName })}</span>
                ) : null}
                {item.warnings.map((warning) => (
                  <span key={warning} className="setting-inline-note">
                    {t(warningLabels[warning])}
                  </span>
                ))}
                {visibleDiffs.map((diff) => (
                  <span key={diff.field}>
                    {t("connectionFolder.fieldDiff", {
                      field: diff.field,
                      local: formatDiffValue(diff.local),
                      remote: formatDiffValue(diff.remote),
                    })}
                  </span>
                ))}
                {remainingDiffs > 0 ? (
                  <Button
                    size="small"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => expandItemDiffs(item.reviewId)}
                  >
                    {t("connectionFolder.showMoreDiffs", { count: remainingDiffs })}
                  </Button>
                ) : null}
              </div>
              <div className="setting-action-row connection-folder-actions" role="group" aria-label={title}>
                <Button
                  variant={decision === "keepLocal" ? "primary" : "secondary"}
                  aria-pressed={decision === "keepLocal"}
                  disabled={busy}
                  onClick={() => setItemDecision(item.reviewId, "keepLocal")}
                >
                  {t(keepLocalLabel)}
                </Button>
                <Button
                  variant={decision === "keepRemote" ? "primary" : "secondary"}
                  aria-pressed={decision === "keepRemote"}
                  disabled={busy}
                  onClick={() => setItemDecision(item.reviewId, "keepRemote")}
                >
                  {t(keepRemoteLabel)}
                </Button>
                {allowKeepBoth ? (
                  <Button
                    variant={decision === "keepBoth" ? "primary" : "secondary"}
                    aria-pressed={decision === "keepBoth"}
                    disabled={busy}
                    onClick={() => setItemDecision(item.reviewId, "keepBoth")}
                  >
                    {t(isNote ? "globalNote.keepBoth" : "connectionFolder.decisionKeepBoth")}
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="setting-action-row connection-folder-actions">
        <Button disabled={busy} onClick={onBack}>
          {t("connectionSync.back")}
        </Button>
        <Button variant="primary" disabled={busy || items.length === 0} onClick={submit}>
          {t("connectionFolder.confirmDecisions")}
        </Button>
      </div>
    </SettingsGroup>
  );
}
