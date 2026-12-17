import { useId, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { NodalStudioPlatform } from "../../platform";
import type {
  ConnectionFolderPreview,
  ConnectionFolderProvider,
  ConnectionFolderSetup,
  ConnectionFolderStatus,
  ConnectionSyncConflictStrategy,
  ConnectionSyncScope,
  PendingSyncReviewItem,
  SyncReviewResolution,
} from "../../platform/types";
import { useUpdateBlocker } from "../../platform/update-guard";
import { rehydrateWorkspaceRecordsFromSqlite } from "../../platform/workspace-records";
import { ActionIcon } from "../ActionIcon";
import { ConnectionMergeRows, ExtraMergeRows } from "../ConnectionSync";
import { connectionSyncError, isValidSyncPassphrase, type ConnectionSyncErrorMessage } from "../connection-sync-messages";
import { SelectRow, SettingsGroup, SettingsSection, ToggleRow } from "./SettingsControls";
import { SyncPendingReviewsPanel } from "./SyncPendingReviewsPanel";

const providers = { iCloud: "iCloud Drive", googleDrive: "Google Drive" } as const;
const providerOptions = Object.entries(providers);
const defaultScope: ConnectionSyncScope = {
  connections: true,
  sshHosts: true,
  modelViews: true,
  modelRelationships: true,
  workspaceRecords: true,
  globalNote: true,
};

export function ConnectionFolderSettings({
  platform,
  status,
  offline,
  showSshSync = true,
  onStatus,
  mergeError,
  onMergeError,
  onDataSourcesChanged,
  onReload,
}: {
  platform: NodalStudioPlatform;
  status?: ConnectionFolderStatus;
  offline: boolean;
  showSshSync?: boolean;
  onStatus: (status: ConnectionFolderStatus) => void;
  mergeError?: ConnectionSyncErrorMessage;
  onMergeError?: (error: ConnectionSyncErrorMessage | undefined) => void;
  onDataSourcesChanged: () => Promise<void>;
  onReload?: () => Promise<void>;
}) {
  const { t, formatDate } = useI18n();
  const passphraseHintId = useId();
  const [providerChoice, setProvider] = useState<ConnectionFolderProvider>();
  const provider = providerChoice ?? status?.provider ?? "iCloud";
  const [scopeChoice, setScopeChoice] = useState<ConnectionSyncScope>();
  const scope = scopeChoice ?? status?.scope ?? defaultScope;
  const [conflictChoice, setConflictChoice] = useState<ConnectionSyncConflictStrategy>();
  const conflictStrategy = conflictChoice ?? status?.conflictStrategy ?? "keepBoth";
  const [folder, setFolder] = useState<string>();
  const [libraries, setLibraries] = useState<string[]>();
  const [legacyLibraries, setLegacyLibraries] = useState<string[]>([]);
  const [library, setLibrary] = useState<string | null>(null);
  const [legacyPassphrase, setLegacyPassphrase] = useState("");
  const [legacyNewPassphrase, setLegacyNewPassphrase] = useState("");
  const [legacyConfirmNewPassphrase, setLegacyConfirmNewPassphrase] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [preview, setPreview] = useState<ConnectionFolderPreview>();
  const [pendingReviews, setPendingReviews] = useState<{
    items: PendingSyncReviewItem[];
    pendingId: ConnectionFolderStatus["pendingId"] | undefined;
    library: ConnectionFolderStatus["library"] | undefined;
  }>();
  const [securityPanel, setSecurityPanel] = useState<"none" | "changePassphrase" | "rotateKey" | "disconnect">("none");
  const [currentPassphrase, setCurrentPassphrase] = useState("");
  const [newPassphrase, setNewPassphrase] = useState("");
  const [confirmNewPassphrase, setConfirmNewPassphrase] = useState("");
  const [unlockInput, setUnlockInput] = useState<{ epoch?: number | null; value: string }>({ value: "" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const createsLibrary = libraries?.length === 0;
  const canPreview = libraries !== undefined && (createsLibrary || library !== null)
    && isValidSyncPassphrase(passphrase) && (!createsLibrary || passphrase === confirmation);
  const uiLocked = busy || offline;
  useUpdateBlocker(t("connectionFolder.busy"), busy);

  async function refreshAppData() {
    await onDataSourcesChanged();
    await onReload?.();
    await rehydrateWorkspaceRecordsFromSqlite();
    window.dispatchEvent(new CustomEvent("nodalstudio:ops-sync-updated"));
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
    } catch (reason) {
      if (reason === "stalePreview") setPreview(undefined);
      if (folder && (reason === "chooseLibrary" || reason === "folderChanged")) {
        setPreview(undefined);
        setLibraries(undefined);
        setLibrary(null);
        setPassphrase("");
        setConfirmation("");
      }
      setError(t(connectionSyncError(reason)));
    } finally {
      setBusy(false);
    }
  }

  function resetSetup() {
    setFolder(undefined);
    setLibraries(undefined);
    setLegacyLibraries([]);
    setLibrary(null);
    setPassphrase("");
    setConfirmation("");
    setLegacyPassphrase("");
    setLegacyNewPassphrase("");
    setLegacyConfirmNewPassphrase("");
    setPreview(undefined);
    setError("");
  }

  function resetSecurityForms() {
    setSecurityPanel("none");
    setCurrentPassphrase("");
    setNewPassphrase("");
    setConfirmNewPassphrase("");
    setUnlockInput({ value: "" });
  }

  async function inspect(path: string) {
    setLibraries(undefined);
    setLegacyLibraries([]);
    setLibrary(null);
    const result = await platform.inspectConnectionFolder(path);
    setLibraries(result.libraries);
    setLegacyLibraries(result.legacyLibraries ?? []);
    if (result.libraries.length === 1) setLibrary(result.libraries[0]);
    else if (result.libraries.length === 0 && (result.legacyLibraries?.length ?? 0) === 1) {
      setLibrary(result.legacyLibraries![0]);
    }
  }

  function chooseFolder() {
    void run(async () => {
      const path = await platform.pickWorkspacePath("connectionSyncFolder");
      if (!path) return;
      resetSetup();
      setFolder(path);
      await inspect(path);
    });
  }

  function setupInput(): ConnectionFolderSetup | undefined {
    if (!folder) return undefined;
    const base: ConnectionFolderSetup = { folder, provider, library, passphrase };
    if (scopeChoice) base.scope = scopeChoice;
    if (conflictChoice) base.conflictStrategy = conflictChoice;
    return base;
  }

  function updateScope(key: keyof ConnectionSyncScope, checked: boolean) {
    const next: ConnectionSyncScope = { ...scope, [key]: checked };
    setScopeChoice(next);
    if (typeof platform.setConnectionFolderScope !== "function") return;
    void run(async () => {
      try {
        const updated = await platform.setConnectionFolderScope(next);
        onStatus(updated);
      } finally {
        if (status?.folder) setScopeChoice(undefined);
      }
    });
  }

  function updateConflictStrategy(next: ConnectionSyncConflictStrategy) {
    setConflictChoice(next);
    if (typeof platform.setConnectionFolderConflictStrategy !== "function") return;
    void run(async () => {
      try {
        const updated = await platform.setConnectionFolderConflictStrategy(next);
        onStatus(updated);
      } finally {
        if (status?.folder) setConflictChoice(undefined);
      }
    });
  }

  function scopeDescription(description: string, count?: number): string {
    return count === undefined ? description : `${description} · ${t("connectionFolder.localCount", { count })}`;
  }

  function openPendingReview() {
    void run(async () => {
      if (typeof platform.listSyncPendingReviews === "function") {
        try {
          const items = await platform.listSyncPendingReviews();
          if (items.length > 0) {
            setPendingReviews({ items, pendingId: status?.pendingId, library: status?.library });
            return;
          }
        } catch {
          // Fall back to summary preview when per-item review API is unavailable.
        }
      }
      const nextPreview = await platform.previewConnectionFolderUpdates();
      if (nextPreview.rows.length > 0 || (nextPreview.extraRows?.length ?? 0) > 0) {
        setPreview(nextPreview);
      } else {
        onStatus(await platform.checkConnectionFolder());
      }
    });
  }

  function confirmPerItemResolutions(resolutions: SyncReviewResolution[]) {
    void run(async () => {
      const result = await platform.resolveSyncPendingReviews(resolutions).catch((reason: unknown) => {
        onMergeError?.(connectionSyncError(reason));
        throw reason;
      });
      onMergeError?.(undefined);
      onStatus(result);
      setPendingReviews(undefined);
      setMessage(t("connectionFolder.decisionsApplied"));
      await refreshAppData();
    });
  }

  function confirm() {
    if (!preview) return;
    const input = setupInput();
    const extraCount = preview.extraRows?.length ?? 0;
    void run(async () => {
      const operation = input
        ? platform.enableConnectionFolder(input, preview.token)
        : platform.applyConnectionFolderUpdates(preview.token);
      const result = await operation.catch((reason: unknown) => {
        if (!input || preview.rows.length > 0 || extraCount > 0) onMergeError?.(connectionSyncError(reason));
        throw reason;
      });
      onMergeError?.(undefined);
      onStatus(result);
      resetSetup();
      setMessage(t(input ? "connectionFolder.enabled" : "connectionFolder.merged"));
      await refreshAppData();
    });
  }

  function handleDisconnect() {
    if (typeof platform.disconnectConnectionFolder !== "function") return;
    void run(async () => {
      const result = await platform.disconnectConnectionFolder();
      onMergeError?.(undefined);
      onStatus(result);
      resetSecurityForms();
      setPendingReviews(undefined);
      setPreview(undefined);
      setMessage(t("connectionFolder.disconnected"));
    });
  }

  function handleChangePassphrase() {
    if (typeof platform.changeSyncPassphrase !== "function") return;
    void run(async () => {
      const result = await platform.changeSyncPassphrase(currentPassphrase, newPassphrase);
      onStatus(result);
      resetSecurityForms();
      setMessage(t("connectionFolder.passphraseChanged"));
    });
  }

  function handleRotateKey() {
    if (typeof platform.rotateSyncLibraryKey !== "function") return;
    void run(async () => {
      const result = await platform.rotateSyncLibraryKey(currentPassphrase);
      onStatus(result);
      resetSecurityForms();
      setMessage(t("connectionFolder.keyRotated"));
    });
  }

  function handleUnlockRotated() {
    if (typeof platform.unlockRotatedSyncLibrary !== "function") return;
    void run(async () => {
      const result = await platform.unlockRotatedSyncLibrary(unlockPassphrase);
      onStatus(result);
      resetSecurityForms();
      setMessage(t("connectionFolder.unlockedRotated"));
      await refreshAppData();
    });
  }

  function handleMigrateLegacy(targetFolder?: string | null, targetLibrary?: string | null) {
    if (typeof platform.migrateLegacyConnectionFolder !== "function") return;
    void run(async () => {
      const result = await platform.migrateLegacyConnectionFolder?.({
        passphrase: legacyPassphrase,
        folder: targetFolder ?? status?.legacyFolder ?? null,
        provider: targetFolder ? provider : (status?.legacyProvider ?? provider),
        library: targetLibrary ?? status?.legacyLibrary ?? null,
        newPassphrase: legacyNewPassphrase.trim() ? legacyNewPassphrase : null,
      });
      if (!result) return;
      onMergeError?.(undefined);
      onStatus(result);
      resetSetup();
      setMessage(t("connectionFolder.legacyUpgraded"));
      await refreshAppData();
    });
  }

  const hasConflicts = preview?.rows.some(({ action }) => action === "conflict");
  const syncProblem = !status?.paused && !offline ? status?.problem : null;
  const keyRotationRequired = syncProblem === "keyRotationRequired";
  const unlockPassphrase = keyRotationRequired && unlockInput.epoch === status?.keyEpoch ? unlockInput.value : "";
  const mergeProblem = !status?.paused && !offline ? mergeError : undefined;
  const needsAttention = Boolean(syncProblem || mergeProblem);
  const syncActive = !status?.paused && !offline && !needsAttention;
  const errorMessage = error || (mergeError && !busy ? t(mergeError) : "");
  const reviewsChanged = pendingReviews && (pendingReviews.pendingId !== status?.pendingId || pendingReviews.library !== status?.library);
  const reviewBlockedReason = reviewsChanged ? t("connectionSync.stalePreview")
    : offline ? t("connectionFolder.offline")
      : status?.paused ? t("connectionFolder.paused")
        : keyRotationRequired ? t("connectionFolder.keyRotationBadge") : undefined;
  const inReviewView = Boolean(folder || preview || pendingReviews);
  const conflictCount = status?.conflictCount ?? 0;
  const securityCount = status?.securityCount ?? 0;
  const canSubmitLegacyUpgrade =
    Boolean(legacyPassphrase.trim())
    && (!legacyNewPassphrase || (isValidSyncPassphrase(legacyNewPassphrase) && legacyNewPassphrase === legacyConfirmNewPassphrase));
  const showLegacySetupUpgrade = Boolean(folder && libraries?.length === 0 && legacyLibraries.length > 0);
  const canSubmitNewPassphrase =
    Boolean(currentPassphrase.trim())
    && isValidSyncPassphrase(newPassphrase)
    && newPassphrase === confirmNewPassphrase;

  return <SettingsSection title={t("connectionFolder.title")} description={t("connectionFolder.description")}>
    {status?.legacyUpgradeRequired && !status?.folder && !inReviewView ? <SettingsGroup title={t("connectionFolder.legacyUpgradeTitle")}>
      <p className="setting-inline-note">{t("connectionFolder.legacyUpgradeDescription")}</p>
      {status.legacyFolder ? <div className="setting-row connection-folder-location">
        <span><strong>{t("connectionFolder.currentFolder")}</strong></span>
        <span className="connection-folder-path">{status.legacyFolder}</span>
      </div> : null}
      {typeof platform.migrateLegacyConnectionFolder === "function" ? (
        <form
          className="connection-folder-form"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmitLegacyUpgrade || uiLocked) return;
            handleMigrateLegacy(status.legacyFolder, status.legacyLibrary);
          }}
        >
          <div className="connection-folder-passphrases">
            <label className="connection-folder-field">
              <strong>{t("connectionFolder.currentPassphrase")}</strong>
              <input type="password" value={legacyPassphrase} disabled={uiLocked} autoComplete="off"
                onChange={(event) => setLegacyPassphrase(event.currentTarget.value)} />
            </label>
            <label className="connection-folder-field">
              <strong>{t("connectionFolder.legacyNewPassphraseOptional")}</strong>
              <input type="password" value={legacyNewPassphrase} disabled={uiLocked} autoComplete="new-password"
                onChange={(event) => setLegacyNewPassphrase(event.currentTarget.value)} />
            </label>
            {legacyNewPassphrase ? <label className="connection-folder-field">
              <strong>{t("connectionFolder.confirmNewPassphrase")}</strong>
              <input type="password" value={legacyConfirmNewPassphrase} disabled={uiLocked} autoComplete="new-password"
                onChange={(event) => setLegacyConfirmNewPassphrase(event.currentTarget.value)} />
            </label> : null}
          </div>
          {legacyNewPassphrase && !isValidSyncPassphrase(legacyNewPassphrase) ? (
            <p className="setting-inline-note">{t("connectionFolder.passphraseHint")}</p>
          ) : null}
          {legacyConfirmNewPassphrase && legacyNewPassphrase !== legacyConfirmNewPassphrase ? (
            <p className="settings-operation-error">{t("connectionSync.passphraseMismatch")}</p>
          ) : null}
          <div className="setting-action-row connection-folder-actions">
            <Button type="submit" variant="primary" disabled={uiLocked || !canSubmitLegacyUpgrade}>
              {t("connectionFolder.upgradeLegacy")}
            </Button>
            {typeof platform.disconnectConnectionFolder === "function" ? (
              <Button variant="danger" disabled={busy} onClick={handleDisconnect}>
                {t("connectionFolder.disconnect")}
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}
    </SettingsGroup> : null}
    {status?.folder && !inReviewView ? <SettingsGroup title={t("connectionFolder.state")}>
      <div className="connection-folder-summary" role="status">
        <strong className="connection-folder-state" data-tone={needsAttention ? "warning" : syncActive ? "positive" : undefined}>
          {needsAttention ? <ActionIcon name="warning" /> : syncActive ? <ActionIcon name="check" /> : null}
          {t(status.paused ? "connectionFolder.paused" : offline ? "settings.offline" : mergeProblem ? "connectionFolder.mergeFailed" : syncProblem ? "connectionFolder.needsAttention" : "connectionFolder.active")}
        </strong>
        <span className="connection-folder-counts">
          {conflictCount > 0 || securityCount > 0
            ? t("connectionFolder.pendingSummary", { conflicts: conflictCount, security: securityCount })
            : t("connectionFolder.counts", { queued: status.queued, pending: status.pending })}
        </span>
      </div>
      {status.lastAutoMerged ? (
        <p className="setting-inline-note">{t("connectionFolder.autoMergedSummary", { count: status.lastAutoMerged })}</p>
      ) : null}
      {status.waitingDownloads ? (
        <p className="setting-inline-note">
          {t("connectionFolder.waitingDownloads", {
            count: status.waitingDownloads,
            provider: providers[status.provider ?? provider],
          })}
        </p>
      ) : null}
      {status.ignoredCorruptFiles ? (
        <p className="setting-inline-note">{t("connectionFolder.ignoredCorruptFiles", { count: status.ignoredCorruptFiles })}</p>
      ) : null}
      {syncProblem ? <p className="setting-inline-note">{t(connectionSyncError(syncProblem))}</p> : null}
      {syncProblem === "keyRotationRequired" && typeof platform.unlockRotatedSyncLibrary === "function" ? (
        <form
          className="connection-folder-form"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            if (!isValidSyncPassphrase(unlockPassphrase) || uiLocked) return;
            handleUnlockRotated();
          }}
        >
          <div className="connection-folder-field">
            <label>
              <strong>{t("connectionFolder.passphrase")}</strong>
              <input
                type="password"
                value={unlockPassphrase}
                disabled={uiLocked}
                autoComplete="off"
                onChange={(event) => setUnlockInput({ epoch: status?.keyEpoch, value: event.currentTarget.value })}
              />
            </label>
          </div>
          <div className="setting-action-row connection-folder-actions">
            <Button type="submit" variant="primary" disabled={uiLocked || !isValidSyncPassphrase(unlockPassphrase)}>
              {t("connectionFolder.unlockRotated")}
            </Button>
          </div>
        </form>
      ) : null}
      {offline && !status.paused ? <p className="setting-inline-note">{t("connectionFolder.offline")}</p> : null}
      {status.lastCheck || status.lastWrite ? <dl className="connection-folder-times">
        {status.lastCheck ? <div className="setting-row">
          <dt>{t("connectionFolder.lastCheck")}</dt>
          <dd><time dateTime={status.lastCheck}>{formatDate(status.lastCheck, "local")}</time></dd>
        </div> : null}
        {status.lastWrite ? <div className="setting-row">
          <dt>{t("connectionFolder.lastWrite")}</dt>
          <dd><time dateTime={status.lastWrite}>{formatDate(status.lastWrite, "local")}</time></dd>
        </div> : null}
      </dl> : null}
      <div className="setting-action-row connection-folder-actions">
        <Button disabled={busy || (offline && status.paused)}
          onClick={() => void run(async () => onStatus(await platform.setConnectionFolderPaused(!status.paused)))}>
          {t(status.paused ? "connectionFolder.resume" : "connectionFolder.pause")}
        </Button>
        <Button disabled={uiLocked || status.paused}
          onClick={() => void run(async () => {
            const result = await platform.checkConnectionFolder();
            onStatus(result);
            if (!result.problem && result.pending === 0) onMergeError?.(undefined);
          })}>
          {t("connectionFolder.check")}
        </Button>
        {status.pending > 0 ? <Button variant="primary" disabled={uiLocked || status.paused || keyRotationRequired}
          onClick={openPendingReview}>
          {conflictCount > 0 || securityCount > 0
            ? t("connectionFolder.reviewPending", { count: status.pending })
            : t("connectionFolder.review")}
        </Button> : null}
      </div>
    </SettingsGroup> : null}
    {pendingReviews ? (
      <SyncPendingReviewsPanel
        items={pendingReviews.items}
        defaultStrategy={conflictStrategy}
        blockedReason={reviewBlockedReason}
        busy={busy}
        onBack={() => { setPendingReviews(undefined); setError(""); }}
        onConfirm={confirmPerItemResolutions}
      />
    ) : null}
    {!inReviewView ? <SettingsGroup title={t("connectionFolder.syncScope")}>
      <ToggleRow
        label={t("connectionFolder.scopeConnections")}
        description={scopeDescription(t("connectionFolder.scopeConnectionsDescription"), status?.localCounts?.connections)}
        checked={scope.connections}
        disabled={busy}
        onChange={(checked) => updateScope("connections", checked)}
      />
      {showSshSync ? <ToggleRow
        label={t("connectionFolder.scopeSshHosts")}
        description={scopeDescription(t("connectionFolder.scopeSshHostsDescription"), status?.localCounts?.sshHosts)}
        checked={scope.sshHosts}
        disabled={busy}
        onChange={(checked) => updateScope("sshHosts", checked)}
      /> : null}
      <ToggleRow
        label={t("connectionFolder.scopeModelViews")}
        description={scopeDescription(t("connectionFolder.scopeModelViewsDescription"), status?.localCounts?.modelViews)}
        checked={scope.modelViews}
        disabled={busy}
        onChange={(checked) => updateScope("modelViews", checked)}
      />
      <ToggleRow
        label={t("connectionFolder.scopeModelRelationships")}
        description={scopeDescription(t("connectionFolder.scopeModelRelationshipsDescription"), status?.localCounts?.modelRelationships)}
        checked={scope.modelRelationships}
        disabled={busy}
        onChange={(checked) => updateScope("modelRelationships", checked)}
      />
      <ToggleRow
        label={t("connectionFolder.scopeWorkspaceRecords")}
        description={scopeDescription(t("connectionFolder.scopeWorkspaceRecordsDescription"), status?.localCounts?.workspaceRecords)}
        checked={scope.workspaceRecords ?? false}
        disabled={busy}
        onChange={(checked) => updateScope("workspaceRecords", checked)}
      />
      <ToggleRow
        label={t("globalNote.syncSetting")}
        description={t("globalNote.syncSettingDescription")}
        checked={scope.globalNote ?? false}
        disabled={busy}
        onChange={(checked) => updateScope("globalNote", checked)}
      />
      <SelectRow
        searchKey="connectionFolder.conflictStrategy" label={t("connectionFolder.conflictStrategy")}
        description={t("connectionFolder.conflictStrategyDescription")}
        value={conflictStrategy}
        disabled={busy}
        options={[
          ["keepBoth", t("connectionFolder.conflictKeepBoth")],
          ["keepLocal", t("connectionFolder.conflictKeepLocal")],
          ["keepRemote", t("connectionFolder.conflictKeepRemote")],
        ]}
        onChange={(value) => updateConflictStrategy(value as ConnectionSyncConflictStrategy)}
      />
    </SettingsGroup> : null}
    {!inReviewView ? <SettingsGroup title={t("connectionFolder.syncFolder")}>
      <SelectRow searchKey="connectionFolder.provider" label={t("connectionFolder.provider")} value={provider} options={providerOptions} disabled={uiLocked}
        onChange={(value) => setProvider(value as ConnectionFolderProvider)} />
      {status?.folder ? <div className="setting-row connection-folder-location">
        <span><strong>{t("connectionFolder.currentFolder")}</strong>
          {status.provider && status.provider !== provider ? <small>{providers[status.provider]}</small> : null}
        </span>
        <span className="connection-folder-path">{status.folder}</span>
      </div> : null}
      {offline && !status?.folder ? <p className="setting-inline-note">{t("connectionFolder.offline")}</p> : null}
      <div className="setting-action-row connection-folder-actions">
        <Button variant={status?.folder ? "secondary" : "primary"} disabled={uiLocked} onClick={chooseFolder}>
          {t(status?.folder ? "connectionFolder.changeFolder" : "connectionFolder.chooseFolder")}
        </Button>
      </div>
    </SettingsGroup> : null}
    {status?.folder && !inReviewView ? <SettingsGroup title={t("connectionFolder.securityActionsTitle")}>
      {status.keyEpoch ? (
        <p className="setting-inline-note">{t("connectionFolder.keyEpoch", { epoch: status.keyEpoch })}</p>
      ) : null}
      {securityPanel === "none" ? (
        <div className="setting-action-row connection-folder-actions">
          {typeof platform.changeSyncPassphrase === "function" ? (
            <Button disabled={uiLocked || keyRotationRequired} onClick={() => setSecurityPanel("changePassphrase")}>
              {t("connectionFolder.changePassphrase")}
            </Button>
          ) : null}
          {typeof platform.rotateSyncLibraryKey === "function" ? (
            <Button disabled={uiLocked || keyRotationRequired} onClick={() => setSecurityPanel("rotateKey")}>
              {t("connectionFolder.rotateKey")}
            </Button>
          ) : null}
          {typeof platform.disconnectConnectionFolder === "function" ? (
            <Button variant="danger" disabled={busy} onClick={() => setSecurityPanel("disconnect")}>
              {t("connectionFolder.disconnect")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {securityPanel === "disconnect" ? (
        <div className="connection-folder-form">
          <p className="setting-inline-note">{t("connectionFolder.disconnectConfirmHint")}</p>
          <div className="setting-action-row connection-folder-actions">
            <Button disabled={busy} onClick={resetSecurityForms}>{t("business.cancel")}</Button>
            <Button variant="danger" disabled={busy} onClick={handleDisconnect}>
              {t("connectionFolder.confirmDisconnect")}
            </Button>
          </div>
        </div>
      ) : null}
      {securityPanel === "changePassphrase" ? (
        <form
          className="connection-folder-form"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmitNewPassphrase || uiLocked) return;
            handleChangePassphrase();
          }}
        >
          <div className="connection-folder-passphrases">
            <label className="connection-folder-field">
              <strong>{t("connectionFolder.currentPassphrase")}</strong>
              <input type="password" value={currentPassphrase} disabled={uiLocked}
                onChange={(event) => setCurrentPassphrase(event.currentTarget.value)} />
            </label>
            <label className="connection-folder-field">
              <strong>{t("connectionFolder.newPassphrase")}</strong>
              <input type="password" value={newPassphrase} disabled={uiLocked} autoComplete="new-password"
                onChange={(event) => setNewPassphrase(event.currentTarget.value)} />
            </label>
            <label className="connection-folder-field">
              <strong>{t("connectionFolder.confirmNewPassphrase")}</strong>
              <input type="password" value={confirmNewPassphrase} disabled={uiLocked} autoComplete="new-password"
                onChange={(event) => setConfirmNewPassphrase(event.currentTarget.value)} />
            </label>
          </div>
          {newPassphrase && !isValidSyncPassphrase(newPassphrase) ? (
            <p className="setting-inline-note">{t("connectionFolder.passphraseHint")}</p>
          ) : null}
          {confirmNewPassphrase && newPassphrase !== confirmNewPassphrase ? (
            <p className="settings-operation-error">{t("connectionSync.passphraseMismatch")}</p>
          ) : null}
          <div className="setting-action-row connection-folder-actions">
            <Button disabled={busy} onClick={resetSecurityForms}>{t("business.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={uiLocked || !canSubmitNewPassphrase}>
              {t("connectionFolder.changePassphrase")}
            </Button>
          </div>
        </form>
      ) : null}
      {securityPanel === "rotateKey" ? (
        <form
          className="connection-folder-form"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            if (!isValidSyncPassphrase(currentPassphrase) || uiLocked) return;
            handleRotateKey();
          }}
        >
          <p className="setting-inline-note">{t("connectionFolder.rotateKeyHint")}</p>
          <label className="connection-folder-field">
            <strong>{t("connectionFolder.currentPassphrase")}</strong>
            <input type="password" value={currentPassphrase} disabled={uiLocked}
              onChange={(event) => setCurrentPassphrase(event.currentTarget.value)} />
          </label>
          <div className="setting-action-row connection-folder-actions">
            <Button disabled={busy} onClick={resetSecurityForms}>{t("business.cancel")}</Button>
            <Button type="submit" variant="danger" disabled={uiLocked || !isValidSyncPassphrase(currentPassphrase)}>
              {t("connectionFolder.rotateKey")}
            </Button>
          </div>
        </form>
      ) : null}
    </SettingsGroup> : null}
    {folder && !preview ? <SettingsGroup title={t("connectionFolder.syncFolder")}>
      <form className="connection-folder-form" autoComplete="off" onSubmit={(event) => {
        event.preventDefault();
        const input = setupInput();
        if (!input || !canPreview || uiLocked) return;
        void run(async () => setPreview(await platform.previewConnectionFolderSetup(input)));
      }}>
        <div className="setting-row connection-folder-location">
          <span><strong>{t("connectionFolder.selectedFolder")}</strong><small>{providers[provider]}</small></span>
          <span className="connection-folder-path">{folder}</span>
        </div>
        {libraries === undefined ? <div className="setting-action-row connection-folder-actions">
          <Button disabled={busy} onClick={resetSetup}>{t("business.cancel")}</Button>
          <Button disabled={uiLocked} onClick={() => void run(async () => inspect(folder))}>{t("connectionFolder.recheckFolder")}</Button>
        </div> : showLegacySetupUpgrade ? <>
          <p className="setting-inline-note">{t("connectionFolder.legacyUpgradeRequired")}</p>
          {legacyLibraries.length > 1 ? <SelectRow label={t("connectionFolder.library")} value={library ?? ""} disabled={uiLocked}
            options={[["", t("connectionFolder.chooseLibraryOption")], ...legacyLibraries.map((id) => [id, id] as const)]}
            onChange={(value) => setLibrary(value || null)} /> : null}
          <div className="connection-folder-passphrases">
            <label className="connection-folder-field">
              <strong>{t("connectionFolder.currentPassphrase")}</strong>
              <input type="password" value={legacyPassphrase} disabled={uiLocked} autoComplete="off"
                onChange={(event) => setLegacyPassphrase(event.currentTarget.value)} />
            </label>
            <label className="connection-folder-field">
              <strong>{t("connectionFolder.legacyNewPassphraseOptional")}</strong>
              <input type="password" value={legacyNewPassphrase} disabled={uiLocked} autoComplete="new-password"
                onChange={(event) => setLegacyNewPassphrase(event.currentTarget.value)} />
            </label>
            {legacyNewPassphrase ? <label className="connection-folder-field">
              <strong>{t("connectionFolder.confirmNewPassphrase")}</strong>
              <input type="password" value={legacyConfirmNewPassphrase} disabled={uiLocked} autoComplete="new-password"
                onChange={(event) => setLegacyConfirmNewPassphrase(event.currentTarget.value)} />
            </label> : null}
          </div>
          <div className="setting-action-row connection-folder-actions">
            <Button disabled={busy} onClick={resetSetup}>{t("business.cancel")}</Button>
            <Button
              type="button"
              variant="primary"
              disabled={uiLocked || !canSubmitLegacyUpgrade || (legacyLibraries.length > 1 && !library) || typeof platform.migrateLegacyConnectionFolder !== "function"}
              onClick={() => handleMigrateLegacy(folder, library ?? legacyLibraries[0] ?? null)}
            >
              {t("connectionFolder.upgradeLegacy")}
            </Button>
          </div>
        </> : <>
          <p className="setting-inline-note">{t(createsLibrary ? "connectionFolder.createDescription" : "connectionFolder.joinDescription")}</p>
          {libraries.length > 1 ? <SelectRow label={t("connectionFolder.library")} value={library ?? ""} disabled={uiLocked}
            options={[["", t("connectionFolder.chooseLibraryOption")], ...libraries.map((id) => [id, id] as const)]}
            onChange={(value) => setLibrary(value || null)} /> : null}
          <div className="connection-folder-passphrases">
            <div className="connection-folder-field">
              <label>
                <strong>{t("connectionFolder.passphrase")}</strong>
                <input type="password" value={passphrase} disabled={uiLocked}
                  autoComplete={createsLibrary ? "new-password" : "off"}
                  aria-describedby={createsLibrary ? passphraseHintId : undefined}
                  onChange={(event) => setPassphrase(event.currentTarget.value)} />
              </label>
              {createsLibrary ? <p id={passphraseHintId} className="setting-inline-note">{t("connectionFolder.passphraseHint")}</p> : null}
            </div>
            {createsLibrary ? <label className="connection-folder-field">
              <strong>{t("connectionFolder.confirmPassphrase")}</strong>
              <input type="password" value={confirmation} disabled={uiLocked}
                autoComplete="new-password" onChange={(event) => setConfirmation(event.currentTarget.value)} />
            </label> : null}
          </div>
          {createsLibrary && confirmation && passphrase !== confirmation ? (
            <p className="settings-operation-error">{t("connectionSync.passphraseMismatch")}</p>
          ) : null}
          <div className="setting-action-row connection-folder-actions">
            <Button disabled={busy} onClick={resetSetup}>{t("business.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={uiLocked || !canPreview}>{t("connectionFolder.previewSetup")}</Button>
          </div>
        </>}
      </form>
    </SettingsGroup> : null}
    {preview ? <SettingsGroup title={t(folder ? "connectionFolder.previewSetup" : "connectionSync.previewTitle")}>
      <div className="connection-folder-preview">
        {preview.createsLibrary ? <p className="setting-inline-note">{t("connectionFolder.createsLibrary")}</p> : null}
        <p className="setting-inline-note">{preview.deferredIncoming
          ? t("connectionFolder.deferredIncoming", { outgoing: preview.outgoing })
          : t("connectionFolder.previewCounts", {
            incoming: preview.rows.length + (preview.extraRows?.length ?? 0),
            outgoing: preview.outgoing,
          })}</p>
        {hasConflicts ? <p className="setting-inline-note">{t("connectionSync.conflictNote")}</p> : null}
        {preview.rows.length > 0 ? <ConnectionMergeRows rows={preview.rows} /> : null}
        {preview.extraRows?.length ? <ExtraMergeRows rows={preview.extraRows} /> : null}
      </div>
      <div className="setting-action-row connection-folder-actions">
        <Button disabled={busy} onClick={() => { setPreview(undefined); setError(""); }}>{t("connectionSync.back")}</Button>
        <Button variant="primary" disabled={uiLocked || (!folder && preview.rows.length === 0 && (preview.extraRows?.length ?? 0) === 0)} onClick={confirm}>{t(folder ? "connectionFolder.enable" : "connectionFolder.merge")}</Button>
      </div>
    </SettingsGroup> : null}
    {errorMessage ? <p className="settings-operation-error" role="alert">{errorMessage}</p> : null}
    {message ? <p className="setting-inline-note" role="status">{message}</p> : null}
    <p className="setting-inline-note connection-folder-privacy"><ActionIcon name="lock" />{t("connectionSync.localSecrets")}</p>
  </SettingsSection>;
}
