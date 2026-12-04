import { translateUiLabel } from "../../i18n/business-labels";
import { useI18n } from "../../i18n";
import { useMemo, useState } from "react";
import { databaseAdaptation, useAdaptation } from "../../platform/local-adaptation";
import { useWorkingSetTables } from "../../platform/working-set";
import { normalizeSearchText, objectId, snapshotSearchIndex } from "../../graph/snapshot-search-index";
import type { DatabaseSnapshot, RelationshipEndpoint } from "../../platform";

interface RelationshipTargetPickerProps {
  snapshot: DatabaseSnapshot;
  source: RelationshipEndpoint;
  workingSetScores?: ReadonlyMap<string, number>;
  onSelect: (target: RelationshipEndpoint) => void;
  onCancel: () => void;
}

export function RelationshipTargetPicker({ snapshot, source, workingSetScores, onSelect, onCancel }: RelationshipTargetPickerProps) {
  const { t: bt } = useI18n();
  const [query, setQuery] = useState("");
  const sourceColumn = snapshot.schemas.find((schema) => schema.name === source.schema)
    ?.tables.find((table) => table.key.name === source.table)
    ?.columns.find((column) => column.name === source.columns[0]);
  const origin = JSON.stringify([source.schema, source.table]);
  const { scores } = useAdaptation(databaseAdaptation(snapshot.sourceId), "cooccurrence", origin);
  const contextWorkingSetScores = useWorkingSetTables(
    snapshot.sourceId,
    undefined,
    undefined,
    workingSetScores !== undefined ? false : undefined,
  );
  const activeWorkingSetScores = workingSetScores ?? contextWorkingSetScores;
  const index = useMemo(() => snapshotSearchIndex(snapshot).tables.flatMap(({ id, table, qualified, columns }) =>
    columns.map(({ column, name }) => ({
      id, label: `${table.key.schema}.${table.key.name}.${column.name}`, lower: `${qualified.lower}.${name.lower}`,
      name: name.lower, tableName: normalizeSearchText(table.key.name), qualified: qualified.lower,
      formattedType: column.formattedType, typeName: column.typeName, typeSchema: column.typeSchema,
      endpoint: { schema: table.key.schema, table: table.key.name, columns: [column.name] } satisfies RelationshipEndpoint,
    }))), [snapshot]);
  const results = useMemo(() => {
    const normalized = normalizeSearchText(query);
    if (!normalized) return [];
    const best: typeof index[] = [[], [], []];
    const hasPersonalScores = scores.size > 0 || activeWorkingSetScores.size > 0;
    const compareCandidate = (a: typeof index[number], b: typeof index[number]) =>
      (activeWorkingSetScores.get(b.id) ?? 0) - (activeWorkingSetScores.get(a.id) ?? 0)
      || (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0);
    for (const candidate of index) {
      if (candidate.id === origin && candidate.endpoint.columns[0] === source.columns[0]) continue;
      const keys = [candidate.lower, candidate.name, candidate.tableName, candidate.qualified];
      const tier = keys.includes(normalized) ? 0
        : keys.some((key) => key.startsWith(normalized)) ? 1
          : candidate.lower.includes(normalized) ? 2 : -1;
      if (tier < 0) continue;
      const bucket = best[tier];
      if (!hasPersonalScores && bucket.length >= 10) continue;
      const at = bucket.findIndex((other) => compareCandidate(candidate, other) < 0);
      if (at >= 0) bucket.splice(at, 0, candidate);
      else bucket.push(candidate);
      if (bucket.length > 10) bucket.pop();
    }
    return best.flat().slice(0, 10);
  }, [activeWorkingSetScores, index, origin, query, scores, source.columns]);

  function compatible(result: typeof results[number]) {
    return sourceColumn?.typeName === result.typeName && sourceColumn.typeSchema === result.typeSchema;
  }

  return <div className="relationship-target-picker nodrag nopan">
    <header><div><strong>{bt("business.selectTargetField")}</strong><span>{source.schema}.{source.table}.{source.columns[0]}</span></div><button type="button" onClick={onCancel}>{bt("business.cancel")}</button></header>
    <input aria-label={bt("business.searchTargetField")} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={bt("business.searchSchemaTableOrField")} autoFocus />
    {query.trim() ? <div role="listbox" aria-label={bt("business.targetFields")}>{results.length ? results.map((result) => <button type="button" role="option" aria-selected="false" data-compatible={compatible(result) || undefined} key={`${objectId({ kind: "table", schema: result.endpoint.schema, name: result.endpoint.table })}:${result.endpoint.columns[0]}`} onClick={() => onSelect(result.endpoint)}><span>{result.label}</span><small>{result.formattedType} · {compatible(result) ? translateUiLabel("compatible", bt) : bt("business.typeDiffers")}</small></button>) : <p>{bt("business.noMatchingFields")}</p>}</div> : <p>{bt("business.clickAFieldOnTheCanvasOrSearchAbove")}</p>}
  </div>;
}
