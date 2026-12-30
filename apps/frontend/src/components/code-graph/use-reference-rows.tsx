import { useI18n } from "../../i18n";
import { canonicalTableKey } from "../../platform/code-graph";
import type { FileReferences } from "../../platform/code-database";
import type { TableDefinition } from "../../platform/types";
import type { Bridge } from "./code-database-session";

export function useReferenceRows(bridge: Bridge, from: string,
  open: (trigger: HTMLButtonElement, table: TableDefinition, source: string, column?: string) => void) {
  const { t } = useI18n();
  const link = (name: string, column?: string, labelSource = from) => {
    const table = bridge.lookup(name);
    const label = column ?? name;
    if (!table || (column && !table.columns.some(c => c.name === column))) {
      return <span key={label}>{label} · {t("codeDb.unresolved")}</span>;
    }
    return <button type="button" key={label} title={t("codeDb.open", { name: column ? name + " / " + column : name })}
      onClick={event => open(event.currentTarget, table, labelSource, column)}>
      {label}
    </button>;
  };
  const side = (refs: FileReferences, title: string, source = from) => refs.tables.length > 0 && <div className="code-ref-side">
    <strong>{title}</strong>
    {refs.tables.map(ref => {
      const name = canonicalTableKey(ref.schema, ref.table);
      return <div key={name} className="code-ref-row">
        {link(name, undefined, source)}{ref.candidate && <span>{t("codeDb.candidate")}</span>}
        {ref.columns.length > 0 && <span className="code-ref-columns">{ref.columns.map(column => link(name, column, source))}</span>}
      </div>;
    })}
  </div>;
  return { link, side };
}
