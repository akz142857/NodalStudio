import { useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { NodalStudioPlatform, OperationType, RiskLevel } from "../../platform/types";
import type {
  ChangeReviewEvent, ChangeReviewItem, ChangeReviewQuery, ChangeReviewRequest,
  ChangeReviewWorkspace as Review, StructureRiskSummary,
} from "../../platform/change-review-types";
import { WebPlatform } from "../../platform/web-platform";
import { ChangeReviewWorkspace } from "./ChangeReviewWorkspace";
import "./model-review-example.css";

const source = "example-orders";
const pair = {
  beforeSnapshotId: "orders1", afterSnapshotId: "orders2",
  beforeAt: "2026-05-06T08:00:00Z", afterAt: "2026-05-07T08:00:00Z",
};

function orderChanges(): ChangeReviewItem[] {
  const owner = {
    name: "orders_user_fk", columns: ["user_id"], referencedSchema: "public", referencedColumns: ["id"],
    onUpdate: "noAction", onDelete: "restrict", matchType: "simple", deferrable: false, initiallyDeferred: false,
  };
  const before = { ...owner, referencedTable: "users" };
  const after = { ...owner, referencedTable: "partners" };
  const fee = { name: "shipping_fee", formattedType: "numeric(10,2)", nullable: false };
  function change(operationType: OperationType, risk: RiskLevel, name: string, from: unknown, to: unknown): ChangeReviewItem {
    const key = operationType + ":" + name;
    return {
      key, kind: "structure", operationType, risk, title: "public.orders." + name,
      object: { kind: name === owner.name ? "foreignKey" : "column", schema: "public.orders", name },
      before: from, after: to, reason: operationType, evidence: key, status: "open", note: "", actions: ["seen", "defer"],
    };
  }
  return [
    change("dropForeignKey", "high", owner.name, before, after),
    change("addForeignKey", "high", owner.name, before, after),
    change("alterColumn", "medium", fee.name, { ...fee, defaultValue: "0.00" }, { ...fee, defaultValue: "5.00" }),
    change("addColumn", "low", "delivery_note", null, { name: "delivery_note", formattedType: "text", nullable: true }),
  ];
}

function risks(items: ChangeReviewItem[]): StructureRiskSummary {
  const totals = { high: 0, medium: 0, low: 0, informational: 0 };
  for (const item of items) if (item.risk) totals[item.risk]++;
  return totals;
}

// This instance belongs to a single mounted example. The web fallback has no
// desktop connection, task, or Tauri command access. No real source is opened.
function examplePlatform(): NodalStudioPlatform {
  let changes = orderChanges();
  const decisions: ChangeReviewEvent[] = [];
  const structureRiskSummary = risks(changes);
  let completed = false;

  function page(query: ChangeReviewQuery = {}): Review {
    const search = query.search?.trim().toLowerCase() ?? "";
    const pending = changes.filter(i => i.status !== "resolved");
    const items = !completed && query.view === "structure" ? changes.filter(i =>
      (!query.risk || query.risk === i.risk)
      && (!query.status || (query.status === "pending" ? i.status !== "resolved" : i.status === "deferred"))
      && i.title.toLowerCase().includes(search)
    ).sort((a, b) => Number(a.status === "resolved") - Number(b.status === "resolved")) : [];
    const events = query.view === "events" ? decisions.filter(e =>
      [e.text, e.action, e.item?.title, ...(e.items ?? []).map(i => i.title)]
        .some(value => value?.toLowerCase().includes(search))) : [];
    return {
      sourceId: source, roundId: "example", revision: String(decisions.length),
      baseline: completed ? pair.afterSnapshotId : pair.beforeSnapshotId, target: pair.afterSnapshotId,
      baselineAt: completed ? pair.afterAt : pair.beforeAt, targetAt: pair.afterAt,
      completedComparison: completed ? { ...pair, structureRiskSummary } : null,
      coverage: "observedMetadataOnly", blockedCoverage: false, identityChanged: false, initialized: true, completed,
      items, events, nextCursor: null, total: items.length + events.length, pendingCount: pending.length,
      structureCount: completed ? 0 : changes.length, impactCount: 0, pendingStructureRiskSummary: risks(pending),
      structureRiskSummary: completed ? risks([]) : structureRiskSummary,
    };
  }

  function applyChangeReview(input: ChangeReviewRequest, query?: ChangeReviewQuery) {
    const { action, operationId, preparedAt, text } = input;
    const batch = action === "seenBatch";
    const keys = batch ? input.itemKeys ?? [] : [input.itemKey];
    const selected = changes.filter(i => keys.includes(i.key) && i.status !== "resolved");
    const valid = action === "complete" ? changes.every(i => i.status === "resolved")
      : selected.length > 0 && selected.length === keys.length
      && (batch ? selected.every(i => i.status === "open" && i.risk !== "high") : action === "seen" || (action === "defer" && text?.trim()));
    if (!valid || completed || input.sourceId !== source || input.revision !== String(decisions.length)) {
      return Promise.reject(new Error("This example decision is no longer available."));
    }
    completed = action === "complete";
    decisions.unshift({ id: operationId, action, at: preparedAt, text: text ?? "",
      item: batch ? null : selected[0] ?? null, items: batch ? selected : [] });
    changes = changes.map(i => selected.includes(i)
      ? { ...i, status: action === "defer" ? "deferred" : "resolved", note: text ?? "" } : i);
    return Promise.resolve(page(query));
  }

  return Object.assign(new WebPlatform(), {
    getChangeReview: (_sourceId: string, query?: ChangeReviewQuery) => Promise.resolve(page(query)),
    applyChangeReview,
  });
}

export function ModelReviewExample({ onClose }: { onClose: () => void }) {
  const zh = useI18n().locale === "zh-CN";
  const [session, reset] = useState(0);
  return <section className="model-review-example ds-surface" aria-label={zh ? "订单示例" : "Order example"}>
    <header>
      <div><strong>{zh ? "订单示例" : "Order example"}</strong>
        {zh ? " · 仅本次体验，不写入连接或数据库" : " · Session only. No connections or databases are changed."}</div>
      <Button size="small" variant="ghost" onClick={() => reset(n => n + 1)}>{zh ? "重置示例" : "Reset example"}</Button>
      <Button size="small" onClick={onClose}>{zh ? "退出示例" : "Exit example"}</Button>
    </header>
    <ExampleSession key={session} />
  </section>;
}

function ExampleSession() {
  const [platform] = useState(examplePlatform);
  return <ChangeReviewWorkspace example initialView="structure" platform={platform} sourceId={source} revision="example"
    onChanged={() => Promise.resolve()} onLocate={() => false} onRefresh={() => undefined} />;
}
