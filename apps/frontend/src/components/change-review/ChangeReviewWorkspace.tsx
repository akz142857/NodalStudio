import { DialogGrip } from "../../design-system/DialogGrip";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { EmptyState } from "../../design-system/EmptyState";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { useI18n } from "../../i18n";
import { canonicalTableKey, type CodeGraphLocationTarget, type DatabaseSnapshot, type NodalStudioPlatform, type ObjectKey } from "../../platform";
import type { ChangeReviewEvent, ChangeReviewItem, ChangeReviewRequest, ChangeReviewWorkspace as Workspace } from "../../platform/change-review-types";
import type { PaidOrdersDefinition } from "../../platform/ontology-types";
import { translateUiLabel } from "../../i18n/business-labels";
import { changeLabel, tableForChild } from "../schema-change-details";
import { CodeBlastRadiusSection } from "../code-graph/CodeBlastRadiusSection";
import { ReviewMigrationEvidence } from "./ReviewMigrationEvidence";
import { Evidence, PreviousDefinition, ReviewGuidance, StructureComparison } from "./ReviewEvidence";
import { OntologyReviewPanel, OntologyReviewResult } from "./OntologyReviewPanel";
import "./change-review.css";

type Filter = "all" | "high" | "pending" | "deferred";
const risks = ["high", "medium", "low", "informational"] as const;

function batchEligible(item: ChangeReviewItem) {
  return item.kind === "structure" && item.status === "open" && item.actions.includes("seen")
    && (item.risk === "medium" || item.risk === "low" || item.risk === "informational");
}

function draftKey(data?: Workspace, item?: ChangeReviewItem) {
  return JSON.stringify([data?.sourceId, data?.roundId, item?.key, item?.evidence]);
}

type Props = { example?: boolean; autoSelectStructure?: boolean; platform: NodalStudioPlatform; sourceId: string; revision: string; onChanged: () => Promise<void>; onLocate: (key: ObjectKey) => boolean | void; onRefresh?: () => void; snapshot?: DatabaseSnapshot; initialView?: "impact" | "structure"; initialItemKey?: string; onOpenOntology?: (id: string) => void; onOntologyClosed?: () => void; codeProjectId?: string | null; onOpenCodeLocation?: (target: CodeGraphLocationTarget) => void };

// eslint-disable-next-line react-refresh/only-export-components
export function resolveReviewBlastTarget(
  object: ObjectKey | null | undefined,
  snapshot?: DatabaseSnapshot,
): { targetKind: "table" | "column"; tableKey: string; column: string | null } | null {
  if (!object || !object.schema || !object.name) return null;
  if (object.kind === "table") {
    return {
      targetKind: "table",
      tableKey: canonicalTableKey(object.schema, object.name),
      column: null,
    };
  }
  if (object.kind === "column") {
    const matchedTable = snapshot && tableForChild(snapshot, object);
    if (matchedTable) {
      const tableKey = canonicalTableKey(matchedTable.key.schema, matchedTable.key.name);
      const hasColumn = matchedTable.columns.some((col) => col.name === object.name);
      if (hasColumn) {
        return {
          targetKind: "column",
          tableKey,
          column: object.name,
        };
      }
      return {
        targetKind: "table",
        tableKey,
        column: null,
      };
    }
    const dotIndex = object.schema.indexOf(".");
    if (dotIndex === object.schema.lastIndexOf(".") && dotIndex > 0 && dotIndex < object.schema.length - 1) {
      const schemaPart = object.schema.slice(0, dotIndex);
      const tablePart = object.schema.slice(dotIndex + 1);
      if (schemaPart && tablePart) {
        return {
          targetKind: "column",
          tableKey: canonicalTableKey(schemaPart, tablePart),
          column: object.name,
        };
      }
    }
  }
  return null;
}

