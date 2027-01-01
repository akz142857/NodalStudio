import { useState } from "react";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { ChangeReviewItem } from "../../platform/change-review-types";
import { propertyLabel, propertyValue, type ObjectProperties } from "../schema-change-details";

function asRecord(value: unknown): ObjectProperties | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ObjectProperties : undefined;
}

function foreignKey(value?: ObjectProperties) {
  if (!value || !Array.isArray(value.columns) || !Array.isArray(value.referencedColumns)
      || typeof value.referencedTable !== "string") return;
  const target = [value.referencedSchema, value.referencedTable].filter(Boolean).join(".");
  return value.columns.join(", ") + " → " + target + "." + value.referencedColumns.join(", ");
}

function Value({ name, value }: { name: string; value: unknown }) {
  const { t, locale } = useI18n();
  if (Array.isArray(value) && value.every(v => typeof v === "string")) return <code>{value.join(", ") || "[]"}</code>;
  if (value && typeof value === "object") {
    return <details><summary>{Array.isArray(value) ? value.length + (locale === "zh-CN" ? " 项" : " items")
      : locale === "zh-CN" ? "查看详情" : "View details"}</summary><Evidence value={value} /></details>;
  }
  return <code>{propertyValue(value, t, name)}</code>;
}

export function StructureComparison({ item, beforeAt, afterAt }: {
  item: ChangeReviewItem; beforeAt: string | null; afterAt: string;
}) {
  const { locale, t, formatDate } = useI18n();
  const zh = locale === "zh-CN";
  const before = asRecord(item.before);
  const after = asRecord(item.after);
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  const changed = keys.filter(name => JSON.stringify(before?.[name]) !== JSON.stringify(after?.[name]));
  const fk = item.object?.kind === "foreignKey";
  const headline = fk && Boolean(foreignKey(before) || foreignKey(after));
  const primary = changed.filter(name => !headline || !["columns", "referencedSchema", "referencedTable", "referencedColumns"].includes(name));
  const kind = item.object?.kind ?? "";
  const day = (at: string | null) => at ? formatDate(at, "local", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  const side = (value: unknown, record: ObjectProperties | undefined, left: boolean) => {
    const label = left ? (zh ? "起点" : "Baseline") : (zh ? "目标" : "Target");
    const at = left ? beforeAt : afterAt;
    return <div>
      <h4 title={at ? formatDate(at) : undefined}>{label} <time>{day(at)}</time></h4>
      {value == null ? <span className="review-absent">{zh ? "该侧未观测到定义" : "No definition observed on this side"}</span>
        : !record ? <Value name="" value={value} /> : <>
          {headline && <code className="review-fk">{foreignKey(record)}</code>}
          <dl>{primary.map(name => <div key={name}>
            <dt>{propertyLabel(name, kind, t)}</dt>
            <dd><Value name={name} value={record[name]} /></dd>
          </div>)}</dl>
          {primary.length < keys.length && <details>
            <summary>{zh ? "完整定义" : "Full definition"}</summary>
            <Evidence value={value} />
          </details>}
        </>}
    </div>;
  };
  return <div className="review-evidence review-diff">
    {side(item.before, before, true)}{side(item.after, after, false)}
  </div>;
}

export function ReviewGuidance({ item }: { item: ChangeReviewItem }) {
  const zh = useI18n().locale === "zh-CN";
  const op = item.operationType ?? item.reason;
  const before = asRecord(item.before);
  const after = asRecord(item.after);
  if (op === "addForeignKey" || op === "dropForeignKey") return zh
    ? "核对引用方向和级联规则。现有记录能否匹配目标表的键？同时检查写入流程和依赖这条关系的查询。"
    : "Check the referenced key and cascade rules. Do existing rows match the target key? Verify writes and joins that depend on this relationship.";
  if (op === "renameColumn") return zh ? "改名是推断结果。先确认新旧字段含义一致，再检查查询、写入和报表中的旧名称。"
    : "This rename is inferred. Confirm that the fields match, then check old names in queries, writes and reports.";
  if (op.startsWith("drop")) return zh ? "先核对采集范围和权限，再确认对象是否移除。检查仍然引用它的查询、写入和报表。"
    : "Check capture scope and permissions before concluding the object was removed. Check queries, writes and reports for remaining references.";
  if (op === "alterColumn" && before && after && before.defaultValue !== after.defaultValue) return zh
    ? "核对省略该字段的新增记录会使用什么值，并确认历史记录是否需要回填。"
    : "Check what new writes will store when this field is omitted and whether existing rows need a backfill.";
  if (op === "addColumn" && after?.nullable === false) return zh ? "检查现有行如何回填，并确认旧版写入流程能提供非空值。"
    : "Check the backfill for existing rows and verify older writers supply a non-null value.";
  return zh ? "核对定义变化是否符合预期，检查依赖它的读写流程与回滚方案。"
    : "Confirm the definition matches the intended change. Check dependent reads, writes and the rollback plan.";
}

/** Readable, progressively disclosed evidence; raw JSON is never required for review. */
export function Evidence({ value }: { value: unknown }) {
  const { locale, t } = useI18n();
  if (value === null || value === undefined) return <span>—</span>;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return <span className="review-value">{String(value)}</span>;
  if (typeof value !== "object") return <span>—</span>;
  const entries: [string, unknown][] = Array.isArray(value) ? (value as unknown[]).map((v, i) => [String(i + 1), v]) : Object.entries(value).filter(([key]) => !["id", "sourceId", "snapshotId", "descriptionDigest", "fingerprint", "basis", "origin", "state"].includes(key));
  const names: Record<string, string> = { description: "说明", confirmation: "确认记录", tables: "依赖表", relationships: "依赖关系", notes: "依赖说明", state: "状态依据", columns: "字段", name: "名称", dataType: "数据类型", nullable: "允许为空", defaultValue: "默认值", comment: "注释", basis: "确认依据", confirmedAt: "确认时间", finalText: "确认文本", primaryKey: "主键", foreignKeys: "外键", indexes: "索引", schema: "Schema", key: "对象", target: "目标", source: "来源", origin: "依据来源", evidence: "原始依据" };
  if (!entries.length) return <span>—</span>;
  return <dl className="review-evidence-tree">{entries.map(([key, v]) => <div key={key}><dt>{locale === "zh-CN" ? names[key] ?? propertyLabel(key, "", t) : propertyLabel(key, "", t)}</dt><dd>{typeof v === "object" && v !== null ? <details><summary>{Array.isArray(v) ? `${v.length} ${locale === "zh-CN" ? "项" : "items"}` : locale === "zh-CN" ? "查看详情" : "View details"}</summary><Evidence value={v} /></details> : <Evidence value={v} />}</dd></div>)}</dl>;
}

/** The definition is the exact evidence saved for this operation, even if the
 * previous snapshot has since been pruned. No live model actions are exposed. */
export function PreviousDefinition({ item, at, id }: { item: ChangeReviewItem; at: string | null; id: string }) {
  const [open, setOpen] = useState(false);
  const { locale, formatDate } = useI18n();
  const zh = locale === "zh-CN";
  const title = zh ? "起点定义 · 只读" : "Baseline definition · Read-only";
  return <>
    <Button className="review-locate" variant="ghost" size="small" onClick={() => setOpen(true)}>
      {zh ? "查看起点定义" : "View baseline definition"}
    </Button>
    {open && <ModalSurface label={title} onDismiss={() => setOpen(false)}>
      <section className="review-previous ds-surface">
        <header>
          <b>{title}</b>
          <Button data-modal-focus size="small" onClick={() => setOpen(false)}>{zh ? "返回复核" : "Back to review"}</Button>
        </header>
        <div className="review-previous-body" tabIndex={0}>
          <h3>{item.title}</h3>
          <small>{at ? formatDate(at) : ""} · {id}</small>
          <Evidence value={item.before} />
        </div>
        <DialogGrip windowKey="review-previous" />
      </section>
    </ModalSurface>}
  </>;
}
