import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { CodeReviewGit } from "../../platform/code-review";
import type {
  BlastRadiusNode,
  CodeGraphPlatform,
  ContextCensusResult,
  CrossLayerBlastRadiusResult,
  GraphFreshness,
} from "../../platform/code-graph";
import { CodeDatabaseContext } from "./code-database-session";
import { CodeReferenceLinks, type ReferenceOrigin } from "./CodeReferenceLinks";
import "./CodeBlastRadiusSection.css";

export interface CodeReviewCrossLayerImpactProps {
  codeGraph?: CodeGraphPlatform;
  projectId?: string | null;
  git?: CodeReviewGit | null;
  worktreeRevision?: string;
  referenceOrigin?: ReferenceOrigin;
  limited?: boolean;
  sourceId?: string | null;
  snapshotId?: string | null;
  onOpenLocation?: (path: string, line?: number | null) => void;
}

function upstreamCallers(blast: CrossLayerBlastRadiusResult): BlastRadiusNode[] {
  // The diff graph also follows callees to find tables. Depth alone cannot tell
  // those nodes apart from callers, including when the two traversals overlap.
  const codeNodes = blast.nodes.filter((node) => node.kind === "symbol" || node.kind === "file");
  const incoming = new Map<string, string[]>();
  for (const { from, to, edgeKind } of blast.edges) {
    if (edgeKind !== "calls") continue;
    const callers = incoming.get(to);
    if (callers) callers.push(from);
    else incoming.set(to, [from]);
  }
  const reached = new Set(codeNodes.filter((node) => node.depth === 0).map((node) => node.id));
  for (const id of reached) {
    for (const caller of incoming.get(id) ?? []) reached.add(caller);
  }
  return codeNodes.filter((node) => node.depth > 0 && node.relPath && reached.has(node.id));
}

function resolveTierBadge(
  freshness: GraphFreshness,
  t: ReturnType<typeof useI18n>["t"],
): { label: string; tone: "positive" | "warning" | "neutral" } {
  if (freshness.tier === "tier1_scip") {
    return freshness.isStale
      ? { label: t("codeGraph.tier.scipStale"), tone: "warning" }
      : { label: t("codeGraph.tier.scip"), tone: "positive" };
  }
  return { label: t("codeGraph.tier.tier0"), tone: "neutral" };
}

