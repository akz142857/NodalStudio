import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { objectId, objectLabel } from "../../graph/snapshot-search-index";
import { useI18n } from "../../i18n";
import type { DataSourceProfile, NodalStudioPlatform } from "../../platform";
import {
  clearSemanticIndex,
  DEFAULT_SEMANTIC_STATUS,
  getSemanticIndexStatus,
  listenForSemanticStatus,
  notifySemanticStatusChanged,
  redownloadSemanticPack,
  resetSemanticSyncState,
  subscribeSemanticStatus,
  uninstallSemanticPack,
  type SemanticIndexStatus,
} from "../../platform/local-semantic";
import {
  copyPersonalAliases, deletePersonalAlias, savePersonalAlias, usePersonalAliases, type PersonalAlias,
} from "../../platform/search-aliases";
import { PersonalAliasDialog } from "../PersonalAliasDialog";
import { SelectRow, ToggleRow } from "./SettingsControls";

function displayKey(key: string): string {
  try { return (JSON.parse(key) as string[]).join("."); }
  catch { return key; }
}

function databaseOption(source: DataSourceProfile): [string, string] {
  const displayName = source.displayName.trim();
  const database = source.database.trim();
  const label = database && database !== displayName
    ? [displayName, database].filter(Boolean).join(" · ")
    : [displayName, database].filter(Boolean)[0] ?? source.id;
  return [source.id, label];
}

function copyTableKey(key: string, source?: DataSourceProfile, target?: DataSourceProfile) {
  if (source?.databaseType !== "mySql" || target?.databaseType !== "mySql") return key;
  try {
    const parts: unknown = JSON.parse(key);
    if (Array.isArray(parts) && parts.length === 2 && parts[0] === source.database && typeof parts[1] === "string") {
      return JSON.stringify([target.database, parts[1]]);
    }
  } catch {
    return key;
  }
  return key;
}

function useAliasSnapshot(platform: NodalStudioPlatform, id: string) {
  return useQuery({
    queryKey: ["alias-settings-latest-snapshot", id],
    enabled: Boolean(id),
    networkMode: "always",
    queryFn: async () => {
      const [snapshotId] = await platform.listRecentSnapshotIds(id);
      return snapshotId ? platform.getSnapshot(snapshotId) : null;
    },
  });
}

export function PersonalAliasSettings({ profiles, platform, activeSourceId }: {
  profiles: DataSourceProfile[];
  platform: NodalStudioPlatform;
  activeSourceId?: string;
}) {
  const { t } = useI18n();
  const sources = profiles.filter((item) => item.databaseType === "sqlite" || Boolean(item.database));
  const [selection, setSelection] = useState(activeSourceId ?? "");
  const sourceId = sources.some(({ id }) => id === selection) ? selection : sources[0]?.id;
  return <>
    <SelectRow label={t("searchAlias.database")} value={sourceId ?? ""} onChange={setSelection}
      disabled={!sources.length} options={sources.length ? sources.map(databaseOption) : [["", t("searchAlias.chooseDatabase")]]} />
    {sourceId && <AliasList key={sourceId} sourceId={sourceId} sources={sources} profiles={profiles} platform={platform} />}
  </>;
}

