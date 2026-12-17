import { DialogGrip } from "../design-system/DialogGrip";
import { useId, useMemo, useState } from "react";
import { Button } from "../design-system/Button";
import { ModalSurface } from "../design-system/ModalSurface";
import { searchSchema } from "../graph/schema-search";
import { objectId, objectLabel } from "../graph/snapshot-search-index";
import { useI18n } from "../i18n";
import type { DatabaseSnapshot, TableDefinition } from "../platform";
import type { SavePersonalAlias } from "../platform/search-aliases";
import "./personal-aliases.css";

export function PersonalAliasDialog({ snapshot, term = "", table, includeComments, onSave, onClose }: {
  snapshot: DatabaseSnapshot;
  term?: string;
  table?: TableDefinition;
  includeComments: boolean;
  onSave: (input: SavePersonalAlias) => Promise<unknown>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const heading = useId();
  const [alias, setAlias] = useState(term);
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState(table);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const options = useMemo(() => table ? [] : query.trim()
    ? searchSchema(snapshot, query, 45, { includeComments }).map((row) => row.table)
    : snapshot.schemas.flatMap((schema) => schema.tables).slice(0, 45), [includeComments, query, snapshot, table]);

  async function save() {
    if (!target || saving) return;
    setError("");
    setSaving(true);
    try {
      await onSave({ sourceId: snapshot.sourceId, snapshotId: snapshot.id, alias, tableKey: objectId(target.key), enabled: true });
      onClose();
    } catch (reason) {
      setError(String(reason));
      setSaving(false);
    }
  }

  return <ModalSurface labelledBy={heading} onDismiss={() => { if (!saving) onClose(); }}>
    <div className="personal-alias-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !saving) onClose();
    }}>
    <form className="personal-alias-dialog ds-surface" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <h2 id={heading}>{t("settings.personalSearchAliases")}</h2>
      <label>{t("searchAlias.alias")}<input className="ds-input" data-modal-focus value={alias}
        onChange={(event) => setAlias(event.target.value)} required disabled={saving} /></label>
      {table ? <p>{t("searchAlias.targetTable")} · {objectLabel(table.key)}</p> : <>
        <label>{t("searchAlias.findTable")}<input type="search" className="ds-input" value={query}
          onChange={(event) => setQuery(event.target.value)} disabled={saving} /></label>
        <label>{t("searchAlias.targetTable")}<select className="ds-select" value={target ? objectId(target.key) : ""}
          onChange={(event) => setTarget(options.find((option) => objectId(option.key) === event.target.value))} disabled={saving}>
          <option value="">{t("searchAlias.chooseTable")}</option>
          {target && !options.includes(target) && <option value={objectId(target.key)}>{objectLabel(target.key)}</option>}
          {options.map((option) => <option key={objectId(option.key)} value={objectId(option.key)}>{objectLabel(option.key)}</option>)}
        </select></label>
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="personal-alias-actions">
        <Button variant="ghost" disabled={saving} onClick={onClose}>{t("searchAlias.cancel")}</Button>
        <Button type="submit" disabled={saving || !target || !alias.trim()}>{t("settings.save")}</Button>
      </div>
      <DialogGrip windowKey="personal-alias" />
    </form>
    </div>
  </ModalSurface>;
}