export function CodeReviewCrossLayerImpact({
  codeGraph,
  projectId,
  git,
  worktreeRevision,
  referenceOrigin,
  limited,
  sourceId,
  snapshotId,
  onOpenLocation,
}: CodeReviewCrossLayerImpactProps) {
  const { t, formatNumber } = useI18n();
  const panelId = useId();
  const bridge = useContext(CodeDatabaseContext);
  const [expanded, setExpanded] = useState(false);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null);
  const [blastState, setBlastState] = useState<{ key: string; value: CrossLayerBlastRadiusResult } | null>(null);
  const [censusState, setCensusState] = useState<{ key: string; value: ContextCensusResult } | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const requestKey = JSON.stringify([
    projectId ?? null,
    // A branch switch or commit within one checkout keeps the same session ID.
    git?.branch,
    git?.head,
    git?.indexRevision,
    worktreeRevision,
    sourceId ?? null,
    snapshotId ?? null,
    refreshNonce,
  ]);
  const loading = expanded && Boolean(codeGraph && projectId && sourceId) && settledKey !== requestKey;
  const blast = blastState?.key === requestKey ? blastState.value : null;
  const census = censusState?.key === requestKey ? censusState.value : null;
  const error = errorState?.key === requestKey ? errorState.message : null;

  useEffect(() => {
    if (!expanded || !codeGraph || !projectId || !sourceId) return;

    const seq = ++requestSeqRef.current;
    let active = true;

    void Promise.allSettled([
      codeGraph.blastRadius({
        projectId,
        sourceId,
        snapshotId: snapshotId ?? null,
        targetKind: "git_diff",
        maxDepth: 2,
      }),
      codeGraph.census({
        projectId,
        sourceId,
        snapshotId: snapshotId ?? null,
      }),
    ]).then(([blastResult, censusResult]) => {
      if (!active || !mountedRef.current || requestSeqRef.current !== seq) return;
      if (blastResult.status === "fulfilled") {
        setBlastState({ key: requestKey, value: blastResult.value });
        setErrorState(null);
      } else {
        setBlastState(null);
        const reason = blastResult.reason instanceof Error
          ? blastResult.reason.message
          : String(blastResult.reason ?? "");
        setErrorState({ key: requestKey, message: reason || t("codeGraph.error") });
      }
      if (censusResult.status === "fulfilled") {
        setCensusState({ key: requestKey, value: censusResult.value });
      } else {
        setCensusState(null);
      }
      setSettledKey(requestKey);
    });

    return () => {
      active = false;
    };
  }, [expanded, codeGraph, projectId, sourceId, snapshotId, requestKey, t]);

  const callerNodes = useMemo(() => blast ? upstreamCallers(blast) : [], [blast]);

  if (!codeGraph || !projectId || !sourceId) {
    return null;
  }

  const freshness = blast?.freshness ?? census?.freshness ?? null;
  const incomplete = limited || blast?.truncated || freshness?.isStale || freshness?.overlayTruncated
    || census?.freshness?.isStale || census?.freshness?.overlayTruncated || Boolean(census?.skippedFiles) || !census;
  const tierBadge = freshness ? resolveTierBadge(freshness, t) : null;
  const impactedTables = blast?.impactedTables ?? [];
  const source = bridge && bridge.snapshot.id === snapshotId && bridge.snapshot.sourceId === sourceId ? referenceOrigin : undefined;

  return (
    <section
      className="code-review-cross-layer"
      aria-label={t("codeGraph.reviewImpact.title")}
    >
      <button
        type="button"
        className="code-blast-toggle"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="code-blast-toggle-main">
          <span className="code-blast-chevron" aria-hidden="true">▸</span>
          <span>{t("codeGraph.reviewImpact.title")}</span>
        </span>
        <span className="code-blast-badges">
          {blast && (!incomplete || impactedTables.length + callerNodes.length > 0) ? (
            <span className="code-blast-badge" data-tone="accent">
              {t("codeGraph.reviewImpact.counts", {
                tables: formatNumber(impactedTables.length),
                callers: formatNumber(callerNodes.length),
              })}
            </span>
          ) : null}
          {tierBadge ? (
            <span className="code-blast-badge" data-tone={tierBadge.tone}>
              {tierBadge.label}
            </span>
          ) : null}
          {freshness && freshness.dirtyFileCount > 0 ? (
            <span className="code-blast-badge" data-tone="warning">
              {t("codeGraph.dirtyOverlay", { count: formatNumber(freshness.dirtyFileCount) })}
            </span>
          ) : null}
        </span>
      </button>

      {expanded ? (
        <div id={panelId} className="code-review-cross-layer-body">
          <p className="code-blast-status">{t("codeGraph.reviewImpact.scope")}</p>
          {blast && incomplete && <p className="code-blast-status" role="status">
            {t("codeGraph.reviewImpact.partial")}
          </p>}
          {source &&
            <CodeReferenceLinks key={requestKey} source={{ ...source, key: JSON.stringify([requestKey, source.key]) }} tables={impactedTables} />}
          {loading ? (
            <p className="code-blast-status" role="status">{t("codeGraph.loading")}</p>
          ) : error ? (
            <div className="code-blast-error" role="alert">
              <span>{error}</span>
              <button
                type="button"
                className="code-blast-subtle-action"
                onClick={() => setRefreshNonce((current) => current + 1)}
              >
                {t("codeGraph.retry")}
              </button>
            </div>
          ) : blast ? (
            !incomplete && impactedTables.length === 0 && callerNodes.length === 0 ? (
              <p className="code-blast-status">{t("codeGraph.reviewImpact.empty")}</p>
            ) : (
              <>
                {impactedTables.length > 0 && !source ? (
                  <div className="code-blast-group">
                    <h4 className="code-blast-group-title">
                      {t("codeGraph.impactedTablesHeading", {
                        count: formatNumber(impactedTables.length),
                      })}
                    </h4>
                    <ul className="code-blast-tables">
                      {impactedTables.map((table) => (
                        <li key={table} className="code-blast-table-chip">
                          {table}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {callerNodes.length > 0 ? (
                  <div className="code-blast-group">
                    <h4 className="code-blast-group-title">
                      {t("codeGraph.callersHeading", {
                        count: formatNumber(callerNodes.length),
                      })}
                    </h4>
                    <ul className="code-blast-list">
                      {callerNodes.map((node) => {
                        const location = node.relPath
                          ? node.line != null
                            ? `${node.relPath}:${node.line}`
                            : node.relPath
                          : "";
                        return (
                          <li key={node.id}>
                            <button
                              type="button"
                              className="code-blast-item-button"
                              disabled={!node.relPath || !onOpenLocation}
                              aria-label={
                                node.relPath
                                  ? node.line != null
                                    ? t("codeGraph.openLocation", {
                                        path: node.relPath,
                                        line: node.line,
                                      })
                                    : t("codeGraph.openFile", { path: node.relPath })
                                  : node.label
                              }
                              onClick={() => {
                                if (node.relPath && onOpenLocation) {
                                  onOpenLocation(node.relPath, node.line);
                                }
                              }}
                            >
                              <span className="code-blast-item-label">{node.label}</span>
                              {location ? (
                                <span className="code-blast-item-location">{location}</span>
                              ) : null}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}

                {blast.truncated ? (
                  <p className="code-blast-status">{t("codeGraph.truncated")}</p>
                ) : null}
              </>
            )
          ) : null}

          <footer className="code-blast-footer">
            <span className="code-blast-census">
              {census
                ? t("codeGraph.censusSummary", {
                    files: formatNumber(census.scannableFiles),
                    coverage: Math.round(census.scipCoveragePercent),
                    tables: formatNumber(census.linkedTableCount),
                  })
                : ""}
            </span>
            <button
              type="button"
              className="code-blast-subtle-action"
              disabled={loading}
              onClick={() => setRefreshNonce((current) => current + 1)}
            >
              {t("codeGraph.reviewImpact.refresh")}
            </button>
          </footer>
        </div>
      ) : null}
    </section>
  );
}
