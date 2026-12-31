import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { databaseAdaptation, forgetAdaptation, recordAdaptation, useAdaptation } from "../platform/local-adaptation";
import { useSemanticRecall } from "../platform/local-semantic";
import { forgetWorkingTable, useWorkingSetTables } from "../platform/working-set";
import { normalizeSearchText, objectId, objectLabel } from "../graph/snapshot-search-index";
import { useAliasesFor, type PersonalAlias, type SavePersonalAlias } from "../platform/search-aliases";
import type { DatabaseSnapshot, TableDefinition } from "../platform";
import { searchSchema, type SchemaSearchResult, type SearchContext } from "../graph/schema-search";
import type { Translate } from "../i18n";
import { ActionIcon } from "./ActionIcon";
import { isKeyboardComposing } from "./keyboard-composition";
import { SchemaObjectMenu } from "./SchemaObjectMenu";
import { useSchemaSearch, type SchemaSearchStore } from "./schema-search-store";
import { revealListItem } from "./popup-layout";
import { usePopupPointerFocus } from "./use-popup-pointer-focus";
import { parseGitHubUrl, type ParsedGitHubUrl } from "./github/github-url";

export interface GlobalSearchProps {
  store: SchemaSearchStore;
  inputRef: RefObject<HTMLInputElement | null>;
  snapshot: DatabaseSnapshot | undefined;
  context: SearchContext;
  showActions: boolean;
  canOpenInQuery: boolean;
  t: Translate;
  onLocate: (result: SchemaSearchResult) => void;
  onPreviewTable?: (result: SchemaSearchResult) => void;
  onShowRelated: (table: TableDefinition) => void;
  onOpenInQuery: (result: SchemaSearchResult) => void;
  onSaveAlias?: (input: SavePersonalAlias) => Promise<PersonalAlias>;
  onUndoAlias?: (sourceId: string, key: string) => Promise<void>;
  onChooseAliasTable?: (term: string) => void;
  onOpenGitHubUrl?: (ref: ParsedGitHubUrl) => void;
}

function preferredAlias(aliases: readonly PersonalAlias[], needle: string) {
  if (!needle) return undefined;
  const enabled = aliases.filter((record) => record.enabled);
  return (
    enabled.find((record) => record.normalizedAlias === needle)
    ?? enabled.find((record) => record.normalizedAlias.startsWith(needle))
    ?? enabled.find((record) => record.normalizedAlias.includes(needle))
  )?.normalizedAlias;
}

function formatAssetMatch(assetMatch: NonNullable<SchemaSearchResult["assetMatch"]>, t: Translate) {
  const value0 = assetMatch.kind === "code" && assetMatch.symbol
    ? `${assetMatch.label} · ${assetMatch.symbol}`
    : assetMatch.label;
  return t(
    assetMatch.kind === "savedQuery"
      ? "navigation.searchAssetMatch.savedQuery"
      : "navigation.searchAssetMatch.code",
    { value0 },
  );
}

