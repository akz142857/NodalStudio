import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { objectId, objectLabel } from "../../graph/snapshot-search-index";
import { useI18n } from "../../i18n";
import type { DataSourceProfile, NodalStudioPlatform } from "../../platform";
import {
  aliasQueryKey, copyPersonalAliases, deletePersonalAlias, savePersonalAlias, usePersonalAliases, type PersonalAlias,
} from "../../platform/search-aliases";
import { PersonalAliasDialog } from "../PersonalAliasDialog";

function displayKey(key: string): string {
  try { return (JSON.parse(key) as string[]).join("."); }
  catch { return key; }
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
  return <div className="personal-alias-settings">
    <label>{t("searchAlias.database")}<select className="ds-select" value={sourceId ?? ""} onChange={(event) => setSelection(event.target.value)}>
      {!sources.length && <option value="">{t("searchAlias.chooseDatabase")}</option>}
      {sources.map((source) => <option key={source.id} value={source.id}>{source.displayName} · {source.database}</option>)}
    </select></label>
    {sourceId && <AliasList key={sourceId} sourceId={sourceId} sources={sources} platform={platform} />}
  </div>;
}

function AliasList({ sourceId, sources, platform }: { sourceId: string; sources: DataSourceProfile[]; platform: NodalStudioPlatform }) {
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
  const targetKeys = new Map(target.data?.schemas.flatMap((schema) => schema.tables).map((table) => [objectId(table.key), objectLabel(table.key)]) ?? []);
  const conflicts = new Set(targetAliases.data?.map((record) => record.normalizedAlias));
  const records = aliases.data ?? [];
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
    <div className="setting-action-row">
      <Button size="small" disabled={!snapshot.data || busy} onClick={() => setAdd(true)}>{t("searchAlias.add")}</Button>
    </div>
    {aliases.isError || snapshot.isError ? <p role="alert">{t("searchAlias.unavailable")}</p> : null}
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {aliases.isSuccess && !records.length && <p>{t("searchAlias.noAliases")}</p>}
    <ul>{records.map((record) => <li key={record.recordKey}>
      <span>{editing?.key === record.recordKey
        ? <input aria-label={t("searchAlias.alias")} className="ds-input" value={editing.text}
          onChange={(event) => setEditing({ key: record.recordKey, text: event.target.value })} disabled={busy} />
        : <strong>{record.alias}</strong>}
        <small>{displayKey(record.tableKey)}{!record.enabled && ` · ${t("settings.off")}`}</small></span>
      <div className="personal-alias-actions">
        {editing?.key === record.recordKey ? <>
          <Button size="small" disabled={busy || !editing.text.trim()} onClick={() => update(record, editing.text, record.enabled)}>{t("settings.save")}</Button>
          <Button size="small" disabled={busy} onClick={() => setEditing(undefined)}>{t("searchAlias.cancel")}</Button>
        </> : <>
          <Button size="small" disabled={busy || !snapshot.data} onClick={() => setEditing({ key: record.recordKey, text: record.alias })}>{t("searchAlias.edit")}</Button>
          <Button size="small" disabled={busy || !snapshot.data} onClick={() => update(record, record.alias, !record.enabled)}>{t(record.enabled ? "searchAlias.disable" : "searchAlias.enable")}</Button>
          <Button size="small" disabled={busy} onClick={() => void manage(() => deletePersonalAlias(sourceId, record.recordKey))}>{t("searchAlias.delete")}</Button>
        </>}
      </div>
    </li>)}</ul>
    {records.length > 0 && sources.some(({ id }) => id !== sourceId) && <>
      <label>{t("searchAlias.copyTo")}<select className="ds-select" value={destination} onChange={(event) => {
        setDestination(event.target.value); setCopyTarget(""); setSelected(new Set());
      }}>
        <option value="">{t("searchAlias.chooseDatabase")}</option>
        {sources.filter(({ id }) => id !== sourceId).map((source) => <option key={source.id} value={source.id}>{source.displayName} · {source.database}</option>)}
      </select></label>
      <div className="setting-action-row"><Button size="small" disabled={!destination || busy} onClick={() => {
        if (destination === copyTarget) { void target.refetch(); void targetAliases.refetch(); }
        setCopyTarget(destination); setSelected(new Set()); setMessage(""); setError("");
      }}>{t("searchAlias.previewCopy")}</Button></div>
      {copyTarget && <section className="personal-alias-copy-list" aria-label={t("searchAlias.previewCopy")}>
        {targetProfile?.environment === "production" && <p role="status">{t("searchAlias.productionCopy")}</p>}
        {target.isError || targetAliases.isError ? <p role="alert">{t("searchAlias.unavailable")}</p> : null}
        {target.isSuccess && targetAliases.isSuccess && <>
          <ul>{copyRows.map(({ record, table, conflict }) => {
            return <li key={record.recordKey}><label><input type="checkbox" checked={selected.has(record.recordKey)}
              disabled={busy || !table || conflict} onChange={(event) => setSelected((current) => {
                const next = new Set(current);
                if (event.target.checked) next.add(record.recordKey);
                else next.delete(record.recordKey);
                return next;
              })} /><span>{record.alias}<small>
                {table ?? t("searchAlias.missingTable")}{conflict && ` · ${t("searchAlias.copyConflict")}`}
              </small></span></label></li>;
          })}</ul>
          <Button size="small" disabled={busy || !target.data || !chosen.length} onClick={() => {
            const model = target.data;
            if (!model) return;
            void manage(async () => {
              const copied = await copyPersonalAliases(sourceId, copyTarget, model.id, chosen.map((record) => record.recordKey));
              setMessage(t("searchAlias.copied", { value0: copied }));
              setCopyTarget("");
              setSelected(new Set());
            });
          }}>{t("searchAlias.copySelected")}</Button>
        </>}
      </section>}
    </>}
    {add && snapshot.data && <PersonalAliasDialog snapshot={snapshot.data} includeComments onClose={() => setAdd(false)}
      onSave={async (input) => { await savePersonalAlias(input); await client.invalidateQueries({ queryKey: aliasQueryKey(sourceId) }); }} />}
  </>;
}
