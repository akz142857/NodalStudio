import { translateUiLabel } from "../../i18n/business-labels";
import { useI18n } from "../../i18n";
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { databaseAdaptation, useAdaptation } from "../../platform/local-adaptation";
import { useWorkingSetTables } from "../../platform/working-set";
import { normalizeSearchText, snapshotSearchIndex } from "../../graph/snapshot-search-index";
import type { DatabaseSnapshot, RelationshipEndpoint } from "../../platform";
import { revealListItem } from "../popup-layout";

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
  const [activeKey, setActiveKey] = useState<string>();
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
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
      id, key: JSON.stringify([id, column.name]),
      label: `${table.key.schema}.${table.key.name}.${column.name}`, lower: `${qualified.lower}.${name.lower}`,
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
  const activeIndex = results.findIndex((result) => result.key === activeKey);
  const activeOptionId = activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined;
  useLayoutEffect(() => {
    if (activeIndex >= 0) revealListItem(listRef.current, listRef.current?.children[activeIndex]);
  }, [activeIndex, results]);

  function handleSearchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (!results.length || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? (activeIndex + 1) % results.length
        : activeIndex <= 0 ? results.length - 1 : activeIndex - 1;
      setActiveKey(results[next].key);
    } else if (event.key === "Enter") {
      event.preventDefault();
      onSelect(results[Math.max(0, activeIndex)].endpoint);
    }
  }

  function compatible(result: typeof results[number]) {
    return sourceColumn?.typeName === result.typeName && sourceColumn.typeSchema === result.typeSchema;
  }

  return <div className="relationship-target-picker nodrag nopan">
    <header><div><strong>{bt("business.selectTargetField")}</strong><span>{source.schema}.{source.table}.{source.columns[0]}</span></div><button type="button" onClick={onCancel}>{bt("business.cancel")}</button></header>
    <input role="combobox" aria-label={bt("business.searchTargetField")} aria-autocomplete="list"
      aria-expanded={results.length > 0} aria-controls={listId} aria-activedescendant={activeOptionId}
      value={query} onChange={(event) => { setQuery(event.target.value); setActiveKey(undefined); }}
      onKeyDown={handleSearchKey} placeholder={bt("business.searchSchemaTableOrField")} autoFocus />
    <div id={listId} ref={listRef} role="listbox" aria-label={bt("business.targetFields")} hidden={!results.length}>
      {results.map((result, resultIndex) => {
        const isCompatible = compatible(result);
        return <button type="button" role="option" id={`${listId}-${resultIndex}`} tabIndex={-1}
          aria-selected={resultIndex === activeIndex} data-compatible={isCompatible || undefined}
          key={result.key} onClick={() => onSelect(result.endpoint)}>
          <span>{result.label}</span><small>{result.formattedType} · {isCompatible ? translateUiLabel("compatible", bt) : bt("business.typeDiffers")}</small>
        </button>;
      })}
    </div>
    {!results.length ? <p role="status">{query.trim() ? bt("business.noMatchingFields") : bt("business.clickAFieldOnTheCanvasOrSearchAbove")}</p> : null}
  </div>;
}
