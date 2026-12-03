import { describe, expect, it } from "vitest";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import { reportSemantics, reportSnapshot } from "../../test/schema-report-fixture";
import { diagramColumn, diagramTable } from "../../test/diagram-comparison-fixture";
import { buildDraftGoalBrief, isSqlDraftRefinement, routeAgentQuestion } from "./query-agent-router";

function makeFlowSnapshot() {
  const mk = (name: string, cols: string[]) => ({
    ...diagramTable(name, cols.map((c) => diagramColumn(c))),
    key: { kind: "table" as const, schema: "flow", name },
  });
  return {
    ...reportSnapshot,
    sourceId: "flow-src",
    database: { name: "flow", databaseType: "mySql" as const, version: "8.0" },
    schemas: [{
      name: "flow",
      views: [],
      enums: [],
      tables: [
        mk("orders", ["id", "user_id", "status", "created_at"]),
        mk("orders_goods", ["id", "order_id", "goods_id", "qty"]),
        mk("coupon", ["id", "code"]),
        mk("order_coupon", ["id", "order_id", "coupon_id"]),
        mk("payments", ["id", "order_id", "status", "paid_at"]),
      ],
    }],
  };
}

const paidOrdersDef: ConfirmedDefinition = {
  id: "def-1",
  revision: 3,
  confirmedSnapshotId: "snap-1",
  impacts: [],
  definition: {
    name: "已支付订单",
    order: { name: "订单", table: { kind: "table", schema: "flow", name: "orders" }, idColumn: "id" },
    payment: { name: "支付", table: { kind: "table", schema: "flow", name: "payments" }, orderIdColumn: "order_id", statusColumn: "status", successValue: "paid", paidAtColumn: "paid_at" },
    timeZone: "Asia/Singapore",
  },
};

