import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAdaptation, type AdaptationScope } from "../../platform/local-adaptation";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type {
  CodeContentSearchOptions,
  CodeDefinitionPosition,
  CodeReviewPlatform,
  CodeSearchMatch,
} from "../../platform/code-review";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { Segmented } from "../Segmented";
import { CodeFileIcon } from "./CodeFileIcon";
import { appUiScale, revealListItem } from "../popup-layout";
import { usePopupPointerFocus } from "../use-popup-pointer-focus";
import { codeReviewKeys } from "./code-review-query-keys";
import { isCodeContextMenuKey, useCodeContextMenu } from "./use-code-context-menu";
import { parseGitHubUrl, type ParsedGitHubUrl } from "../github/github-url";

interface IndexedCandidate {
  path: string;
  lower: string;
  nameStart: number;
  nameLower: string;
}

interface RankedFileMatch {
  path: string;
  tier: number;
  tieBreaker: number;
  positions: number[];
}

function isWordBoundary(path: string, index: number) {
  if (index === 0) return true;
  const prev = path[index - 1];
  const curr = path[index];
  if (prev === "/" || prev === "-" || prev === "_" || prev === "." || prev === " ") return true;
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

function rangeIndices(start: number, length: number) {
  const result: number[] = [];
  for (let i = 0; i < length; i += 1) result.push(start + i);
  return result;
}

function scoreCandidate(candidate: IndexedCandidate, query: string): RankedFileMatch | null {
  const { path, nameLower, nameStart, lower } = candidate;
  if (nameLower === query) {
    return { path, tier: 0, tieBreaker: 0, positions: rangeIndices(nameStart, query.length) };
  }
  if (nameLower.startsWith(query)) {
    return { path, tier: 1, tieBreaker: nameLower.length, positions: rangeIndices(nameStart, query.length) };
  }
  const nameIdx = nameLower.indexOf(query);
  if (nameIdx >= 0) {
    const abs = nameStart + nameIdx;
    const boundaryBonus = isWordBoundary(path, abs) ? 0 : 0.25;
    return { path, tier: 2, tieBreaker: boundaryBonus * 512 + nameIdx, positions: rangeIndices(abs, query.length) };
  }
  const pathIdx = lower.indexOf(query);
  if (pathIdx >= 0) {
    const boundaryBonus = isWordBoundary(path, pathIdx) ? 0 : 0.25;
    return { path, tier: 3, tieBreaker: boundaryBonus * 1024 + pathIdx, positions: rangeIndices(pathIdx, query.length) };
  }

  // Fuzzy subsequence matching preferring filename boundaries, camelCase initials, and consecutive runs.
  const matchSlice = (startOffset: number): { score: number; positions: number[] } | null => {
    const positions: number[] = [];
    let cursor = startOffset;
    let penalty = 0;
    let prevMatch = -2;
    for (const ch of query) {
      let best = -1;
      let searchFrom = cursor;
      while (searchFrom < lower.length) {
        const idx = lower.indexOf(ch, searchFrom);
        if (idx < 0) break;
        if (best < 0) best = idx;
        if (idx === prevMatch + 1 || isWordBoundary(path, idx)) {
          best = idx;
          break;
        }
        searchFrom = idx + 1;
      }
      if (best < 0) return null;
      if (best === prevMatch + 1) {
        penalty -= 0.4;
      } else if (isWordBoundary(path, best)) {
        penalty += 0.15;
      } else {
        penalty += 1.0 + (best - Math.max(cursor, 0)) * 0.02;
      }
      positions.push(best);
      prevMatch = best;
      cursor = best + 1;
    }
    return { score: penalty + path.length * 0.002, positions };
  };

  const inFilename = matchSlice(nameStart);
  if (inFilename) {
    return { path, tier: 4, tieBreaker: Math.max(0, inFilename.score), positions: inFilename.positions };
  }
  const inPath = matchSlice(0);
  if (inPath) {
    return { path, tier: 5, tieBreaker: Math.max(0, inPath.score), positions: inPath.positions };
  }
  return null;
}

function topFileMatches(
  candidates: readonly IndexedCandidate[],
  needle: string,
  limit: number,
  scores: ReadonlyMap<string, number>,
  workingSetScores?: ReadonlyMap<string, number>,
): RankedFileMatch[] {
  if (!needle) {
    if (!workingSetScores?.size) {
      return candidates.slice(0, limit).map((item) => ({ path: item.path, tier: 0, tieBreaker: 0, positions: [] }));
    }
    return candidates
      .map((item, index) => ({
        path: item.path,
        tier: 0,
        tieBreaker: index,
        positions: [] as number[],
        workingScore: workingSetScores.get(item.path) ?? 0,
      }))
      .sort((a, b) => b.workingScore - a.workingScore || a.tieBreaker - b.tieBreaker)
      .slice(0, limit)
      .map(({ path, tier, tieBreaker, positions }) => ({ path, tier, tieBreaker, positions }));
  }
  const top: RankedFileMatch[] = [];
  const compare = (a: RankedFileMatch, b: RankedFileMatch) =>
    a.tier - b.tier
    || a.tieBreaker - b.tieBreaker
    || (workingSetScores?.get(b.path) ?? 0) - (workingSetScores?.get(a.path) ?? 0)
    || (scores.get(b.path) ?? 0) - (scores.get(a.path) ?? 0)
    || a.path.localeCompare(b.path);
  let worstIndex = -1;
  for (const candidate of candidates) {
    const hit = scoreCandidate(candidate, needle);
    if (!hit) continue;
    if (top.length < limit) {
      top.push(hit);
      if (top.length < limit) continue;
    } else if (compare(hit, top[worstIndex]) < 0) {
      top[worstIndex] = hit;
    } else {
      continue;
    }
    worstIndex = 0;
    for (let i = 1; i < top.length; i += 1) {
      if (compare(top[worstIndex], top[i]) < 0) worstIndex = i;
    }
  }
  return top.sort(compare);
}

function HighlightedCharacters({ text, offset = 0, positions }: { text: string; offset?: number; positions: readonly number[] }) {
  if (!positions.length) return <>{text}</>;
  const local = positions.filter((pos) => pos >= offset && pos < offset + text.length).map((pos) => pos - offset);
  if (!local.length) return <>{text}</>;
  const spans: { start: number; end: number; mark: boolean }[] = [];
  let cursor = 0;
  let i = 0;
  while (i < local.length) {
    const start = local[i];
    let end = start + 1;
    while (i + 1 < local.length && local[i + 1] === end) {
      i += 1;
      end += 1;
    }
    if (start > cursor) spans.push({ start: cursor, end: start, mark: false });
    spans.push({ start, end, mark: true });
    cursor = end;
    i += 1;
  }
  if (cursor < text.length) spans.push({ start: cursor, end: text.length, mark: false });
  return <>
    {spans.map((span) => span.mark
      ? <mark key={span.start}>{text.slice(span.start, span.end)}</mark>
      : <Fragment key={span.start}>{text.slice(span.start, span.end)}</Fragment>)}
  </>;
}

function renderSearchSnippet(match: CodeSearchMatch, inPopup: boolean) {
  if (!inPopup && match.preview && match.ranges && match.ranges.length > 0) {
    const chars = Array.from(match.preview);
    const parts: { key: number; text: string; mark: boolean }[] = [];
    let cursor = 0;
    for (const [start, end] of match.ranges) {
      const clampedStart = Math.max(cursor, Math.min(start, chars.length));
      const clampedEnd = Math.max(clampedStart, Math.min(end, chars.length));
      if (clampedStart > cursor) {
        parts.push({ key: cursor, text: chars.slice(cursor, clampedStart).join(""), mark: false });
      }
      if (clampedEnd > clampedStart) {
        parts.push({ key: clampedStart, text: chars.slice(clampedStart, clampedEnd).join(""), mark: true });
      }
      cursor = clampedEnd;
    }
    if (cursor < chars.length) {
      parts.push({ key: cursor, text: chars.slice(cursor).join(""), mark: false });
    }
    return <>
      {parts.map((part) => part.mark
        ? <mark key={part.key}>{part.text}</mark>
        : <Fragment key={part.key}>{part.text}</Fragment>)}
    </>;
  }
  return <>{inPopup ? match.before : match.before.trimStart()}<mark>{match.matched}</mark>{match.after}</>;
}

function splitFilePath(path: string) {
  const slash = path.lastIndexOf("/");
  if (slash < 0) return { name: path, dir: "" };
  return { name: path.slice(slash + 1), dir: path.slice(0, slash) };
}

function hasCustomOptions(options: CodeContentSearchOptions) {
  return Boolean(
    options.caseSensitive
    || options.wholeWord
    || options.regex
    || options.include?.trim()
    || options.exclude?.trim(),
  );
}

function serializeSearchKey(query: string, options: CodeContentSearchOptions) {
  if (!hasCustomOptions(options)) return query;
  return JSON.stringify([
    query,
    Boolean(options.caseSensitive),
    Boolean(options.wholeWord),
    Boolean(options.regex),
    options.include?.trim() ?? "",
    options.exclude?.trim() ?? "",
  ]);
}

function mergeSortedFiles(
  existing: readonly { path: string; matches: CodeSearchMatch[] }[],
  incoming: readonly { path: string; matches: CodeSearchMatch[] }[],
) {
  if (!incoming.length) return [...existing];
  const byPath = new Map(existing.map((entry) => [entry.path, entry]));
  for (const file of incoming) byPath.set(file.path, file);
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function CodeContentSearch({ api, projectId, query, onQuery, inPopup = false, autoFocus = false, fieldRef, onHit, onRevealInFinder, searchVersion = 0, paused = false }: {
  api: CodeReviewPlatform;
  projectId: string;
  query: string;
  onQuery: (query: string) => void;
  inPopup?: boolean;
  autoFocus?: boolean;
  fieldRef?: RefObject<HTMLInputElement | null>;
  onHit: (path: string, match: CodeSearchMatch) => void;
  onRevealInFinder?: (path: string) => void;
  searchVersion?: number;
  paused?: boolean;
}) {
  const { t } = useI18n();
  const listId = useId();
  const filtersId = useId();
  const localField = useRef<HTMLInputElement>(null);
  const input = fieldRef ?? localField;
  const results = useRef<HTMLDivElement>(null);
  const navScrollRef = useRef(false);
  const streamRunIdRef = useRef(0);
  usePopupPointerFocus(true, input, results);
  const contextMenu = useCodeContextMenu();

  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [include, setInclude] = useState("");
  const [exclude, setExclude] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const [collapsedState, setCollapsedState] = useState<{ scope: string; paths: ReadonlySet<string> }>(
    () => ({ scope: "", paths: new Set() }),
  );
  const [refreshTick, setRefreshTick] = useState(0);

  const currentOptions = useMemo<CodeContentSearchOptions>(() => ({
    caseSensitive,
    wholeWord,
    regex,
    include: include.trim(),
    exclude: exclude.trim(),
  }), [caseSensitive, exclude, include, regex, wholeWord]);

  const currentKey = useMemo(() => serializeSearchKey(query, currentOptions), [currentOptions, query]);
  const [submitted, setSubmitted] = useState(() => ({ query, options: currentOptions, key: currentKey }));
  const [selectedHit, setSelectedHit] = useState(0);

  useEffect(() => {
    if (!query.trim() || currentKey === submitted.key) return;
    const textChanged = query !== submitted.query
      || include.trim() !== (submitted.options.include ?? "")
      || exclude.trim() !== (submitted.options.exclude ?? "");
    const delay = textChanged ? 200 : 0;
    const timer = window.setTimeout(() => {
      setSubmitted({ query, options: currentOptions, key: currentKey });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [currentKey, currentOptions, exclude, include, query, submitted.key, submitted.options.exclude, submitted.options.include, submitted.query]);

  const streamSearch = api.streamSearchContent;
  const queryScope = `${projectId}:${submitted.key}`;
  const runKey = `${queryScope}:${refreshTick}:${searchVersion}`;
  const [streamState, setStreamState] = useState<{
    runId: number;
    runKey: string;
    queryScope: string;
    files: { path: string; matches: CodeSearchMatch[] }[];
    done: boolean;
    limited: boolean;
    error: string | null;
  }>({ runId: 0, runKey: "", queryScope: "", files: [], done: false, limited: false, error: null });

  const isQuerySynced = Boolean(query.trim()) && submitted.key === currentKey;

  useEffect(() => {
    if (!streamSearch || !isQuerySynced || paused) return;
    let cancelled = false;
    const runId = streamRunIdRef.current + 1;
    streamRunIdRef.current = runId;
    const targetRunKey = runKey;
    const targetScope = queryScope;
    let sawBatch = false;
    void streamSearch(projectId, submitted.query, submitted.options, (event) => {
      if (cancelled) return;
      if (event.kind === "batch") {
        sawBatch = true;
        setStreamState((prev) => ({
          runId,
          runKey: targetRunKey,
          queryScope: targetScope,
          files: prev.runId === runId ? mergeSortedFiles(prev.files, event.files) : mergeSortedFiles([], event.files),
          done: false,
          limited: prev.runId === runId ? prev.limited : false,
          error: null,
        }));
      } else if (event.kind === "done") {
        setStreamState((prev) => ({
          runId,
          runKey: targetRunKey,
          queryScope: targetScope,
          files: prev.runId === runId ? prev.files : [],
          done: true,
          limited: event.limited,
          error: null,
        }));
      }
    }).then(() => {
      if (cancelled) return;
      setStreamState((prev) => (prev.runId === runId && prev.done
        ? prev
        : {
            runId,
            runKey: targetRunKey,
            queryScope: targetScope,
            files: prev.runId === runId ? prev.files : sawBatch ? prev.files : [],
            done: true,
            limited: prev.runId === runId ? prev.limited : false,
            error: null,
          }));
    }).catch((err: unknown) => {
      if (cancelled) return;
      const code = err instanceof Error ? err.message : String(err);
      if (code === "codeReviewSearchCancelled") return;
      setStreamState({
        runId,
        runKey: targetRunKey,
        queryScope: targetScope,
        files: [],
        done: true,
        limited: false,
        error: code,
      });
    });
    return () => { cancelled = true; };
  }, [isQuerySynced, paused, projectId, queryScope, runKey, streamSearch, submitted.options, submitted.query]);

  const content = useQuery({
    queryKey: [...codeReviewKeys.content(projectId, submitted.key), searchVersion] as const,
    queryFn: () => {
      if (!api.searchContent) return Promise.reject(new Error("Content search unavailable"));
      return hasCustomOptions(submitted.options)
        ? api.searchContent(projectId, submitted.query, submitted.options)
        : api.searchContent(projectId, submitted.query);
    },
    enabled: !streamSearch && isQuerySynced && !paused,
    placeholderData: (previous, prevQuery) =>
      prevQuery?.queryKey[2] === "content" && prevQuery.queryKey[3] === submitted.key ? previous : undefined,
    staleTime: Infinity,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const streamMatchesRun = streamState.runKey === runKey;
  const streamMatchesScope = streamState.queryScope === queryScope;
  const isSearching = !query.trim() || paused ? false
    : !isQuerySynced ? true
    : streamSearch ? (!streamMatchesRun || !streamState.done)
    : (content.isFetching || content.isPending);

  const searchError = !isQuerySynced ? null
    : streamSearch ? (streamMatchesRun ? streamState.error : null)
    : content.isError ? (content.error instanceof Error ? content.error.message : String(content.error)) : null;

  const contentFiles = useMemo(
    () => (!isQuerySynced ? []
      : streamSearch ? (streamMatchesRun || streamMatchesScope ? streamState.files : [])
      : content.data?.files ?? []),
    [content.data?.files, isQuerySynced, streamMatchesRun, streamMatchesScope, streamSearch, streamState.files],
  );

  const collapseScope = `${projectId}:${submitted.query}`;
  const collapsedFiles = useMemo(
    () => (collapsedState.scope === collapseScope ? collapsedState.paths : new Set<string>()),
    [collapseScope, collapsedState],
  );

  const { hits, hitIndex } = useMemo(() => {
    const flat = contentFiles.flatMap(({ path, matches }) =>
      collapsedFiles.has(path) ? [] : matches.map((match) => ({ path, match })));
    return { hits: flat, hitIndex: new Map(flat.map(({ match }, position) => [match, position])) };
  }, [collapsedFiles, contentFiles]);

  const totalLineCount = useMemo(
    () => contentFiles.reduce((sum, file) => sum + file.matches.length, 0),
    [contentFiles],
  );

  const activeHit = Math.min(selectedHit, hits.length - 1);

  useLayoutEffect(() => {
    if (!navScrollRef.current) return;
    navScrollRef.current = false;
    const list = results.current;
    if (activeHit >= 0) revealListItem(list, list?.querySelector("[aria-selected=true]"));
  }, [activeHit, inPopup]);

  const refreshContent = () => {
    if (!query.trim()) return;
    if (currentKey !== submitted.key) {
      setSubmitted({ query, options: currentOptions, key: currentKey });
      return;
    }
    if (streamSearch) setRefreshTick((tick) => tick + 1);
    else void content.refetch();
  };

  const openHit = (hit: number) => {
    setSelectedHit(hit);
    onHit(hits[hit].path, hits[hit].match);
  };

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && query.trim() && (currentKey !== submitted.key || Boolean(searchError))) {
      event.preventDefault();
      refreshContent();
      return;
    }
    if (!hits.length) return;
    if (onRevealInFinder && isCodeContextMenuKey(event)) {
      const { path } = hits[activeHit];
      contextMenu.showFinder(event, path, () => onRevealInFinder(path));
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        navScrollRef.current = true;
        setSelectedHit((activeHit + 1) % hits.length);
        break;
      case "ArrowUp":
        navScrollRef.current = true;
        setSelectedHit((activeHit + hits.length - 1) % hits.length);
        break;
      case "Enter": openHit(activeHit); break;
      default: return;
    }
    event.preventDefault();
  }

  const errorMessage = searchError === "codeReviewInvalidRegex" ? t("codeReview.search.invalidRegex")
    : searchError === "codeReviewInvalidGlob" ? t("codeReview.search.invalidGlob")
    : t("codeReview.contentFailed");

  const contentStatus = !query.trim() ? ""
    : searchError ? errorMessage
    : isSearching && totalLineCount === 0 ? t("codeReview.contentSearching")
    : totalLineCount ? t("codeReview.contentCount", {
      lines: t(totalLineCount === 1 ? "codeReview.contentSingleLine" : "codeReview.contentLines", { count: totalLineCount }),
      files: t(contentFiles.length === 1 ? "codeReview.contentSingleFile" : "codeReview.contentFiles", { count: contentFiles.length }),
    })
    : t("codeReview.contentEmpty");

  const limited = isQuerySynced && !isSearching && (streamSearch ? (streamMatchesRun && streamState.limited) : Boolean(content.data?.limited));
  const hasFilters = Boolean(include.trim() || exclude.trim());
  const filtersVisible = showFilters;
  const allCollapsed = contentFiles.length > 0 && contentFiles.every(({ path }) => collapsedFiles.has(path));

  const toggleFile = (path: string) => setCollapsedState((prev) => {
    const base = prev.scope === collapseScope ? prev.paths : new Set<string>();
    const next = new Set(base);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return { scope: collapseScope, paths: next };
  });

  const toggleAllCollapsed = () => setCollapsedState({
    scope: collapseScope,
    paths: allCollapsed ? new Set() : new Set(contentFiles.map(({ path }) => path)),
  });

  const refresh = <IconButton icon="refresh" className="code-review-tool" label={t("codeReview.refreshSearch")}
    onClick={refreshContent} disabled={!query.trim() || isSearching} aria-busy={isSearching || undefined} />;

  const optionToggles = <div className="code-search-toggles" role="group" aria-label={t("codeReview.search.options")}>
    <button type="button" className="code-search-toggle" aria-pressed={caseSensitive}
      aria-label={t("codeReview.search.matchCase")} title={t("codeReview.search.matchCase")}
      onClick={() => { setCaseSensitive((v) => !v); setSelectedHit(0); }}>Aa</button>
    <button type="button" className="code-search-toggle" aria-pressed={wholeWord}
      aria-label={t("codeReview.search.wholeWord")} title={t("codeReview.search.wholeWord")}
      onClick={() => { setWholeWord((v) => !v); setSelectedHit(0); }}>ab</button>
    <button type="button" className="code-search-toggle" aria-pressed={regex}
      aria-label={t("codeReview.search.useRegex")} title={t("codeReview.search.useRegex")}
      onClick={() => { setRegex((v) => !v); setSelectedHit(0); }}>.*</button>
  </div>;

  const body = <>
    <div className="code-quick-open-field">
      <ActionIcon name="search" />
      <input ref={input} data-modal-focus={autoFocus || undefined} data-code-content-field role="combobox"
        aria-expanded={hits.length > 0} aria-autocomplete="list" aria-controls={listId}
        aria-activedescendant={activeHit < 0 ? undefined : `${listId}-${activeHit}`}
        aria-invalid={searchError === "codeReviewInvalidRegex" || undefined}
        maxLength={256} aria-label={t("codeReview.projectContent")} placeholder={t("codeReview.contentPlaceholder")} value={query}
        onChange={(event) => { onQuery(event.target.value); setSelectedHit(0); }} onKeyDown={navigate} />
      {inPopup && optionToggles}
      {inPopup ? refresh : <div role="group" aria-label={t("codeReview.panelActions", { name: t("codeReview.searchResults") })}>{refresh}</div>}
    </div>
    {!inPopup && <div className="code-search-toolbar">
      {optionToggles}
      <div className="code-search-toolbar-actions">
        <IconButton icon="sliders" className="code-review-tool" label={t("codeReview.search.toggleFilters")}
          aria-expanded={filtersVisible} aria-controls={filtersId} data-active={hasFilters || undefined}
          onClick={() => setShowFilters((v) => !v)} />
        {contentFiles.length > 0 && <IconButton icon={allCollapsed ? "expand" : "collapse"} className="code-review-tool"
          label={t(allCollapsed ? "codeReview.search.expandAll" : "codeReview.search.collapseAll")}
          onClick={toggleAllCollapsed} />}
      </div>
    </div>}
    {!inPopup && filtersVisible && <div id={filtersId} className="code-search-filters">
      <input type="text" value={include} aria-invalid={searchError === "codeReviewInvalidGlob" || undefined}
        onChange={(event) => { setInclude(event.target.value); setSelectedHit(0); }}
        onKeyDown={(event) => { if (!event.nativeEvent.isComposing && event.key === "Enter") refreshContent(); }}
        placeholder={t("codeReview.search.includePlaceholder")} aria-label={t("codeReview.search.includePlaceholder")} />
      <input type="text" value={exclude} aria-invalid={searchError === "codeReviewInvalidGlob" || undefined}
        onChange={(event) => { setExclude(event.target.value); setSelectedHit(0); }}
        onKeyDown={(event) => { if (!event.nativeEvent.isComposing && event.key === "Enter") refreshContent(); }}
        placeholder={t("codeReview.search.excludePlaceholder")} aria-label={t("codeReview.search.excludePlaceholder")} />
    </div>}
    <div ref={results} id={listId} className="code-content-results" role="listbox" aria-label={t("codeReview.projectContent")}>
      {contentFiles.map(({ path, matches }) => {
        const isCollapsed = collapsedFiles.has(path);
        const { name, dir } = splitFilePath(path);
        return <div key={path} role="group" aria-label={path} className="code-content-group"
          onContextMenu={onRevealInFinder ? (event) => contextMenu.showFinder(event, path, () => onRevealInFinder(path)) : undefined}>
          <button type="button" className="code-content-path" title={path} aria-expanded={!isCollapsed}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => toggleFile(path)}>
            <ActionIcon name={isCollapsed ? "chevronRight" : "chevronDown"} className="code-content-chevron" />
            <CodeFileIcon path={path} />
            <strong className="code-content-filename">{name}</strong>
            {dir && <span className="code-content-dir">{dir}</span>}
            <span className="code-content-badge">{matches.length}</span>
          </button>
          {!isCollapsed && matches.map((match) => {
            const hit = hitIndex.get(match);
            if (hit === undefined) return null;
            return <div key={`${match.line}:${match.character}`} id={`${listId}-${hit}`} role="option"
              aria-selected={hit === activeHit} className="code-content-result"
              onMouseDown={(event) => event.preventDefault()} onClick={() => openHit(hit)}>
              <span className="code-content-line">{match.line + 1}</span>
              <code title={inPopup ? undefined : match.before + match.matched + match.after}>
                {renderSearchSnippet(match, inPopup)}
              </code>
            </div>;
          })}
        </div>;
      })}
    </div>
    <div className="code-quick-open-status" role={searchError ? "alert" : "status"} data-error={Boolean(searchError) || undefined} hidden={!contentStatus}>
      {contentStatus}
      {limited && <div title={t("codeReview.contentLimited")}>{t(inPopup ? "codeReview.contentLimited" : "codeReview.contentPartial")}</div>}
    </div>
    {contextMenu.surface}
  </>;
  return inPopup ? body : <div className="code-content-pane">{body}</div>;
}

export function CodeQuickOpen({ api, projectId, repoKey, visible, initialMode = "files", openRequestId = 0, anchor, contentQuery, onContentQuery, recent, untracked, unavailable, workingSetScores, onOpen, onHit, onFind, onDismiss, onRevealInFinder, onOpenGitHubUrl, searchVersion = 0 }: {
  api: CodeReviewPlatform;
  projectId: string;
  repoKey?: string;
  visible: boolean;
  initialMode?: "files" | "content";
  openRequestId?: number;
  anchor?: RefObject<HTMLButtonElement | null>;
  contentQuery: string;
  onContentQuery: (query: string) => void;
  recent: readonly string[];
  untracked: readonly string[];
  unavailable: ReadonlySet<string>;
  workingSetScores?: ReadonlyMap<string, number>;
  onOpen: (path: string, position?: CodeDefinitionPosition) => void;
  onHit: (path: string, match: CodeSearchMatch) => void;
  onFind?: () => void;
  onDismiss: () => void;
  onRevealInFinder?: (path: string) => void;
  onOpenGitHubUrl?: (ref: ParsedGitHubUrl) => void;
  searchVersion?: number;
}) {
  const { t } = useI18n();
  const listId = useId();
  const field = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const fileResults = useRef<HTMLUListElement>(null);
  const contextMenu = useCodeContextMenu();
  const canSearchContent = api.searchContent !== undefined || api.streamSearchContent !== undefined;
  const resolvedInitialMode: "files" | "content" =
    initialMode === "content" && canSearchContent ? "content" : "files";
  const [modeSelection, setModeSelection] = useState<{ requestId: number; mode: "files" | "content" }>({
    requestId: openRequestId,
    mode: resolvedInitialMode,
  });
  const mode = modeSelection.requestId === openRequestId ? modeSelection.mode : resolvedInitialMode;
  const setMode = (nextMode: "files" | "content") =>
    setModeSelection({ requestId: openRequestId, mode: nextMode });
  const [fileQuery, setFileQuery] = useState("");
  const [selectedFile, setSelectedFile] = useState(0);
  const searchingContent = mode === "content";
  usePopupPointerFocus(visible && !searchingContent, field, fileResults);

  useLayoutEffect(() => {
    if (!visible) return;
    field.current?.focus({ preventScroll: true });
    if (searchingContent && field.current?.value) {
      field.current.select();
    }
  }, [mode, openRequestId, searchingContent, visible]);

  useLayoutEffect(() => {
    const panel = popup.current;
    const overlay = panel?.parentElement;
    const trigger = anchor?.current;
    if (!visible || !panel || !overlay || !trigger) return;
    const update = () => {
      const rect = trigger.getBoundingClientRect();
      const viewport = overlay.getBoundingClientRect();
      const scale = appUiScale();
      const viewportWidth = viewport.width / scale;
      const gutter = 12;
      if (viewportWidth <= gutter * 2) return;
      const width = Math.min(Math.max(rect.width / scale, 480), 720, viewportWidth - gutter * 2);
      const left = Math.max(gutter, Math.min((rect.left - viewport.left) / scale, viewportWidth - width - gutter));
      panel.style.setProperty("--code-quick-open-top", `${Math.max(4, (rect.top - viewport.top) / scale - 7)}px`);
      panel.style.setProperty("--code-quick-open-width", `${width}px`);
      panel.style.setProperty("--code-quick-open-left", `${left}px`);
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(overlay);
    observer?.observe(trigger);
    const topbar = trigger.closest("header");
    if (topbar) observer?.observe(topbar);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [anchor, visible]);

  const index = useQuery({
    queryKey: codeReviewKeys.paths(projectId),
    queryFn: () => api.paths?.(projectId) ?? Promise.resolve({ paths: [], limited: false }),
    staleTime: 30_000,
    enabled: visible && !searchingContent,
    retry: false,
  });

  const input = fileQuery.trim();
  const target = /^(.*?):([1-9]\d{0,8})(?::([1-9]\d{0,8}))?$/.exec(input);
  const needle = (target?.[1] ?? input).toLowerCase();

  const indexedPaths = index.data?.paths;
  const candidates = useMemo<IndexedCandidate[]>(() => {
    if (!visible || searchingContent) return [];
    const seen = new Set<string>();
    const list: IndexedCandidate[] = [];
    const append = (paths: readonly string[]) => {
      for (const path of paths) {
        if (seen.has(path) || unavailable.has(path)) continue;
        seen.add(path);
        const lower = path.toLowerCase();
        const slash = lower.lastIndexOf("/");
        const nameStart = slash >= 0 ? slash + 1 : 0;
        list.push({ path, lower, nameStart, nameLower: lower.slice(nameStart) });
      }
    };
    append(recent);
    append(untracked);
    if (indexedPaths) append(indexedPaths);
    return list;
  }, [indexedPaths, recent, searchingContent, unavailable, untracked, visible]);

  const scope: AdaptationScope | undefined = repoKey ? { type: "repository", repoKey } : undefined;
  const { scores } = useAdaptation(scope, "file", undefined, visible && !searchingContent);
  const githubUrl = useMemo(
    () => (onOpenGitHubUrl ? parseGitHubUrl(fileQuery.trim()) : null),
    [onOpenGitHubUrl, fileQuery],
  );
  const matches = useMemo(
    () => topFileMatches(candidates, needle, 40, scores, workingSetScores),
    [candidates, needle, scores, workingSetScores],
  );
  const githubRowOffset = githubUrl ? 1 : 0;
  const totalRows = matches.length + githubRowOffset;
  const activeRow = totalRows > 0 ? Math.min(selectedFile, totalRows - 1) : -1;
  const activeFile = activeRow - githubRowOffset;
  const fileListId = `${listId}-files`;

  useLayoutEffect(() => {
    const list = fileResults.current;
    if (visible && !searchingContent && activeRow >= 0) revealListItem(list, list?.children[activeRow]);
  }, [activeRow, matches, searchingContent, visible]);

  const closePopup = () => {
    contextMenu.close();
    setFileQuery("");
    setSelectedFile(0);
    onDismiss();
  };

  const open = (path: string) => {
    onOpen(path, target ? { line: Number(target[2]) - 1, character: Number(target[3] ?? 1) - 1 } : undefined);
    closePopup();
  };

  const openGitHub = () => {
    if (!githubUrl || !onOpenGitHubUrl) return;
    const ref = githubUrl;
    closePopup();
    onOpenGitHubUrl(ref);
  };

  function navigateFiles(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || totalRows === 0) return;
    if (onRevealInFinder && isCodeContextMenuKey(event)) {
      if (activeFile < 0) return;
      const { path } = matches[activeFile];
      contextMenu.showFinder(event, path, () => onRevealInFinder(path));
      return;
    }
    switch (event.key) {
      case "ArrowDown": setSelectedFile((activeRow + 1) % totalRows); break;
      case "ArrowUp": setSelectedFile((activeRow + totalRows - 1) % totalRows); break;
      case "Enter":
        if (githubUrl && activeRow === 0) {
          openGitHub();
        } else if (activeFile >= 0 && matches[activeFile]) {
          open(matches[activeFile].path);
        }
        break;
      default: return;
    }
    event.preventDefault();
  }

  if (!visible) return null;
  return <ModalSurface label={t("codeReview.quickOpen")} onDismiss={closePopup}>
    <div className="code-quick-open-overlay" onClick={(event) => { if (event.target === event.currentTarget) closePopup(); }}>
      <div ref={popup} className="code-quick-open ds-surface" data-code-quick-open-modal="true">
        {searchingContent ? <>
          {(api.searchContent || api.streamSearchContent) && <Segmented className="code-quick-open-scope" label={t("codeReview.searchScope")} value={mode}
            options={[{ value: "files", label: t("codeReview.searchFilesScope") }, { value: "content", label: t("codeReview.projectContent") }]}
            onChange={setMode} />}
          <CodeContentSearch api={api} projectId={projectId} query={contentQuery} onQuery={onContentQuery}
            searchVersion={searchVersion}
            inPopup autoFocus fieldRef={field} onRevealInFinder={onRevealInFinder} onHit={(path, match) => { onHit(path, match); closePopup(); }} />
        </> : <>
          <div className="code-quick-open-field">
            <ActionIcon name="search" />
            <input ref={field} data-modal-focus role="combobox" aria-expanded={totalRows > 0} aria-autocomplete="list" aria-controls={fileListId}
              aria-activedescendant={activeRow < 0 ? undefined : (githubUrl && activeRow === 0 ? `${fileListId}-github` : `${fileListId}-${activeRow}`)}
              aria-label={t("codeReview.quickOpen")} placeholder={t("codeReview.quickOpenPlaceholder")} value={fileQuery}
              onChange={(event) => { setFileQuery(event.target.value); setSelectedFile(0); }} onKeyDown={navigateFiles} />
            {onFind && <Button size="small" onClick={() => { closePopup(); onFind(); }}>{t("codeReview.menu.findInFile")}</Button>}
          </div>
          {(api.searchContent || api.streamSearchContent) && <Segmented className="code-quick-open-scope" label={t("codeReview.searchScope")} value={mode}
            options={[{ value: "files", label: t("codeReview.searchFilesScope") }, { value: "content", label: t("codeReview.projectContent") }]}
            onChange={setMode} />}
          <ul ref={fileResults} id={fileListId} role="listbox" aria-label={t("codeReview.searchFilesScope")}>
            {githubUrl && onOpenGitHubUrl ? (
              <li
                key={`github:${githubUrl.url}`}
                id={`${fileListId}-github`}
                role="option"
                aria-selected={activeRow === 0}
                onMouseDown={(event) => event.preventDefault()}
                onClick={openGitHub}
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
                <span>{githubUrl.url}</span>
              </li>
            ) : null}
            {matches.map(({ path, positions }, position) => {
              const rowIndex = position + githubRowOffset;
              const slash = path.lastIndexOf("/");
              const nameStart = slash >= 0 ? slash + 1 : 0;
              const name = path.slice(nameStart);
              return <li key={path} id={`${fileListId}-${rowIndex}`} role="option" aria-selected={rowIndex === activeRow}
                tabIndex={onRevealInFinder ? -1 : undefined}
                onContextMenu={onRevealInFinder ? (event) => contextMenu.showFinder(event, path, () => onRevealInFinder(path)) : undefined}
                onMouseDown={(event) => event.preventDefault()} onClick={() => open(path)}>
                <CodeFileIcon path={path} />
                <strong><HighlightedCharacters text={name} offset={nameStart} positions={positions} /></strong>
                <span><HighlightedCharacters text={path} offset={0} positions={positions} /></span>
              </li>;
            })}
          </ul>
          <div className="code-quick-open-status" role="status">
            {index.isError ? t("codeReview.quickOpenUnavailable")
              : index.isPending ? t("navigation.loadingWorkspace")
              : totalRows === 0 ? t("codeReview.quickOpenEmpty")
              : index.data.limited ? t("codeReview.limited") : t("codeReview.quickOpenHint")}
          </div>
        </>}
      </div>
    </div>
    {contextMenu.surface}
  </ModalSurface>;
}