/** Toolbar schema search; owns its keystroke state so typing does not re-render the workspace. */
export function GlobalSearch({ store, inputRef, snapshot, context, showActions, canOpenInQuery, t, onLocate, onPreviewTable, onShowRelated, onOpenInQuery, onSaveAlias, onUndoAlias, onChooseAliasTable, onOpenGitHubUrl }: GlobalSearchProps) {
  const query = useSchemaSearch(store, (state) => state.query);
  const open = useSchemaSearch(store, (state) => state.open);
  const { setQuery, setOpen } = store.getState();
  const searchListId = useId();
  const openTableResult = onPreviewTable ?? onLocate;
  const panel = useRef<HTMLDivElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const pointerSelection = useRef(false);
  const focusedAction = useRef<Element | null>(null);
  const [activeRow, setActiveRow] = useState<{ snapshot: DatabaseSnapshot | undefined; query: string; id: string }>();
  const [rowMenu, setRowMenu] = useState<{ snapshot: DatabaseSnapshot; result: SchemaSearchResult; x: number; y: number; remove: boolean }>();
  const [saved, setSaved] = useState<{ snapshot: DatabaseSnapshot; record: PersonalAlias }>();
  const [error, setError] = useState<{ snapshot: DatabaseSnapshot; message: string }>();
  const [busy, setBusy] = useState(false);
  const opening = useRef(0);
  const aliases = useAliasesFor(snapshot?.sourceId, Boolean(onSaveAlias));
  const needle = normalizeSearchText(query);
  function close() {
    opening.current += 1;
    focusedAction.current = null;
    setSaved(undefined);
    setError(undefined);
    setRowMenu(undefined);
    setActiveRow(undefined);
    setOpen(false);
  }
  const scope = databaseAdaptation(snapshot?.sourceId);
  const { enabled, scores } = useAdaptation(scope, "table");
  const contextWorkingSet = useWorkingSetTables(
    snapshot?.sourceId,
    undefined,
    undefined,
    context.workingSetScores !== undefined ? false : undefined,
  );
  const workingSetScores = context.workingSetScores ?? contextWorkingSet;
  const scoredAlias = preferredAlias(aliases, needle);
  const { scores: aliasScores } = useAdaptation(scope, "aliasChoice", scoredAlias, Boolean(scoredAlias));
  const baseSearchContext = useMemo<SearchContext>(() => ({
    ...context,
    aliases,
    tableScores: scores,
    workingSetScores,
    aliasScores,
    scoredAlias: preferredAlias(aliases, normalizeSearchText(query)),
  }), [aliasScores, aliases, context, query, scores, workingSetScores]);
  const baseSearchResults = useMemo(
    () => searchSchema(snapshot, query, 10, baseSearchContext),
    [baseSearchContext, query, snapshot],
  );
  const shouldQuerySemantic = Boolean(
    open
    && snapshot
    && query.trim().length >= 2
    && baseSearchResults.length < 10
    && context.semanticHits === undefined,
  );
  const recalledSemanticHits = useSemanticRecall(
    snapshot?.sourceId,
    snapshot?.id,
    query,
    shouldQuerySemantic,
    10,
  );
  const semanticHits = context.semanticHits ?? recalledSemanticHits;
  const schemaSearchResults = useMemo(
    () => (context.semanticHits === undefined && semanticHits.length
      ? searchSchema(snapshot, query, 10, { ...baseSearchContext, semanticHits })
      : baseSearchResults),
    [baseSearchContext, baseSearchResults, context.semanticHits, query, semanticHits, snapshot],
  );
  const githubUrl = useMemo(() => (onOpenGitHubUrl ? parseGitHubUrl(query.trim()) : null), [onOpenGitHubUrl, query]);
  const hasSchemaQualifier = needle.includes(".");
  const hasNamePrefix = schemaSearchResults.some((result) => result.nameMatch
    && (normalizeSearchText(result.table.key.name).startsWith(needle)
      || (hasSchemaQualifier && normalizeSearchText(objectLabel(result.table.key)).startsWith(needle))));
  const aliasAllowed = Boolean(snapshot && onSaveAlias && needle && [...query.trim()].length <= 24 && !hasNamePrefix
    && !aliases.some((record) => record.enabled && record.normalizedAlias === needle));
  const showSearchResults = open && Boolean(githubUrl || (snapshot && (query.trim() || schemaSearchResults.length)));
  const frequent = !query.trim() && schemaSearchResults.length > 0;
  function openGitHubReference() {
    if (!githubUrl || !onOpenGitHubUrl) return;
    const ref = githubUrl;
    close();
    setQuery("");
    onOpenGitHubUrl(ref);
  }
  function choose(result: SchemaSearchResult, action: () => void) {
    if (enabled) {
      recordAdaptation(scope, "table", objectId(result.table.key));
      if (result.alias) recordAdaptation(scope, "aliasChoice", objectId(result.table.key), normalizeSearchText(result.alias));
    }
    action();
  }
  const activeSaved = saved?.snapshot === snapshot ? saved : undefined;
  const menu = open && rowMenu?.snapshot === snapshot ? rowMenu : undefined;

  function openRowMenu(result: SchemaSearchResult, x: number, y: number) {
    if (!snapshot || !(frequent && scope) && !aliasAllowed) return;
    setRowMenu({ snapshot, result, x, y, remove: frequent });
  }

  function select(result: SchemaSearchResult) {
    if (snapshot) setActiveRow({ snapshot, query, id: objectId(result.table.key) });
  }

  function captureFocusedAction() {
    const active = document.activeElement;
    focusedAction.current = active && active !== inputRef.current && panel.current?.contains(active) ? active : null;
  }

  async function remember(result: SchemaSearchResult) {
    if (!snapshot || !onSaveAlias || busy) return;
    select(result);
    captureFocusedAction();
    const openGeneration = opening.current;
    setError(undefined);
    setBusy(true);
    try {
      const record = await onSaveAlias({ sourceId: snapshot.sourceId, snapshotId: snapshot.id, alias: query, tableKey: objectId(result.table.key), enabled: true });
      if (opening.current === openGeneration) setSaved({ snapshot, record });
    } catch (reason) {
      if (opening.current === openGeneration) setError({ snapshot, message: String(reason) });
    } finally {
      setBusy(false);
    }
  }

  async function undo() {
    if (!activeSaved || !onUndoAlias || busy) return;
    captureFocusedAction();
    const openGeneration = opening.current;
    setError(undefined);
    setBusy(true);
    try {
      await onUndoAlias(activeSaved.snapshot.sourceId, activeSaved.record.recordKey);
      if (opening.current === openGeneration) setSaved(undefined);
    } catch (reason) {
      if (opening.current === openGeneration) setError({ snapshot: activeSaved.snapshot, message: String(reason) });
    } finally {
      setBusy(false);
    }
  }

  const pointerInResults = usePopupPointerFocus(showSearchResults, inputRef, panel);
  useLayoutEffect(() => {
    const element = focusedAction.current;
    if (!element) return;
    if (!element.isConnected) {
      focusedAction.current = null;
      if (showSearchResults) inputRef.current?.focus();
    } else if (!busy) {
      focusedAction.current = null;
    }
  }, [activeSaved, aliasAllowed, busy, inputRef, showSearchResults]);
  const hasGitHubOption = Boolean(githubUrl && onOpenGitHubUrl);
  const activeId = activeRow?.snapshot === snapshot && activeRow?.query === query ? activeRow.id : undefined;
  const GITHUB_OPTION_ID = "__github_url__";
  const githubOptionSelected = Boolean(
    hasGitHubOption && (activeId === undefined || activeId === GITHUB_OPTION_ID),
  );
  const rawSearchIndex = activeId && activeId !== GITHUB_OPTION_ID
    ? schemaSearchResults.findIndex((result) => objectId(result.table.key) === activeId)
    : -1;
  const searchIndex = rawSearchIndex >= 0 ? rawSearchIndex : 0;
  const selectedSearchResult = githubOptionSelected ? undefined : schemaSearchResults[searchIndex];
  const previewTarget = showSearchResults && onPreviewTable && selectedSearchResult
    ? objectLabel(selectedSearchResult.table.key) : undefined;
  const showTableActions = showActions && !frequent;
  const searchMatch = selectedSearchResult?.match;
  const hasOptions = hasGitHubOption || schemaSearchResults.length > 0;
  const totalOptions = (hasGitHubOption ? 1 : 0) + schemaSearchResults.length;
  const currentOptionIndex = githubOptionSelected
    ? 0
    : (hasGitHubOption ? searchIndex + 1 : searchIndex);
  const activeSearchOption = showSearchResults
    ? (githubOptionSelected
      ? `${searchListId}-github`
      : selectedSearchResult ? `${searchListId}-${searchIndex}` : undefined)
    : undefined;
  useLayoutEffect(() => {
    if (activeSearchOption && !pointerSelection.current) {
      revealListItem(results.current, document.getElementById(activeSearchOption));
    }
  }, [activeSearchOption, query]);

  function selectByCycleIndex(nextIndex: number) {
    if (hasGitHubOption && nextIndex === 0) {
      setActiveRow({ snapshot, query, id: GITHUB_OPTION_ID });
      return;
    }
    const schemaIdx = hasGitHubOption ? nextIndex - 1 : nextIndex;
    const target = schemaSearchResults[schemaIdx];
    if (target) select(target);
  }

  return (
    <div className="global-search" onBlur={(event) => {
      if (!menu && !pointerInResults.current && !event.currentTarget.contains(event.relatedTarget)) close();
    }} onKeyDown={(event) => {
      if (event.key !== "Escape" || !showSearchResults || event.target === inputRef.current) return;
      event.preventDefault();
      inputRef.current?.focus();
      close();
    }}>
      <ActionIcon name="search" />
      <input
        ref={inputRef}
        type="search"
        role="combobox"
        aria-label={t("navigation.searchSchema")}
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={showSearchResults && hasOptions}
        aria-controls={showSearchResults && hasOptions ? searchListId : undefined}
        aria-activedescendant={activeSearchOption}
        aria-describedby={previewTarget ? `${searchListId}-preview` : undefined}
        placeholder={t("navigation.searchTableFieldOrTerm")}
        value={query}
        onFocus={() => { pointerSelection.current = false; setRowMenu(undefined); if (!open) setActiveRow(undefined); setOpen(true); }}
        onChange={(event) => {
          opening.current += 1;
          pointerSelection.current = false;
          setSaved(undefined);
          setError(undefined);
          setRowMenu(undefined);
          setQuery(event.target.value);
          setActiveRow(undefined);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (isKeyboardComposing(event.nativeEvent)) return;
          if (event.key === "Escape") {
            if (!showSearchResults) return;
            event.preventDefault();
            close();
            setQuery("");
          } else if (event.key === "ArrowDown" && totalOptions > 0) {
            event.preventDefault();
            pointerSelection.current = false;
            selectByCycleIndex(showSearchResults ? (currentOptionIndex + 1) % totalOptions : 0);
            setOpen(true);
          } else if (event.key === "ArrowUp" && totalOptions > 0) {
            event.preventDefault();
            pointerSelection.current = false;
            selectByCycleIndex(showSearchResults ? (currentOptionIndex - 1 + totalOptions) % totalOptions : totalOptions - 1);
            setOpen(true);
          } else if (showSearchResults && selectedSearchResult && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
            const bounds = activeSearchOption ? document.getElementById(activeSearchOption)?.getBoundingClientRect() : undefined;
            if (!bounds) return;
            event.preventDefault();
            openRowMenu(selectedSearchResult, bounds.left, bounds.bottom);
          } else if (event.key === "Enter" && showSearchResults && githubOptionSelected) {
            event.preventDefault();
            openGitHubReference();
          } else if (event.key === "Enter" && showSearchResults && selectedSearchResult) {
            event.preventDefault();
            choose(selectedSearchResult, () => openTableResult(selectedSearchResult));
          }
        }}
        disabled={!snapshot && !onOpenGitHubUrl}
      />
      {showSearchResults ? <div ref={panel} className="global-search-panel ds-surface" data-preview={onPreviewTable ? "" : undefined}>
        {snapshot && !hasGitHubOption ? (
          <div className="global-search-scope">{frequent ? t("navigation.frequentTables") : t("navigation.searchInDatabase", { value0: snapshot.database.name })}</div>
        ) : null}
        <div
          ref={results}
          className="global-search-results"
          id={searchListId}
          role={hasOptions ? "listbox" : "status"}
          aria-label={t("navigation.schemaSearchResults")}
        >
          {githubUrl && onOpenGitHubUrl ? (
            <button
              type="button"
              role="option"
              id={`${searchListId}-github`}
              tabIndex={-1}
              aria-selected={githubOptionSelected}
              className="global-search-github-action"
              onPointerMove={() => {
                pointerSelection.current = true;
                setActiveRow({ snapshot, query, id: GITHUB_OPTION_ID });
              }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={openGitHubReference}
            >
              <ActionIcon name={githubUrl.kind === "pr" ? "pullRequest" : "issueOpen"} />
              <strong>
                {t("codeReview.tasks.globalOpenAction", {
                  kind: githubUrl.kind === "pr" ? "PR" : "Issue",
                  number: githubUrl.number,
                  owner: githubUrl.owner,
                  repo: githubUrl.repo,
                })}
              </strong>
            </button>
          ) : null}
          {snapshot && hasGitHubOption && schemaSearchResults.length > 0 ? (
            <div className="global-search-scope" role="presentation">{frequent ? t("navigation.frequentTables") : t("navigation.searchInDatabase", { value0: snapshot.database.name })}</div>
          ) : null}
          {snapshot && (!hasGitHubOption || schemaSearchResults.length > 0) ? (
            schemaSearchResults.length ? schemaSearchResults.map((result, index) => {
              const id = objectId(result.table.key);
              const label = objectLabel(result.table.key);
              const detail = result.alias ? t("searchAlias.match", { value0: result.alias })
                : result.assetMatch ? formatAssetMatch(result.assetMatch, t)
                : result.semanticMatch ? t("navigation.searchSemanticMatch")
                : undefined;
              const remembered = activeSaved?.record.tableKey === id;
              const canRemember = !githubOptionSelected && index === searchIndex && aliasAllowed;
              return <div key={id} className="global-search-row" role="presentation"
                onContextMenu={(frequent && scope) || aliasAllowed ? (event) => {
                  event.preventDefault();
                  openRowMenu(result, event.clientX, event.clientY);
                } : undefined}>
                <button type="button" role="option" id={`${searchListId}-${index}`} tabIndex={-1}
                  aria-selected={!githubOptionSelected && index === searchIndex}
                  title={onPreviewTable ? label : undefined}
                  onPointerMove={() => { pointerSelection.current = true; select(result); }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(result, () => openTableResult(result))}>
                  <strong>{result.table.key.name}</strong>{" "}
                  <span>{detail
                    ? onPreviewTable ? `${result.schema} · ${detail}` : detail
                    : [result.schema, result.matchingColumns.slice(0, 3).join(", ")].filter(Boolean).join(" · ")}</span>
                </button>
                {canRemember && !remembered && <button type="button" className="global-search-alias-action" disabled={busy}
                  title={t("searchAlias.rememberFor", { value0: label })} aria-label={t("searchAlias.rememberFor", { value0: label })}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => void remember(result)}>
                  <ActionIcon name="add" />
                </button>}
                {remembered && <div className="global-search-alias-confirmation" role="status">
                  <span>{t("searchAlias.rememberedFor", { value0: label })}</span>
                  <button type="button" disabled={busy} onMouseDown={(event) => event.preventDefault()} onClick={() => void undo()}>{t("searchAlias.undo")}</button>
                </div>}
              </div>;
            }) : <>
              <p>{t("navigation.noMatchingTablesOrFields")}</p>
              {aliasAllowed && onChooseAliasTable && <button type="button" className="global-search-empty-action"
                onMouseDown={(event) => event.preventDefault()} onClick={() => onChooseAliasTable(query.trim())}>
                {t("searchAlias.chooseTableFor", { value0: query.trim() })}
              </button>}
            </>
          ) : null}
        </div>
        {error?.snapshot === snapshot && error && <div className="global-search-context" role="alert"><p>{error.message}</p></div>}
        {selectedSearchResult ? <div className="global-search-context">
          {previewTarget && <div className="global-search-preview" id={`${searchListId}-preview`}>
            <strong title={previewTarget}>{previewTarget}</strong>{" "}
            <span>{t("navigation.searchPreviewTableHint")}</span>
          </div>}
          {!frequent && <p>{selectedSearchResult.alias ? t("searchAlias.match", { value0: selectedSearchResult.alias })
            : selectedSearchResult.assetMatch ? formatAssetMatch(selectedSearchResult.assetMatch, t)
            : selectedSearchResult.semanticMatch ? t("navigation.searchSemanticMatch")
            : searchMatch
              ? t(searchMatch.expanded ? "navigation.searchExpansionMatch" : "navigation.searchMetadataMatch", {
                value0: [t(`navigation.searchEvidence.${searchMatch.basis}`), searchMatch.column].filter(Boolean).join(" "),
                value1: searchMatch.terms.join(", "),
              })
              : t(selectedSearchResult.nameMatch ? "navigation.searchNameMatch" : "navigation.searchFieldMatch")}</p>}
          {(onPreviewTable || showTableActions) && <div className="global-search-actions">
            {onPreviewTable && <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => choose(selectedSearchResult, () => onLocate(selectedSearchResult))}>{t("navigation.locateInModel")}</button>}
            {showTableActions && <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => choose(selectedSearchResult, () => onShowRelated(selectedSearchResult.table))}>{t("navigation.showRelatedTables")}</button>}
            {showTableActions && canOpenInQuery
              ? <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => choose(selectedSearchResult, () => onOpenInQuery(selectedSearchResult))}>{t("navigation.useSearchResultInQuery")}</button> : null}
          </div>}
        </div> : null}
      </div> : null}
      {menu && <SchemaObjectMenu x={menu.x} y={menu.y} name={objectLabel(menu.result.table.key)}
        actions={[menu.remove ? { label: t("navigation.removeFrequentTable"), run: () => {
          const key = objectId(menu.result.table.key);
          forgetWorkingTable(snapshot?.sourceId, key);
          if (scope) void forgetAdaptation(scope, key).catch(() => undefined);
        } } : { label: t("searchAlias.rememberFor", { value0: objectLabel(menu.result.table.key) }), run: () => void remember(menu.result) }]}
        onClose={(restoreFocus) => {
          if (restoreFocus) {
            setRowMenu(undefined);
            inputRef.current?.focus();
          } else {
            close();
          }
        }} />}
    </div>
  );
}