describe("local agent intent router and topic carryover", () => {
  const snapshot = makeFlowSnapshot();
  const base = {
    snapshot,
    semantics: { ...reportSemantics, logicalRelationships: [], domainGroups: [], knowledge: [] },
    includeComments: false,
    includeConfirmedSemantics: false,
    ontologyEntries: [paidOrdersDef],
  };

  it("handles the 3-turn order discovery flow with topic inheritance and reset", () => {
    const turn1 = routeAgentQuestion({ ...base, question: "当前和订单相关的有哪些表？" });
    expect(turn1.taskKind).toBe("find_tables");
    expect(turn1.nextTopic).toBe("订单");
    expect(turn1.inheritedTopic).toBeUndefined();

    const turn2 = routeAgentQuestion({ ...base, question: "当前和订单相关的有哪些表？", activeTopic: turn1.nextTopic });
    expect(turn2.taskKind).toBe("find_tables");
    expect(turn2.nextTopic).toBe("订单");

    const turn3 = routeAgentQuestion({ ...base, question: "那明细表呢", activeTopic: turn2.nextTopic });
    expect(turn3.taskKind).toBe("find_tables");
    expect(turn3.inheritedTopic).toBe("订单");
    expect(turn3.searchQuery).toContain("订单");

    const resetTurn = routeAgentQuestion({ ...base, question: "再问支付表", activeTopic: turn3.nextTopic });
    expect(resetTurn.taskKind).toBe("find_tables");
    expect(resetTurn.inheritedTopic).toBeUndefined();
    expect(resetTurn.nextTopic).toBe("支付");
  });

  it("routes schema inspection, relationship queries, and composite find+relate locally", () => {
    const schema = routeAgentQuestion({ ...base, question: "orders_goods 有哪些字段？" });
    expect(schema.taskKind).toBe("inspect_schema");
    expect(schema.resolvedTables.map((t) => t.key.name)).toEqual(["orders_goods"]);

    const rel = routeAgentQuestion({ ...base, question: "orders 和 orders_goods 怎么关联？" });
    expect(rel.taskKind).toBe("find_relationships");
    expect(rel.resolvedTables.map((t) => t.key.name)).toEqual(["orders", "orders_goods"]);

    const composite = routeAgentQuestion({ ...base, question: "找订单和明细表，看看能否关联" });
    expect(composite.taskKind).toBe("find_tables_and_relationships");
  });

  it("resolves a field question through an unambiguous local alias", () => {
    const target = snapshot.schemas[0].tables[1];
    const alias = { alias: "达人商品", normalizedAlias: "达人商品", recordKey: "local",
      tableKey: JSON.stringify([target.key.schema, target.key.name]), enabled: true, sourceDisplayName: "fixture" };
    const turn = routeAgentQuestion({ ...base, question: "达人商品有哪些字段？", personalAliases: [alias] });
    expect(turn.taskKind).toBe("inspect_schema");
    expect(turn.resolvedTables).toEqual([target]);
    const competing = { ...alias, recordKey: "second-edge", tableKey: '["flow","coupon"]' };
    const ambiguous = routeAgentQuestion({ ...base, question: "达人商品有哪些字段？", personalAliases: [alias, competing] });
    expect(ambiguous.taskKind).toBe("find_tables");
  });

  it("matches deterministic ontology recipe for previous business month without hijacking monthly trends", () => {
    const exact = routeAgentQuestion({ ...base, question: "列出上一个业务月已支付的订单" });
    expect(exact.taskKind).toBe("ontology_recipe");
    expect(exact.ontologyMatches).toHaveLength(1);

    const trend = routeAgentQuestion({ ...base, question: "按月份统计已支付订单" });
    expect(trend.taskKind).toBe("draft_sql");
    expect(trend.ontologyMatches).toHaveLength(0);

    const inspectDef = routeAgentQuestion({ ...base, question: "已支付订单口径是什么？" });
    expect(inspectDef.taskKind).not.toBe("ontology_recipe");
  });

  it("builds a clean label-free SQL clarification goal brief within the 2,000-char limit", () => {
    const ok = buildDraftGoalBrief("按月份统计已支付订单", ["status = 2，按 created_at 统计"]);
    expect(ok.overLimit).toBe(false);
    expect(ok.brief).toContain("按月份统计已支付订单");
    expect(ok.brief).toContain("status = 2");
    expect(ok.brief).not.toContain("Follow-up request:");
    expect(ok.brief).not.toContain("Previous clarification");

    const tooLong = buildDraftGoalBrief("a".repeat(1500), ["b".repeat(600)]);
    expect(tooLong.overLimit).toBe(true);
  });

  it("routes growth/chart questions directly to draft_sql without polluting activeTopic with action words", () => {
    const chart = routeAgentQuestion({ ...base, question: "做一个用户增长的图表" });
    expect(chart.taskKind).toBe("draft_sql");
    expect(chart.nextTopic).toBe("用户");

    const regChart = routeAgentQuestion({ ...base, question: "按注册时间生成用户增长的图表" });
    expect(regChart.taskKind).toBe("draft_sql");
    expect(regChart.nextTopic).toBe("用户");

    const actionPrompt = routeAgentQuestion({ ...base, question: "起草 SQL: flow.orders", explicitAction: "draft_sql" });
    expect(actionPrompt.nextTopic).not.toBe("起草");

    expect(isSqlDraftRefinement("只看最近30天")).toBe(true);
    expect(isSqlDraftRefinement("画一张可视化的图表")).toBe(true);
    expect(isSqlDraftRefinement("做一个用户增长的图表")).toBe(false);
    expect(isSqlDraftRefinement("按月统计订单金额")).toBe(false);

    const genericChart = routeAgentQuestion({ ...base, question: "画一张可视化的图表", activeTopic: "用户" });
    expect(genericChart.taskKind).toBe("draft_sql");
    expect(genericChart.nextTopic).toBe("用户");

    expect(routeAgentQuestion({ ...base, question: "哪些客户最近没有订单？" }).taskKind).toBe("draft_sql");
    expect(routeAgentQuestion({ ...base, question: "Which customers have no recent orders?" }).taskKind).toBe("draft_sql");
    expect(routeAgentQuestion({ ...base, question: "当前和订单相关的有哪些表", answeringSqlClarification: true }).taskKind).toBe("find_tables");
  });
});