function AliasList({ sourceId, sources, profiles, platform }: { sourceId: string; sources: DataSourceProfile[]; profiles: DataSourceProfile[]; platform: NodalStudioPlatform }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const aliases = usePersonalAliases(sourceId, true);
  const snapshot = useAliasSnapshot(platform, sourceId);
  const [destination, setDestination] = useState("");
  const [copyTarget, setCopyTarget] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<{ key: string; text: string }>();
  const [add, setAdd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const target = useAliasSnapshot(platform, copyTarget);
  const targetAliases = usePersonalAliases(copyTarget, Boolean(copyTarget));
  const sourceProfile = sources.find(({ id }) => id === sourceId);
  const targetProfile = sources.find(({ id }) => id === copyTarget);
  const targetEnvironment = targetProfile?.environment
    ?? (targetProfile?.serverSourceId ? profiles.find(({ id }) => id === targetProfile.serverSourceId)?.environment : undefined);
  const targetKeys = new Map(target.data?.schemas.flatMap((schema) => schema.tables).map((table) => [objectId(table.key), objectLabel(table.key)]) ?? []);
  const conflicts = new Set(targetAliases.data?.map((record) => record.normalizedAlias));
  const records = aliases.data ?? [];
  const otherSources = sources.filter(({ id }) => id !== sourceId);
  const copyRows = records.map((record) => ({
    record,
    table: targetKeys.get(copyTableKey(record.tableKey, sourceProfile, targetProfile)),
    conflict: conflicts.has(record.normalizedAlias),
  }));
  const chosen = copyRows.filter(({ record, table, conflict }) => Boolean(table) && !conflict && selected.has(record.recordKey))
    .map(({ record }) => record);

  async function manage(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
      await client.invalidateQueries({ queryKey: ["personal-search-aliases"] });
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  function update(record: PersonalAlias, alias: string, enabled: boolean) {
    const model = snapshot.data;
    if (!model) return;
    void manage(async () => {
      await savePersonalAlias({ sourceId, snapshotId: model.id, alias, tableKey: record.tableKey, enabled, replaceKey: record.recordKey });
      setEditing(undefined);
    });
  }

  return <>
    <div className="setting-row search-setting-action">
      <Button size="small" disabled={!snapshot.data || busy} onClick={() => setAdd(true)}>{t("searchAlias.add")}</Button>
    </div>
    {aliases.isError || snapshot.isError ? <p className="setting-inline-note" role="alert">{t("searchAlias.unavailable")}</p> : null}
    {error && <p className="setting-inline-note" role="alert">{error}</p>}
    {message && <p className="setting-inline-note" role="status">{message}</p>}
    {aliases.isSuccess && !records.length && <p className="setting-inline-note">{t("searchAlias.noAliases")}</p>}
    {records.length > 0 && <ul className="personal-alias-list" role="list">{records.map((record) => <li className="setting-row personal-alias-row" key={record.recordKey}>
      <span>{editing?.key === record.recordKey
        ? <input aria-label={t("searchAlias.alias")} className="ds-input" value={editing.text}
          onChange={(event) => setEditing({ key: record.recordKey, text: event.target.value })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setEditing(undefined);
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (!busy && editing.text.trim()) update(record, editing.text, record.enabled);
            }
          }} disabled={busy} />
        : <strong>{record.alias}</strong>}
        <small>{displayKey(record.tableKey)}{!record.enabled && ` · ${t("settings.off")}`}</small></span>
      <div className="setting-action-row personal-alias-row-actions">
        {editing?.key === record.recordKey ? <>
          <Button size="small" variant="primary" disabled={busy || !editing.text.trim()} onClick={() => update(record, editing.text, record.enabled)}>{t("settings.save")}</Button>
          <Button size="small" disabled={busy} onClick={() => setEditing(undefined)}>{t("searchAlias.cancel")}</Button>
        </> : <>
          <Button size="small" disabled={busy || !snapshot.data} onClick={() => setEditing({ key: record.recordKey, text: record.alias })}>{t("searchAlias.edit")}</Button>
          <Button size="small" disabled={busy || !snapshot.data} onClick={() => update(record, record.alias, !record.enabled)}>{t(record.enabled ? "searchAlias.disable" : "searchAlias.enable")}</Button>
          <Button size="small" variant="danger" disabled={busy} onClick={() => void manage(() => deletePersonalAlias(sourceId, record.recordKey))}>{t("searchAlias.delete")}</Button>
        </>}
      </div>
    </li>)}</ul>}
    {records.length > 0 && otherSources.length > 0 && <>
      <SelectRow label={t("searchAlias.copyTo")} value={destination} onChange={(value) => {
        setDestination(value); setCopyTarget(""); setSelected(new Set());
      }} options={[["", t("searchAlias.chooseDatabase")], ...otherSources.map(databaseOption)]} />
      <div className="setting-row search-setting-action"><Button size="small" disabled={!destination || busy} onClick={() => {
        if (destination === copyTarget) { void target.refetch(); void targetAliases.refetch(); }
        setCopyTarget(destination); setSelected(new Set()); setMessage(""); setError("");
      }}>{t("searchAlias.previewCopy")}</Button></div>
      {copyTarget && <section className="personal-alias-copy-list" aria-label={t("searchAlias.previewCopy")}>
        {targetEnvironment === "production" && <p className="setting-inline-note" role="status">{t("searchAlias.productionCopy")}</p>}
        {target.isError || targetAliases.isError ? <p className="setting-inline-note" role="alert">{t("searchAlias.unavailable")}</p> : null}
        {target.isSuccess && targetAliases.isSuccess && <>
          <ul className="personal-alias-list" role="list">{copyRows.map(({ record, table, conflict }) => {
            return <li key={record.recordKey}><label className="setting-row setting-static personal-alias-copy-row"><input type="checkbox" checked={selected.has(record.recordKey)}
              disabled={busy || !table || conflict} onChange={(event) => setSelected((current) => {
                const next = new Set(current);
                if (event.target.checked) next.add(record.recordKey);
                else next.delete(record.recordKey);
                return next;
              })} /><span>{record.alias}<small>
                {table ?? t("searchAlias.missingTable")}{conflict && ` · ${t("searchAlias.copyConflict")}`}
              </small></span></label></li>;
          })}</ul>
          <div className="setting-row search-setting-action"><Button size="small" variant="primary" disabled={busy || !target.data || !chosen.length} onClick={() => {
            const model = target.data;
            if (!model) return;
            void manage(async () => {
              const copied = await copyPersonalAliases(sourceId, copyTarget, model.id, chosen.map((record) => record.recordKey));
              setMessage(t("searchAlias.copied", { value0: copied }));
              setCopyTarget("");
              setSelected(new Set());
            });
          }}>{t("searchAlias.copySelected")}</Button></div>
        </>}
      </section>}
    </>}
    {add && snapshot.data && <PersonalAliasDialog snapshot={snapshot.data} includeComments onClose={() => setAdd(false)}
      onSave={async (input) => { await savePersonalAlias(input); await client.invalidateQueries({ queryKey: ["personal-search-aliases"] }); }} />}
  </>;
}

function formatSemanticBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDownloadPercent(progress: number | null): number | null {
  if (progress === null || !Number.isFinite(progress)) return null;
  if (progress <= 0) return 0;
  if (progress < 1) return Math.round(progress * 100);
  return Math.min(100, Math.round(progress));
}

export function LocalSemanticSettings({
  enabled,
  onToggle,
  onClearMessage,
  onError,
}: {
  enabled: boolean;
  onToggle: (next: boolean) => Promise<unknown> | void;
  onClearMessage?: (message: string) => void;
  onError?: (error: string) => void;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<SemanticIndexStatus>(DEFAULT_SEMANTIC_STATUS);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    let requestId = 0;
    const refresh = () => {
      const currentId = ++requestId;
      void getSemanticIndexStatus().then((next) => {
        if (active && currentId === requestId) setStatus(next);
      });
    };
    refresh();
    const unsubscribe = subscribeSemanticStatus(refresh);
    const unlisten = listenForSemanticStatus();
    return () => {
      active = false;
      unsubscribe();
      unlisten();
    };
  }, [enabled]);

  const isDownloading = status.packState === "downloading";
  const downloadPercent = formatDownloadPercent(status.downloadProgress);
  const packStatusText = status.packState === "downloading"
    ? (downloadPercent !== null
      ? t("settings.localSemanticPackDownloadingProgress", { value0: downloadPercent })
      : t("settings.localSemanticPackDownloading"))
    : status.packState === "ready" && status.packSource === "downloaded"
      ? t("settings.localSemanticPackReadyDownloaded")
      : status.packState === "builtinFallback" || (status.packState === "ready" && status.packSource === "builtin")
        ? t("settings.localSemanticPackReadyBuiltin")
        : t("settings.localSemanticModelNotInstalled");

  function runSemanticAction(
    action: () => Promise<SemanticIndexStatus>,
    successMessage: (next: SemanticIndexStatus) => string,
  ) {
    setBusy(true);
    void action()
      .then((next) => {
        setStatus(next);
        onClearMessage?.(successMessage(next));
      })
      .catch((reason) => {
        onError?.(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => { setBusy(false); });
  }

  return <>
    <ToggleRow
      label={t("settings.localSemanticSearchEnabled")}
      description={t("settings.localSemanticSearchDescription")}
      checked={enabled}
      onChange={(next) => {
        void Promise.resolve(onToggle(next)).then(() => {
          if (!next) resetSemanticSyncState();
          notifySemanticStatusChanged();
        });
      }}
    />
    <div className="external-capabilities">
      <div>
        <span>{t("settings.localSemanticPackStatus")}</span>
        <b>{packStatusText}</b>
      </div>
      <div>
        <span>{t("settings.localSemanticModel")}</span>
        <b>{status.modelId || "—"}</b>
      </div>
      <div>
        <span>{t("settings.localSemanticIndexedTables")}</span>
        <b>{status.indexedTables}</b>
      </div>
      <div>
        <span>{t("settings.localSemanticCacheSize")}</span>
        <b>{formatSemanticBytes(status.storageBytes)}</b>
      </div>
    </div>
    {enabled && <div className="setting-action-row">
      <Button
        size="small"
        disabled={busy || isDownloading}
        onClick={() => {
          runSemanticAction(
            redownloadSemanticPack,
            (next) => (next.packState === "ready" && next.packSource === "downloaded"
              ? t("settings.localSemanticRedownloadCompleted")
              : t("settings.localSemanticRedownloadStarted")),
          );
        }}
      >
        {t("settings.redownloadLocalSemanticPack")}
      </Button>
      {status.packSource === "downloaded" && <Button
        size="small"
        disabled={busy || isDownloading}
        onClick={() => {
          runSemanticAction(
            uninstallSemanticPack,
            () => t("settings.localSemanticPackUninstalled"),
          );
        }}
      >
        {t("settings.uninstallLocalSemanticPack")}
      </Button>}
      <Button
        size="small"
        disabled={busy}
        onClick={() => {
          runSemanticAction(
            clearSemanticIndex,
            () => t("settings.localSemanticCleared"),
          );
        }}
      >
        {t("settings.clearLocalSemanticCache")}
      </Button>
    </div>}
  </>;
}