export function ChangeReviewWorkspace(props: Props) {
  const initialView = props.initialItemKey ? "impact" : props.initialView ?? "impact";
  return <ReviewSession key={JSON.stringify([props.sourceId, props.initialItemKey, initialView])} {...props} initialView={initialView} />;
}
function ReviewSession({ example, autoSelectStructure, platform, sourceId, revision, onChanged, onLocate, onRefresh, snapshot, initialView, initialItemKey, onOpenOntology, onOntologyClosed, codeProjectId, onOpenCodeLocation }: Props) {
  const { locale, formatDate, t } = useI18n();
  const workspaceVisible = useContext(WorkspaceVisibleContext);
  const tr = (en: string, zh: string) => locale === "zh-CN" ? zh : en;
  const [data, setData] = useState<Workspace>();
  const [error, setError] = useState(""); const [refreshError, setRefreshError] = useState(false);
  const [loading, setLoading] = useState(true); const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(initialItemKey ?? ""); const [query, setQuery] = useState("");
  const [focusedItem, setFocusedItem] = useState(initialItemKey);
  const [tab, setTab] = useState<string>(initialView ?? "impact");
  const [cursor, setCursor] = useState<string>(); const [trail, setTrail] = useState<(string | undefined)[]>([]);
  const [checked, setChecked] = useState<string[]>([]); const [loadedKey, setLoadedKey] = useState("");
  const [previewItems, setPreviewItems] = useState<ChangeReviewItem[]>([]);
  const [restoreText, setRestoreText] = useState("");
  const itemKey = tab === "impact" ? focusedItem : undefined;
  const [filter, setFilter] = useState<Filter>("all");
  const [showDetail, setShowDetail] = useState(Boolean(initialItemKey));
  const detail = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const autoSelect = useRef(autoSelectStructure && !initialItemKey && initialView !== "structure");
  const request = useMemo(() => ({
    view: tab, search: query, itemKey, limit: 50,
    risk: filter === "high" ? "high" as const : undefined,
    status: filter === "pending" || filter === "deferred" ? filter : undefined,
  }), [tab, query, itemKey, filter]);
  const pageKey = JSON.stringify([request, cursor]);
  const currentPage = loadedKey === pageKey;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [restart, setRestart] = useState({ key: "", value: "" });
  const [preview, setPreview] = useState<ChangeReviewRequest>();
  const [message, setMessage] = useState("");
  const loadedRevision = useRef("");
  const requestEpoch = useRef(0);
  const mounted = useRef(false);
  const working = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);

  const reload = useCallback(async () => {
    if (working.current || !workspaceVisible) return;
    const epoch = ++requestEpoch.current;
    try {
      const next = await platform.getChangeReview(sourceId, { ...request, cursor });
      if (!mounted.current || epoch !== requestEpoch.current) return;
      if (next.sourceId !== sourceId) throw new Error(t("modelEvidence.stale"));
      if (loadedRevision.current !== next.revision) setChecked([]);
      loadedRevision.current = next.revision;
      const switchToStructure = autoSelect.current && next.initialized && !next.identityChanged
        && !next.impactCount && next.structureCount > 0;
      autoSelect.current = false;
      setData(next);
      setLoadedKey(pageKey);
      setError("");
      if (switchToStructure) setTab("structure");
    } catch (e) {
      if (!mounted.current || epoch !== requestEpoch.current) return;
      setError(String(e));
      if (cursor && String(e).includes("page expired")) {
        setCursor(undefined); setTrail([]); setChecked([]);
      }
    } finally {
      if (mounted.current && epoch === requestEpoch.current) setLoading(false);
    }
  }, [platform, sourceId, request, cursor, pageKey, workspaceVisible, t]);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    if (workspaceVisible) queueMicrotask(() => { if (active) void reload(); });
    return () => { active = false; mounted.current = false; };
  }, [reload, revision, workspaceVisible]);
  useEffect(() => {
    if (!workspaceVisible) return;
    const timer = window.setInterval(() => { if (!document.hidden) void reload(); }, 10000);
    return () => clearInterval(timer);
  }, [reload, workspaceVisible]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!workspaceVisible || !preview || !element) return;
    if (!element.open) element.showModal();
    return () => element.close();
  }, [preview, workspaceVisible]);
  const labels: Record<string, string> = {
    restore: tr("Restore archived statement", "恢复归档说明"), seenBatch: tr("Mark selected structure reviewed", "批量标为已查看"),
    confirm: tr("Confirm this description", "确认这条说明"), archive: tr("Archive statement", "归档本条理解"), defer: tr("Defer", "暂缓"),
    disable: tr("Disable relationship", "停用逻辑关系"), seen: tr("Mark reviewed", "已核对"), acceptLimitation: tr("Keep missing references", "保留缺失引用"),
    start: tr("Establish starting point", "建立比较起点"), restart: tr("Restart comparison", "重新建立比较起点"), complete: tr("Complete this round", "完成本轮"),
    annotation: tr("Description", "业务说明"), relationship: tr("Logical relationship", "逻辑关系"), domain: tr("Business domain", "业务域"), view: tr("Saved view", "保存视图"), coverage: tr("Coverage", "采集范围"), structure: tr("Structure", "结构变化"),
    ontology: t("ontology.reviewItem"), checkOntology: t("ontology.runSample"), confirmOntology: t("ontology.closeReview"),
    high: tr("High risk", "高风险"), medium: tr("Medium risk", "中风险"), low: tr("Low risk", "低风险"), informational: tr("Info", "提示"),
    all: tr("All", "全部"), pending: tr("Unfinished", "未完成"),
    open: tr("Needs review", "待复核"), deferred: tr("Deferred", "已暂缓"), resolved: tr("Reviewed", "已处理"),
  };
  const reasons: Record<string, string> = {
    legacyCoverageUnknown: tr("Refresh the database to record the capture scope before reviewing this snapshot.", "此快照缺少采集记录，请刷新数据库后再复核。"),
    ontologyBindingChanged: t("ontology.bindingReviewReason"),
    ontologySourceChanged: t("ontology.sourceReviewRequired"),
    supportChanged: tr("A supporting table, relationship or statement changed. Table-level checks are conservative: review whether your explanation still applies.", "所依赖的表、关系或说明变化。当前采用保守的表级校验，请判断原说明是否仍适用。"),
    notConfirmed: tr("This existing description has no valid local confirmation. It is not necessarily caused by this round's changes.", "这条已有说明尚无有效本机确认，不一定由本轮变化引起。"),
    notObserved: tr("The object was not observed in this capture. It may have been renamed, removed or become inaccessible.", "本次未观测到该对象，可能改名、删除或失去访问权限。"),
    missingReferences: tr("Some saved members are not observable. Keep them with an explicit limitation or defer for investigation.", "部分已保存成员本次不可见。可以明确保留此限制，或暂缓调查。"),
    captureFailed: tr("The last capture failed. Retry database refresh before completing this review. The saved model is retained.", "最近一次采集失败。请重试数据库刷新后再完成复核；已保存模型仍保留。"),
    scopeChanged: tr("Observed schema scope changed. Check permissions and capture scope before restarting comparison; this does not prove deletion.", "观测到的 schema 范围变化。请检查权限和采集范围后再重新建立起点，这不能证明对象被删除。"),
    baselineMissing: tr("The baseline snapshot is unavailable. Establish a new starting point explicitly.", "基线快照不可用，请显式重新建立起点。"),
    relationshipUnavailable: tr("Relationship endpoints are missing or incompatible. Resolve in the relationship editor, disable, or defer.", "关系端点缺失或不兼容。请在关系编辑器处理，或停用、暂缓。"),
    relationshipChanged: tr("The structure supporting this relationship changed. Inspect endpoints before marking reviewed.", "支撑该关系的结构变化，请核对端点后标为已查看。"),
  };
  const items = data?.items ?? [];
  const visible = currentPage ? items : [];
  const item = visible.find(i => i.key === selected) ?? visible[0];
  const reviewBlastTarget = resolveReviewBlastTarget(item?.object, snapshot);
  const pending = data?.pendingCount ?? 0;
  const noBusinessImpact = tab === "impact" && !query.trim() && !itemKey && data?.impactCount === 0;
  const oldText = item?.kind === "annotation" ? String((item.before as { description?: string })?.description ?? "") : "";
  const key = draftKey(data, item);
  const draft = drafts[key] ?? oldText;
  const reason = notes[key] ?? "";
  const setReason = (value: string) => {
    setNotes(previous => ({ ...previous, [key]: value }));
    if (value && item && checked.includes(item.key)) setChecked(keys => keys.filter(k => k !== item.key));
  };
  // A decision carries one text field. Never discard an edit to submit the other field.
  const annotation = item?.kind === "annotation";
  const revised = annotation && draft !== oldText;
  const confirmationBlocked = annotation && item.actions.includes("confirm") && Boolean(reason);
  const restartKey = JSON.stringify([sourceId, data?.roundId, data?.target, data?.identityChanged]);
  const restartReason = restart.key === restartKey ? restart.value : "";
  const setRestartReason = (value: string) => setRestart({ key: restartKey, value });
  const eligible = visible.filter(i => batchEligible(i) && !notes[draftKey(data, i)]);
  const selectedItems = eligible.filter(i => checked.includes(i.key));
  const total = (data?.structureCount ?? 0) + (data?.impactCount ?? 0);
  const handled = Math.max(0, total - pending);
  const pair = data?.completed ? data.completedComparison : undefined;
  const reviewedChanges = pair?.structureRiskSummary && risks.reduce((sum, risk) => sum + pair.structureRiskSummary[risk], 0);
  const beforeId = pair?.beforeSnapshotId ?? data?.baseline;
  const afterId = pair?.afterSnapshotId ?? data?.target;
  const idLength = beforeId?.slice(0, 8) === afterId?.slice(0, 8) ? undefined : 8;
  const summary = pair?.structureRiskSummary ?? data?.structureRiskSummary;
  const captureValid = data?.coverage === "observedMetadataOnly";
  const stale = Boolean(snapshot && data && (snapshot.id !== data.target || snapshot.sourceId !== data.sourceId));
  const disabled = busy || loading || !currentPage || Boolean(error) || stale;
  const previewStale = stale || !workspaceVisible || !currentPage || preview?.revision !== data?.revision;
  const opposite = item?.operationType === "dropForeignKey" ? "addForeignKey"
    : item?.operationType === "addForeignKey" ? "dropForeignKey" : undefined;
  const related = opposite && item?.object && visible.find(i => i.operationType === opposite
    && i.object?.kind === item.object?.kind && i.object?.schema === item.object?.schema && i.object?.name === item.object?.name);

  function operation(i: ChangeReviewItem) {
    if (i.kind !== "structure") return labels[i.kind] ?? i.kind;
    const op = i.operationType ?? i.reason;
    if (op === "alterColumn" && i.before && i.after) {
      const before = i.before as Record<string, unknown>;
      const after = i.after as Record<string, unknown>;
      if (Object.keys({ ...before, ...after }).filter(key => before[key] !== after[key]).length === 1
        && before.defaultValue !== after.defaultValue) return tr("Change default", "修改默认值");
    }
    if (op === "addColumn" && (i.after as { nullable?: boolean } | null)?.nullable === false) {
      return tr("Add required column", "新增非空字段");
    }
    if (locale === "zh-CN") {
      if (op === "dropForeignKey") return "移除外键";
      if (op === "addForeignKey") return "新增外键";
      if (op === "dropTable") return "未观测到表";
      if (op === "dropColumn") return "未观测到字段";
      if (op === "renameColumn") return "疑似字段改名";
    }
    return translateUiLabel(changeLabel(op), t);
  }
  function riskBadge(i: ChangeReviewItem) {
    return i.risk ? <span className="review-risk" data-risk={i.risk}>{labels[i.risk]}</span> : null;
  }
  function selectItem(next: ChangeReviewItem) {
    setSelected(next.key); setShowDetail(true); setMessage("");
    requestAnimationFrame(() => {
      detail.current?.focus({ preventScroll: true });
      list.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
    });
  }
  function returnToList() {
    setShowDetail(false);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>('[aria-current="true"]')?.focus());
  }
  function prepare(action: string, target?: ChangeReviewItem, proofId?: string) {
    if (!data || disabled || preview || (action === "seenBatch" && !selectedItems.length)) return;
    setError(""); setMessage("");
    setPreviewItems(action === "seenBatch" ? selectedItems : target ? [target] : []);
    setPreview({ sourceId, revision: data.revision, preparedAt: new Date().toISOString(), operationId: crypto.randomUUID(),
      action, itemKey: target?.key ?? null, itemKeys: action === "seenBatch" ? selectedItems.map(i => i.key) : undefined,
      text: proofId ?? (action === "confirm" ? draft : action === "restart" ? restartReason : target ? reason : "") });
  }
  function restore(event: ChangeReviewEvent) {
    if (!data || !event.restorable || disabled) return;
    setPreviewItems(event.item ? [event.item] : []);
    setRestoreText(String((event.item?.before as {description?: string})?.description ?? ""));
    setPreview({ sourceId, revision: data.revision, preparedAt: new Date().toISOString(), operationId: crypto.randomUUID(), action: "restore", itemKey: event.id, text: null });
    setError(""); setMessage("");
  }
  function firstPage() { setCursor(undefined); setTrail([]); setChecked([]); }
  function changeTab(next: string) {
    setTab(next); setQuery(""); setFocusedItem(undefined); setFilter("all");
    setSelected(""); setShowDetail(false); setMessage(""); firstPage();
  }
  async function verifyOntology(target: ChangeReviewItem, definition: PaidOrdersDefinition, basis: string) {
    if (!data || working.current || disabled) return;
    working.current = true; setBusy(true); setError(""); setMessage(""); requestEpoch.current++;
    const nextItemKey = itemKey ?? (cursor ? target.key : undefined);
    try {
      const next = await platform.verifyOntologyReview({ sourceId, revision: data.revision, itemKey: target.key, definition, basis }, { ...request, itemKey: nextItemKey });
      if (!mounted.current) return;
      loadedRevision.current = next.revision;
      setData(next); firstPage(); setFocusedItem(nextItemKey); setLoadedKey(JSON.stringify([{ ...request, itemKey: nextItemKey }, undefined]));
    } catch (e) { if (mounted.current) setError(String(e)); }
    finally { working.current = false; if (mounted.current) setBusy(false); }
  }
  async function apply() {
    if (!preview || previewStale || working.current) return;
    working.current = true; setBusy(true); requestEpoch.current++;
    const nextItemKey = preview.action === "confirmOntology" ? undefined : itemKey;
    const nextRequest = { ...request, itemKey: nextItemKey };
    try {
      const next = await platform.applyChangeReview(preview, nextRequest);
      if (preview.action === "confirmOntology") onOntologyClosed?.();
      if (!mounted.current) return;
      requestEpoch.current++;
      loadedRevision.current = next.revision;
      const withoutDecided = (previous: Record<string, string>) => {
        const remaining = { ...previous };
        for (const decided of previewItems) delete remaining[draftKey(data, decided)];
        return remaining;
      };
      if (["confirm", "archive", "restore"].includes(preview.action)) setDrafts(withoutDecided);
      setNotes(withoutDecided);
      if (preview.action === "restart") setRestartReason("");
      if (preview.action === "confirmOntology") setFocusedItem(undefined);
      const nextOpen = next.items.find(i => i.status === "open" && !previewItems.some(old => old.key === i.key))
        ?? next.items.find(i => i.status !== "resolved" && !previewItems.some(old => old.key === i.key));
      setSelected(nextOpen?.key ?? "");
      if (!nextOpen) setShowDetail(false);
      setData(next); firstPage(); setLoadedKey(JSON.stringify([nextRequest, undefined]));
      setMessage(preview.action === "confirmOntology" ? "ontologyClosed" : "saved");
      setPreview(undefined); dialog.current?.close(); setError("");
      requestAnimationFrame(() => {
        if (nextOpen) detail.current?.focus({ preventScroll: true });
        list.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
      });
      try { await onChanged(); if (mounted.current) setRefreshError(false); } catch { if (mounted.current) setRefreshError(true); }
    } catch (e) { if (mounted.current) setError(String(e)); }
    finally { working.current = false; if (mounted.current) setBusy(false); }
  }
  const reasonRequired = (action: string) => ["defer", "archive", "disable", "acceptLimitation", "restart"].includes(action);
  const search = itemKey ? <Button size="small" disabled={busy} onClick={() => { setFocusedItem(undefined); firstPage(); }}>{t("ontology.showAllReviewItems")}</Button>
    : <input className="review-search" aria-label={tr("Find an item", "查找复核事项")} placeholder={tr("Find an item", "查找复核事项")}
      maxLength={200} value={query} disabled={busy}
      onChange={e => { setQuery(e.target.value); firstPage(); setSelected(""); setShowDetail(false); setMessage(""); }} />;
  const pagination = data && (trail.length || (currentPage && data.nextCursor)) ? <div className="review-pagination" aria-label={tr("Review pagination", "复核分页")}>
    <span>{tr("Matches", "匹配事项")}：{data.total} · {tr("Page", "页")} {trail.length + 1}</span>
    <Button size="small" disabled={busy || !cursor} onClick={firstPage} aria-label={tr("First page", "第一页")}>«</Button>
    <Button size="small" disabled={busy || !trail.length} onClick={() => { setCursor(trail.at(-1)); setTrail(t => t.slice(0,-1)); setChecked([]); }}
      aria-label={tr("Previous page", "上一页")}>‹</Button>
    <Button size="small" disabled={busy || !currentPage || !data.nextCursor} onClick={() => { setTrail(t => [...t, cursor]); setCursor(data.nextCursor!); setChecked([]); }}
      aria-label={tr("Next page", "下一页")}>›</Button>
  </div> : null;
  const filters: Filter[] = tab === "structure" ? ["all", "high", "pending", "deferred"] : ["all", "pending", "deferred"];

  return <section className="change-review ds-surface" data-focused={showDetail && Boolean(item)} aria-label={tr("Current change review", "本轮变化复核")}>
    <header className="review-heading">
      <div className="review-title">
        <h2 title={t("review.purpose")}>{tr("Current change review", "变更复核")}</h2>
        {snapshot && <p title={snapshot.database.name}>{snapshot.database.name} · {snapshot.database.databaseType === "postgreSql" ? "PostgreSQL" : snapshot.database.databaseType === "mySql" ? "MySQL" : "SQLite"} {snapshot.database.version}</p>}
      </div>
      {data?.initialized && !data.identityChanged && <div className="review-progress" role="status">
        <div><b>{data.completed ? tr("This round is complete", "本轮已完成") : tr("Reviewed ", "已核对 ") + handled + " / " + total}</b>
          <span>{pending} {tr("remaining", "项待处理")}</span></div>
        <progress aria-label={tr("Review progress", "复核进度")} value={data.completed ? 1 : handled} max={data.completed ? 1 : total || 1} />
      </div>}
      <div className="review-actions">
        {!example && <ReviewMigrationEvidence platform={platform} sourceId={sourceId} snapshot={snapshot} data={data} disabled={disabled || Boolean(preview)} onReloadReview={() => void reload()} />}
        {data?.initialized && !data.identityChanged && <Button size="small" variant="primary"
          disabled={disabled || pending > 0 || data.completed || data.blockedCoverage || !captureValid}
          onClick={() => prepare("complete")}>{labels.complete}</Button>}
      </div>
    </header>
    {loading ? <p role="status">{tr("Loading review…", "正在加载复核…")}</p> : null}
    {error ? <p role="alert">{error} · {tr("Your edited draft is retained.", "已编辑的草稿仍保留。")}</p> : null}
    {message ? <p role="status">{message === "ontologyClosed" ? t("ontology.reviewClosed") : message === "saved" ? example ? tr("Recorded for this example only.", "仅在本次体验中记录。") : tr("Decision saved locally.", "决定已保存到本机。") : tr("This object is absent from the current model. Inspect the recorded evidence or History comparison.", "当前模型中没有此对象，请查看记录依据或历史比较。")}</p> : null}
    {refreshError ? <p role="alert">{tr("Saved, but the model view could not refresh.", "已保存，但模型视图未能刷新。")} <button onClick={() => void onChanged().then(() => setRefreshError(false)).catch(() => setRefreshError(true))}>{tr("Retry view refresh", "重试视图刷新")}</button></p> : null}
    {data ? <>
      {stale && <p role="alert">{tr("The model and review refer to different snapshots. Refresh the database to continue.", "模型与复核指向不同快照，请刷新数据库后继续。")}</p>}
      {!example && (!captureValid || data.blockedCoverage) && <div className="review-warning" role="alert">
        {reasons[data.coverage] ?? tr("Capture scope changed or the baseline is unavailable. Check business impact before restarting comparison.", "采集范围变化或起点不可用，请先查看业务影响，再重新建立比较起点。")}
        <Button size="small" disabled={busy || !onRefresh} onClick={onRefresh}>{tr("Retry capture", "重新采集")}</Button>
      </div>}
      {!data.initialized || data.identityChanged ? <div className="review-start">
        <h3>{data.identityChanged ? tr("Connection identity changed", "连接身份已变化") : t("review.setupTitle")}</h3>
        <p>{tr("Use the current snapshot as a reference for future changes. Existing descriptions still need individual confirmation.", "以当前快照为起点，跟踪之后的结构变化。已有业务说明仍需逐项确认。")}</p>
        {data.identityChanged && <textarea aria-label={tr("Reason", "处理理由")} maxLength={2000} value={restartReason} onChange={e => setRestartReason(e.target.value)} />}
        <Button variant="primary" disabled={disabled || !captureValid || (data.identityChanged && !restartReason.trim())}
          onClick={() => prepare(data.identityChanged ? "restart" : "start")}>{data.identityChanged ? labels.restart : labels.start}</Button>
      </div> : <div className="review-board">
        <div className="review-baseline">
          <nav className="review-tabs" aria-label={tr("Review views", "复核视图")}>
            {[["structure", tr("All structure changes", "结构变化")], ["impact", tr("Business impact", "业务影响")], ["events", tr("Decision history", "处理记录")]].map(([id, label]) =>
              <button type="button" key={id} aria-pressed={tab === id} disabled={busy} onClick={() => changeTab(id)}>{label}
                {!data.completed && id !== "events" ? " (" + (id === "structure" ? data.structureCount : data.impactCount) + ")" : ""}</button>)}
          </nav>
          {summary && <div className="review-counts" aria-label={tr("Structure risk", "结构风险")}>
            {reviewedChanges != null && <small>{tr("Changes reviewed this round", "本轮已核对结构变化")} ({reviewedChanges})</small>}
            {risks.map(risk => summary[risk] > 0 ? <span key={risk} className="review-risk" data-risk={risk}>{summary[risk]} {labels[risk]}</span> : null)}
          </div>}
          {beforeId && afterId && beforeId !== afterId ? <div className="review-pair">
            <span title={beforeId + " · " + formatDate(pair?.beforeAt ?? data.baselineAt ?? "")}>{tr("Baseline", "起点")} {beforeId.slice(0, idLength)}</span>
            <span>→</span><span title={afterId + " · " + formatDate(pair?.afterAt ?? data.targetAt)}>{tr("Target", "目标")} {afterId.slice(0, idLength)}</span>
          </div> : <span className="review-pair">{tr("Target", "目标")} {formatDate(data.targetAt)}</span>}
        </div>
        {tab === "events" ? <div className="review-history">
          {search}{pagination}
          {currentPage && !data.events.length && <p>{tr("No matching decisions.", "没有匹配的处理记录。")}</p>}
          {currentPage && <ol className="review-events">{data.events.map(e => <li key={e.id}>
          <strong>{labels[e.action] ?? e.action} · {e.item?.title} {e.item?.kind === "structure" && <>{operation(e.item)} {riskBadge(e.item)}</>}</strong>
          <time>{formatDate(e.at)}</time>
          {e.text ? <p>{e.text}</p> : null}
          {e.item?.kind === "ontology" && ["checkOntology", "confirmOntology"].includes(e.action) ? <details>
            <summary>{t("ontology.sample")}</summary>
            <OntologyReviewResult item={e.item} />
          </details> : null}
          {e.item?.kind === "annotation" ? <details><summary>{tr("Original statement", "原说明")}</summary><p>{String((e.item.before as { description?: string }).description ?? "")}</p></details> : null}
          {e.items?.length ? <details><summary>{tr("Reviewed structure changes", "已查看结构变化")} ({e.items.length})</summary><ul>{e.items.map(i => <li key={i.key}>{riskBadge(i)} {operation(i)} · {i.title}</li>)}</ul></details> : null}
          {e.action === "archive" ? <button disabled={disabled || !e.restorable || data.identityChanged} onClick={() => restore(e)}>{labels.restore}</button> : null}
        </li>)}</ol>}
        </div> : <div className="review-columns" data-detail={Boolean(item && showDetail)}>
          <aside className="review-queue" aria-label={tr("Review items", "复核事项")}>
            <div className="review-filters" role="group" aria-label={tr("Filter review items", "筛选复核事项")}>
              {filters.map(id => <button key={id} type="button" aria-pressed={filter === id} disabled={busy}
                onClick={() => { setFilter(id); firstPage(); setSelected(""); setMessage(""); setShowDetail(false); }}>{labels[id]}</button>)}
            </div>
            <div className="review-find">{search}</div>
            <div className="review-list" ref={list}>
              {!currentPage && !error ? <p role="status">{tr("Loading items…", "正在加载事项…")}</p> : null}
              {visible.map(i => <div className="review-row" data-selected={item?.key === i.key} key={i.key}>
                <button type="button" aria-current={item?.key === i.key ? "true" : undefined} disabled={busy} onClick={() => selectItem(i)}>
                  <span>{riskBadge(i)}<b>{operation(i)}</b><small>{labels[i.status] ?? i.status}</small></span>
                  <code title={i.title}>{i.title}</code>
                </button>
                {tab === "structure" && eligible.includes(i) && <input type="checkbox" aria-label={tr("Select ", "选择 ") + i.title}
                  checked={checked.includes(i.key)} disabled={disabled}
                  onChange={e => setChecked(keys => e.target.checked ? [...keys, i.key] : keys.filter(k => k !== i.key))} />}
              </div>)}
            </div>
            {tab === "structure" && eligible.length > 0 && <div className="review-batch">
              {selectedItems.length ? <>
                <Button size="small" variant="ghost" disabled={busy} onClick={() => setChecked([])}>{tr("Clear selection", "清空选择")}</Button>
                <Button size="small" disabled={disabled} onClick={() => prepare("seenBatch")}>{labels.seenBatch} ({selectedItems.length})</Button>
              </> : <>
                <Button size="small" disabled={disabled} onClick={() => setChecked(eligible.map(i => i.key))}>{tr("Select this page", "选择本页")}</Button>
                <small>{tr("Review high-risk, deferred or noted changes individually", "高风险、已暂缓或有记录的事项请逐项核对")}</small>
              </>}
            </div>}
            {pagination}
          </aside>
          {item ? <article ref={detail} key={key} tabIndex={-1} className="review-detail inspector-surface"
            data-ontology={item.kind === "ontology" || undefined} aria-label={item.title}>
            <div className="review-detail-head">
              <Button size="small" className="review-back" onClick={returnToList}>{tr("‹ Back to list", "‹ 返回列表")}</Button>
              {riskBadge(item)}<span>{labels[item.status] ?? item.status}</span>
              {!example && item.object && (item.operationType?.startsWith("drop") && !item.after && data.baseline && item.before != null
                ? <PreviousDefinition item={item} at={data.baselineAt} id={data.baseline} />
                : <Button size="small" variant="ghost" disabled={busy || stale} className="review-locate"
                onClick={() => { const nextName = item.operationType === "renameColumn" && (item.after as { name?: string } | null)?.name;
                  if (onLocate(nextName ? { ...item.object!, name: nextName } : item.object!) === false) setMessage("missing"); }}>{tr("Locate in model", "在模型中定位")}</Button>)}
            </div>
            <div className="review-subject">
              <strong>{operation(item)}</strong>
              <h3>{item.title}</h3>
            </div>
            {item.note && <p className="review-note">{tr("Recorded reason", "已记录理由")}：{item.note}</p>}
            {item.kind === "structure" ? <>
              <StructureComparison item={item} beforeAt={data.baselineAt} afterAt={data.targetAt} />
              <section className="review-guidance">
                <h4>{tr("What to check", "需要核对什么")}</h4>
                <p><ReviewGuidance item={item} /></p>
                {related && <Button size="small" variant="ghost" disabled={busy} onClick={() => selectItem(related)}>
                  {tr("Related change", "关联变化")} · {operation(related)} →
                </Button>}
              </section>
            </> : <p className="review-reason">{reasons[item.reason] ?? tr("Review the recorded evidence.", "请核对记录依据。")}</p>}
              {item.kind === "annotation" ? <><h4>{tr("Original understanding", "原有理解")}</h4><p>{oldText}</p>{item.actions.includes("confirm") ? <label>{tr("Description to confirm (keep or revise)", "待确认说明（可保留或修订）")}<textarea rows={5} maxLength={2000} value={draft} onChange={e => setDrafts(d => ({ ...d, [key]: e.target.value }))} /></label> : null}</> : null}
              {item.kind === "ontology" ? <OntologyReviewPanel key={item.key} item={item} snapshot={snapshot} busy={disabled}
                closeBlockedReason={reason ? tr("Move or clear the deferral reason before closing this item.", "关闭事项前请移走或清空暂缓理由。") : undefined}
                onVerify={(definition, basis) => void verifyOntology(item, definition, basis)}
                onClose={(proofId) => prepare("confirmOntology", item, proofId)} onOpenDefinition={onOpenOntology} />
                : item.kind !== "structure" && <div className="review-evidence"><div><h4>{tr("Before / recorded evidence", "之前／记录依据")}</h4><Evidence value={item.before} /></div><div><h4>{tr("Current evidence", "当前依据")}</h4><Evidence value={item.after} /></div></div>}
              {reviewBlastTarget && codeProjectId && platform.codeGraph ? (
                <CodeBlastRadiusSection
                  codeGraph={platform.codeGraph}
                  projectId={codeProjectId}
                  sourceId={sourceId}
                  snapshotId={snapshot?.id ?? data?.target ?? null}
                  targetKind={reviewBlastTarget.targetKind}
                  tableKey={reviewBlastTarget.tableKey}
                  column={reviewBlastTarget.column ?? null}
                  onOpenCodeLocation={onOpenCodeLocation}
                />
              ) : null}
              {item.kind === "ontology" ? item.actions.includes("defer") ? <details className="ontology-defer">
                <summary>{t("ontology.defer")}</summary>
                <label>{t("ontology.deferReason")}<textarea rows={2} maxLength={2000} disabled={busy} value={reason} onChange={e => setReason(e.target.value)} /></label>
                <div className="ontology-actions"><Button disabled={disabled || !reason.trim()} onClick={() => prepare("defer", item)}>{labels.defer}</Button></div>
              </details> : null : item.status !== "resolved" && item.actions.length > 0 ? <div className="review-decision">
                <label>{annotation ? tr("Reason for deferral or archival", "暂缓或归档理由") : tr("Review note", "复核记录")}
                  <textarea ref={noteInput} rows={2} maxLength={2000} disabled={busy} value={reason} onChange={e => setReason(e.target.value)}
                    aria-label={annotation ? undefined : tr("Reason for deferral, archival or accepted limitation", "暂缓、归档或保留限制的理由")}
                    placeholder={annotation ? tr("Confirmation saves only the description.", "确认说明时只保存说明正文。")
                      : tr("Only for this item. A reason is required to defer.", "仅保留在当前事项，暂缓时需填写理由")} />
                </label>
                {confirmationBlocked && <p className="review-note" role="status">
                  {tr("To confirm, move or clear the reason.", "确认说明前请移走或清空理由。")}
                  {revised && tr(" To archive, restore the original description.", "归档前请恢复原文。")}
                </p>}
                {reason && batchEligible(item) && <p className="review-note" role="status">{tr("Review this item individually to save your note.", "此项已排除在批量操作外，请单独核对以保存记录。")}</p>}
                <div className="review-actions">
                  <small>{example ? tr("Example only", "仅本次体验") : tr("Local decision only · No SQL runs", "仅记录复核决定，不执行 SQL")}</small>
                  <Button size="small" variant="ghost" disabled={busy} className="review-focus-note"
                    onClick={() => { noteInput.current?.focus(); noteInput.current?.scrollIntoView?.({ block: "center" }); }}>
                    {annotation ? reason ? tr("Edit reason", "编辑理由") : tr("Add reason", "填写理由")
                      : reason ? tr("Edit note", "编辑记录") : tr("Add note", "填写记录")}
                  </Button>
                  {item.actions.slice().sort((a,b) => Number(["confirm","seen"].includes(a)) - Number(["confirm","seen"].includes(b))).map(action =>
                    <Button key={action} variant={["confirm","seen"].includes(action) ? "primary" : "secondary"}
                      disabled={disabled || (action === "confirm" && (!draft.trim() || confirmationBlocked)) || (action === "archive" && revised) || (reasonRequired(action) && !reason.trim())}
                      onClick={() => prepare(action, item)}>{action === "seen" && pending > 1 ? tr("Mark reviewed", "已核对，下一项") : labels[action] ?? action}</Button>)}
                </div>
              </div> : null}
          </article> : currentPage && <EmptyState compact className="review-empty"
          title={data.completed ? tr("This round is complete. You can revisit decisions in Decision history.", "本轮已完成，可在「处理记录」中回看决定。")
            : noBusinessImpact ? tr("No business impact items in this round.", "本轮没有待查看的业务影响事项。")
              : tr("No matching items.", "没有匹配事项。")}
          actions={!data.completed && noBusinessImpact && data.structureCount > 0
            ? <Button disabled={busy} onClick={() => changeTab("structure")}>{tr("View structure changes", "查看结构变化")}</Button> : undefined} />}
        </div>}
      </div>}
    </> : null}
    <footer className="review-footer">
      <span className="review-coverage" title={t("review.purpose")}>{tr("Observed metadata only. Verify permissions, data and rollback separately.", "仅覆盖已观测的元数据。权限、数据回填与回滚需另行验证。")}</span>
      {!example && <><Button size="small" variant="ghost" disabled={busy || !onRefresh} onClick={onRefresh}>{tr("Refresh database", "刷新数据库")}</Button>
      <Button size="small" variant="ghost" disabled={busy || loading} onClick={() => void reload()}>{tr("Reload review", "重新加载复核")}</Button></>}
      {!example && data?.initialized && !data.identityChanged && <details className="review-restart">
      <summary>{tr("Comparison scope or identity changed?", "比较范围或身份发生变化？")}</summary>
      <p>{tr("Restart preserves history and invalidates earlier confirmations. It does not mark this round complete.", "重新建立起点会保留历史，并要求重新复核旧说明，不会将本轮标为完成。")}</p>
      <label>{tr("Reason", "理由")}<input value={restartReason} maxLength={2000} onChange={e => setRestartReason(e.target.value)} /></label>
      <Button disabled={disabled || !captureValid || !restartReason.trim()} onClick={() => prepare("restart")}>{labels.restart}</Button>
      </details>}
    </footer>
    <dialog ref={dialog} className="review-dialog" aria-label={preview ? labels[preview.action] : undefined} onCancel={e => { if (busy) e.preventDefault(); else setPreview(undefined); }}>
      {preview?.action === "confirmOntology" ? <form className="ontology-confirm-review ds-surface" onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !previewStale) void apply();
      }}>
        <h3>{labels.confirmOntology}</h3>
        <p>{t("ontology.confirmReviewPrompt", { value0: previewItems[0]?.title ?? "" })}</p>
        {previewStale ? <p role="alert">{tr("Evidence changed. Cancel and prepare again; your draft is retained.", "依据已变化，请取消并重新准备；草稿仍保留。")}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        <footer className="ontology-actions">
          <Button autoFocus disabled={busy} onClick={() => { dialog.current?.close(); setPreview(undefined); }}>{tr("Cancel", "取消")}</Button>
          <Button type="submit" variant="primary" busy={busy} disabled={previewStale}>
            {busy ? tr("Saving…", "保存中…") : tr("Confirm decision", "确认决定")}
          </Button>
        </footer>
      </form> : preview ? <>
        <h3>{labels[preview.action]}{preview.action === "seenBatch" ? ` (${previewItems.length})` : ""}</h3>
        <p>{example ? tr("Recorded for this example only.", "仅在本次体验中记录。") : tr("This changes local review records only. It does not modify your database schema.", "此操作仅修改本机复核记录，不修改数据库表结构。")}</p>
        {preview.action === "complete" ? <p>{tr("All items in this observed scope have been handled. Accepted limitations remain documented; this is not proof of business correctness.", "本次观测范围内的事项已处理。已接受限制仍保留记录；这不代表业务正确性已被证明。")}</p> : null}
        {preview.action === "archive" ? <p>{tr("The original statement is preserved in decision history and removed from current AI and export context. Tags and owner are retained.", "原说明保存在处理记录中，不再进入当前 AI 和导出上下文；标签与负责人保留。")}</p> : null}
        {preview.action === "restore" ? <p>{tr("Restore the original text for review. Existing tags and owner are preserved. Old confirmation is not restored; missing objects remain unavailable.", "恢复原文并重新待复核，保留当前标签和负责人；不会恢复旧确认资格，对象缺失时仍不可确认。")}</p> : null}
        {previewItems.length ? <ul>{previewItems.map(i => <li key={i.key}>{riskBadge(i)} {operation(i)} · <code>{i.title}</code></li>)}</ul> : null}
        <p className="review-preview-text">{preview.action === "restore" ? restoreText : preview.text}</p>
        {previewStale ? <p role="alert">{tr("Evidence changed. Cancel and prepare again; your draft is retained.", "依据已变化，请取消并重新准备；草稿仍保留。")}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        <div className="review-actions">
          <Button autoFocus disabled={busy} onClick={() => { dialog.current?.close(); setPreview(undefined); }}>{tr("Cancel", "取消")}</Button>
          <Button variant="primary" disabled={busy || previewStale} onClick={() => void apply()}>{busy ? tr("Saving…", "保存中…") : tr("Confirm decision", "确认决定")}</Button>
        </div>
      </> : null}
    {!example && preview && preview.action !== "confirmOntology" && <DialogGrip windowKey="review-preview" />}
    </dialog>
  </section>;
}
