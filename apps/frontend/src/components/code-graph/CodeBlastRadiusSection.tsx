import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type {
  BlastRadiusEdge,
  BlastRadiusNode,
  BlastTargetKind,
  CodeGraphLocationTarget,
  CodeGraphPlatform,
  ContextCensusResult,
  CrossLayerBlastRadiusResult,
  GraphFreshness,
} from "../../platform/code-graph";
import "./CodeBlastRadiusSection.css";

export interface CodeBlastRadiusSectionProps {
  codeGraph?: CodeGraphPlatform;
  projectId?: string | null;
  sourceId?: string | null;
  snapshotId?: string | null;
  targetKind: BlastTargetKind;
  tableKey?: string | null;
  column?: string | null;
  symbol?: string | null;
  relPath?: string | null;
  maxDepth?: number;
  onOpenCodeLocation?: (target: CodeGraphLocationTarget) => void;
  className?: string;
}

type BadgeTone = "positive" | "warning" | "accent" | "logical" | "neutral";

interface ImportNotice {
  tone: "success" | "error";
  text: string;
}

function resolveTierBadge(
  freshness: GraphFreshness,
  t: ReturnType<typeof useI18n>["t"],
): { label: string; tone: BadgeTone } {
  if (freshness.tier === "tier1_scip") {
    return freshness.isStale
      ? { label: t("codeGraph.tier.scipStale"), tone: "warning" }
      : { label: t("codeGraph.tier.scip"), tone: "positive" };
  }
  return { label: t("codeGraph.tier.tier0"), tone: "neutral" };
}

function normalizeConfidence(raw: string | undefined): "declared" | "convention" | "inferred" | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === "declared") return "declared";
  if (value === "convention") return "convention";
  if (value === "inferred") return "inferred";
  return null;
}

function confidenceTone(confidence: "declared" | "convention" | "inferred"): BadgeTone {
  if (confidence === "declared") return "positive";
  if (confidence === "convention") return "accent";
  return "warning";
}

function resolveNodeConfidence(
  node: BlastRadiusNode,
  edges: readonly BlastRadiusEdge[],
): "declared" | "convention" | "inferred" | null {
  for (const edge of edges) {
    if (edge.to === node.id || edge.from === node.id) {
      const normalized = normalizeConfidence(edge.confidence);
      if (normalized) return normalized;
    }
  }
  return null;
}

function formatLocation(relPath?: string | null, line?: number | null): string {
  if (!relPath) return "";
  return line !== null && line !== undefined ? `${relPath}:${line}` : relPath;
}

