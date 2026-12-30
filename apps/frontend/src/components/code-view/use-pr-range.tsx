import { useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { codeReviewPrDiffFiles, type PrDiffSummary } from "../../platform/github";
import { onWorkspaceStorageReset, workspaceGeneration, workspaceStorage } from "../../platform/workspace-storage";

interface PullRequest {
  host: string;
  owner: string;
  repo: string;
  number: number;
  baseSha: string;
  headSha: string;
}

type Marker = Pick<PrDiffSummary, "baseSha" | "mergeBaseSha" | "headSha">;

const listeners = new Set<() => void>();
function changed() {
  for (const listener of listeners) listener();
}
onWorkspaceStorageReset(changed);

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function read(key: string) {
  if (!key) return null;
  if (workspaceGeneration() === undefined) return undefined;
  try {
    return workspaceStorage.getItem(key);
  } catch {
    return undefined;
  }
}

function valid(marker: Marker) {
  return [marker?.headSha, marker?.baseSha, marker?.mergeBaseSha]
    .every(sha => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha));
}

function parse(raw: string | null | undefined): Marker | undefined {
  if (!raw) return;
  try {
    const marker = JSON.parse(raw) as Marker;
    if (valid(marker)) return marker;
  } catch { /* Offer an explicit replacement from the full review only. */ }
}

function complete(summary: PrDiffSummary, base: string, head: string) {
  return valid(summary) && summary.baseSha === base && summary.headSha === head && !summary.limited
    && (summary.totalFiles === undefined || summary.totalFiles === summary.files.length);
}

// This only chooses which trees are read. The original PR identity, comment
// anchors, publishing range and review task remain owned by the workspace.
export function usePrRange(projectId: string, repoKey: string, checkoutKey: string, pr: PullRequest | null,
  full: PrDiffSummary | undefined, refreshing: boolean) {
  const { t } = useI18n();
  const key = pr ? "nodalstudio:code-review:pr-range-v1:" + JSON.stringify([
    repoKey, checkoutKey, pr.host.toLowerCase(), pr.owner.toLowerCase(), pr.repo.toLowerCase(), pr.number,
  ]) : "";
  const raw = useSyncExternalStore(subscribe, () => read(key));
  const marker = parse(raw);
  const generation = useSyncExternalStore(subscribe, workspaceGeneration);
  const scope = pr ? JSON.stringify([generation, key, projectId, pr.baseSha, pr.headSha,
    marker?.baseSha, marker?.mergeBaseSha, marker?.headSha]) : "";
  const [requested, setRequested] = useState("");
  const [saveError, setSaveError] = useState("");
  const fullReady = Boolean(full && pr && complete(full, pr.baseSha, pr.headSha));
  const sameBase = marker && marker.baseSha === full?.baseSha && marker.mergeBaseSha === full.mergeBaseSha;
  const upToDate = sameBase && marker.headSha === pr?.headSha;
  const comparable = Boolean(fullReady && sameBase && !upToDate);
  if (requested && (requested !== scope || !comparable)) setRequested("");
  if (saveError && saveError !== scope) setSaveError("");
  const showFull = () => setRequested("");
  const delta = useQuery({
    queryKey: ["code-review", "pr-since-review", scope],
    queryFn: () => codeReviewPrDiffFiles(projectId, marker!.headSha, pr!.headSha),
    enabled: comparable && requested === scope,
    networkMode: "always", retry: false, staleTime: Infinity, gcTime: 0,
  });
  const loading = comparable && requested === scope && delta.isPending;
  const reason = !full || !pr ? null
    : !fullReady ? "codeRange.incomplete"
    : raw === undefined || saveError === scope ? "codeRange.storage"
    : !marker ? (raw === null ? null : "codeRange.invalid")
    : !sameBase ? "codeRange.base"
    : upToDate ? "codeRange.current"
    : requested !== scope ? null
    : delta.isError ? "codeRange.missing"
    : !delta.data ? null
    : delta.data.mergeBaseSha !== marker.headSha ? "codeRange.rewritten"
    : !complete(delta.data, marker.headSha, pr.headSha) ? "codeRange.incomplete"
    : null;
  const incremental = Boolean(comparable && requested === scope && !reason && delta.data);
  const summary = incremental ? delta.data : full;
  const canRecord = !incremental && !loading && !upToDate && fullReady && !refreshing
    && generation !== undefined && raw !== undefined;
  const record = () => {
    if (!canRecord || !full) return;
    const { baseSha, mergeBaseSha, headSha } = full;
    const next = JSON.stringify({ baseSha, mergeBaseSha, headSha });
    try {
      if (generation !== workspaceGeneration() || read(key) !== raw) throw new Error("stale");
      workspaceStorage.setItem(key, next);
      if (read(key) !== next) throw new Error("unavailable");
      setSaveError("");
      showFull();
    } catch {
      setSaveError(scope);
    }
    changed();
  };
  const controls = pr && full && <div className="code-pr-diff-context code-pr-range">
    {!incremental && fullReady && full.mergeBaseSha !== full.baseSha
      && <span>{t("codeRange.mergeBase", { sha: full.mergeBaseSha.slice(0, 8) })}</span>}
    {marker && <span>{t("codeRange.last", { sha: marker.headSha.slice(0, 8) })}</span>}
    {comparable && (incremental || loading
      ? <Button size="small" variant="ghost" onClick={showFull}>{t("codeRange.full")}</Button>
      : <Button size="small" variant="ghost" onClick={() => {
          if (requested === scope) void delta.refetch();
          setRequested(scope);
        }}>{t("codeRange.since")}</Button>)}
    {canRecord && <Button size="small" variant="ghost" onClick={record}>{t("codeRange.record")}</Button>}
    {reason && <span role="status">{t(reason)}</span>}
    {loading && <span role="status">{t("codeReview.loadingChanges")}</span>}
    {incremental && <span>{t("codeRange.readOnly")}</span>}
  </div>;
  return { summary, incremental, controls, showFull };
}