export function CodeBlastRadiusSection({
  codeGraph,
  projectId,
  sourceId,
  snapshotId,
  targetKind,
  tableKey,
  column,
  symbol,
  relPath,
  maxDepth = 2,
  onOpenCodeLocation,
  className,
}: CodeBlastRadiusSectionProps) {
  const { t, formatNumber } = useI18n();
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null);
  const [blastState, setBlastState] = useState<{ key: string; value: CrossLayerBlastRadiusResult } | null>(null);
  const [censusState, setCensusState] = useState<{ key: string; value: ContextCensusResult } | null>(null);
  const [importingState, setImportingState] = useState<{ seq: number; projectId: string } | null>(null);
  const [importNoticeState, setImportNoticeState] = useState<{ projectId: string; notice: ImportNotice } | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const importSeqRef = useRef(0);
  const projectIdRef = useRef(projectId);

  useLayoutEffect(() => {
    projectIdRef.current = projectId;
  }, [projectId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasValidTarget =
    (targetKind === "table" && Boolean(tableKey?.trim())) ||
    (targetKind === "column" && Boolean(tableKey?.trim()) && Boolean(column?.trim())) ||
    (targetKind === "symbol" && Boolean(symbol?.trim())) ||
    targetKind === "git_diff";

  const requestKey = JSON.stringify([
    projectId ?? null,
    sourceId ?? null,
    snapshotId ?? null,
    targetKind,
    tableKey ?? null,
    column ?? null,
    symbol ?? null,
    relPath ?? null,
    maxDepth,
    refreshNonce,
  ]);
  const loading = expanded && Boolean(codeGraph && projectId && hasValidTarget) && settledKey !== requestKey;
  const blast = blastState?.key === requestKey ? blastState.value : null;
  const census = censusState?.key === requestKey ? censusState.value : null;
  const error = errorState?.key === requestKey ? errorState.message : null;
  const importing = Boolean(projectId) && importingState?.projectId === projectId;
  const importNotice =
    projectId && importNoticeState && importNoticeState.projectId === projectId
      ? importNoticeState.notice
      : null;

  useEffect(() => {
    if (!expanded || !codeGraph || !projectId || !hasValidTarget) return;

    const seq = ++requestSeqRef.current;
    let active = true;

    void Promise.allSettled([
      codeGraph.blastRadius({
        projectId,
        sourceId: sourceId ?? null,
        snapshotId: snapshotId ?? null,
        targetKind,
        tableKey: tableKey ?? null,
        column: column ?? null,
        symbol: symbol ?? null,
        relPath: relPath ?? null,
        maxDepth,
      }),
      codeGraph.census({
        projectId,
        sourceId: sourceId ?? null,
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
  }, [
    expanded,
    codeGraph,
    projectId,
    sourceId,
    snapshotId,
    targetKind,
    tableKey,
    column,
    symbol,
    relPath,
    maxDepth,
    hasValidTarget,
    requestKey,
    t,
  ]);

  const { entrypoints, callers } = useMemo(() => {
    if (!blast) return { entrypoints: [] as BlastRadiusNode[], callers: [] as BlastRadiusNode[] };
    const directNodeIds = new Set<string>();
    for (const edge of blast.edges) {
      if (edge.edgeKind === "touches_table") {
        directNodeIds.add(edge.from);
        directNodeIds.add(edge.to);
      }
    }
    const codeNodes = blast.nodes.filter(
      (node) => node.kind === "symbol" || node.kind === "file",
    );
    return {
      entrypoints: codeNodes.filter((node) => directNodeIds.has(node.id)),
      callers: codeNodes.filter((node) => !directNodeIds.has(node.id)),
    };
  }, [blast]);

  if (!codeGraph || !projectId || !hasValidTarget) {
    return null;
  }

  const freshness = blast?.freshness ?? census?.freshness ?? null;
  const tierBadge = freshness ? resolveTierBadge(freshness, t) : null;
  const totalCodeCount = entrypoints.length + callers.length;

  async function handleImportScip() {
    const importProjectId = projectId;
    if (!codeGraph || !importProjectId || importing) return;
    const seq = ++importSeqRef.current;
    setImportingState({ seq, projectId: importProjectId });
    setImportNoticeState((current) => (current?.projectId === importProjectId ? null : current));
    try {
      const pickedPath = await codeGraph.pickScipFile();
      if (!pickedPath || !mountedRef.current || projectIdRef.current !== importProjectId) return;
      const receipt = await codeGraph.importScip({
        projectId: importProjectId,
        scipPath: pickedPath,
        sourceId: sourceId ?? null,
        snapshotId: snapshotId ?? null,
      });
      if (!mountedRef.current || projectIdRef.current !== importProjectId) return;
      setImportNoticeState({
        projectId: importProjectId,
        notice: {
          tone: "success",
          text: t("codeGraph.importSuccess", {
            symbols: formatNumber(receipt.symbolsIndexed),
            edges: formatNumber(receipt.edgesIndexed),
          }),
        },
      });
      setRefreshNonce((current) => current + 1);
    } catch (err) {
      if (!mountedRef.current || projectIdRef.current !== importProjectId) return;
      const detail = err instanceof Error && err.message ? err.message : t("codeGraph.importError");
      setImportNoticeState({
        projectId: importProjectId,
        notice: { tone: "error", text: detail },
      });
    } finally {
      if (mountedRef.current) {
        setImportingState((current) => (current?.seq === seq ? null : current));
      }
    }
  }

  function renderCodeNodeList(items: readonly BlastRadiusNode[], heading: string) {
    if (items.length === 0) return null;
    const edges = blast?.edges ?? [];
    return (
      <div className="code-blast-group">
        <h4 className="code-blast-group-title">{heading}</h4>
        <ul className="code-blast-list">
          {items.map((node) => {
            const confidence = resolveNodeConfidence(node, edges);
            const locationText = formatLocation(node.relPath, node.line);
            const canOpen = Boolean(node.relPath && onOpenCodeLocation);
            return (
              <li key={node.id}>
                <button
                  type="button"
                  className="code-blast-item-button"
                  disabled={!canOpen}
                  aria-label={
                    node.relPath
                      ? node.line != null
                        ? t("codeGraph.openLocation", { path: node.relPath, line: node.line })
                        : t("codeGraph.openFile", { path: node.relPath })
                      : node.label
                  }
                  onClick={() => {
                    if (node.relPath && onOpenCodeLocation && projectId) {
                      onOpenCodeLocation({
                        projectId,
                        path: node.relPath,
                        line: node.line ?? undefined,
                      });
                    }
                  }}
                >
                  <span className="code-blast-item-top">
                    <span className="code-blast-item-label">{node.label}</span>
                    {confidence ? (
                      <span
                        className="code-blast-badge"
                        data-tone={confidenceTone(confidence)}
                      >
                        {t(`codeGraph.confidence.${confidence}`)}
                      </span>
                    ) : null}
                  </span>
                  {locationText ? (
                    <span className="code-blast-item-location">{locationText}</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <section
      className={className ? `code-blast-section ${className}` : "code-blast-section"}
      aria-label={t("codeGraph.subtitle")}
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
          <span>{t("codeGraph.title")}</span>
        </span>
        {tierBadge ? (
          <span className="code-blast-badges">
            <span className="code-blast-badge" data-tone={tierBadge.tone}>
              {tierBadge.label}
            </span>
            {freshness && freshness.dirtyFileCount > 0 ? (
              <span className="code-blast-badge" data-tone="warning">
                {t("codeGraph.dirtyOverlay", { count: formatNumber(freshness.dirtyFileCount) })}
              </span>
            ) : null}
          </span>
        ) : null}
      </button>

      {expanded ? (
        <div id={panelId} className="code-blast-body">
          {freshness?.isStale && freshness.commitsBehind && freshness.commitsBehind > 0 ? (
            <div className="code-blast-meta-row">
              <span className="code-blast-status">
                {t("codeGraph.commitsBehind", { count: formatNumber(freshness.commitsBehind) })}
              </span>
            </div>
          ) : null}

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
            totalCodeCount > 0 ? (
              <>
                {renderCodeNodeList(
                  entrypoints,
                  t("codeGraph.entrypointsHeading", { count: formatNumber(entrypoints.length) }),
                )}
                {renderCodeNodeList(
                  callers,
                  t("codeGraph.callersHeading", { count: formatNumber(callers.length) }),
                )}
                {blast.truncated ? (
                  <p className="code-blast-status">{t("codeGraph.truncated")}</p>
                ) : null}
              </>
            ) : (
              <p className="code-blast-status">{t("codeGraph.empty")}</p>
            )
          ) : null}

          {importNotice ? (
            <p
              className="code-blast-notice"
              data-tone={importNotice.tone}
              role={importNotice.tone === "error" ? "alert" : "status"}
            >
              {importNotice.text}
            </p>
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
              disabled={importing}
              onClick={() => { void handleImportScip(); }}
            >
              {importing ? t("codeGraph.importingScip") : t("codeGraph.importScip")}
            </button>
          </footer>
        </div>
      ) : null}
    </section>
  );
}
