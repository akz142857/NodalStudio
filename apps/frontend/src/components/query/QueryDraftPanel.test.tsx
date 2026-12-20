import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nProvider, useI18n } from "../../i18n";
import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscoveryInput, DiscoveryPreview, DiscoveryResult, NodalStudioPlatform, QueryExecutionResult } from "../../platform";
import { reportSemantics, reportSnapshot } from "../../test/schema-report-fixture";
import { discoveryPreview, discoveryResult, discoverySettings } from "../../test/discovery-fixture";
import { diagramColumn, diagramForeignKey, diagramTable } from "../../test/diagram-comparison-fixture";
import { QueryPage } from "./QueryPage";
import { clearQuerySessions, saveQuerySession, loadQuerySession, queryWorkspaceKey } from "./query-state";
import { LocalAdaptationEnabled } from "../../platform/local-adaptation";
import { clearWorkingSet, recordWorkingTable } from "../../platform/working-set";
import { SearchAliasesContext, matchingPersonalAliases, redactPersonalAliasText, type PersonalAlias } from "../../platform/search-aliases";
import { objectId } from "../../graph/snapshot-search-index";
import { computeSessionBindingKey, queryAgentStore } from "./query-agent-store";
import { QueryDraftPanel, type QueryDraftSeed } from "./QueryDraftPanel";

const sql = "SELECT o.id, o.total FROM public.orders AS o LIMIT 100;";
const seed: QueryDraftSeed = {
  id: 1,
  sourceId: reportSnapshot.sourceId,
  snapshotId: reportSnapshot.id,
  question: "Show order IDs and totals",
  root: reportSnapshot.schemas[0].tables[1].key,
  tables: [reportSnapshot.schemas[0].tables[1].key],
  domainId: null,
};

function setup(databaseType: "postgreSql" | "mySql" | "sqlite" = "postgreSql") {
  const draftSql = databaseType === "mySql" ? "SELECT o.`id`, o.`total` FROM `public`.`orders` AS o LIMIT 100;" : sql;
  const previews = new Map<string, DiscoveryPreview>();
  const mocks = {
    listRecentSnapshotIds: vi.fn().mockResolvedValue([reportSnapshot.id]),
    listQueryHistory: vi.fn().mockResolvedValue([]),
    prepareDiscovery: vi.fn().mockImplementation((input: DiscoveryInput) => {
      const p = discoveryPreview(input);
      p.context.dialect = databaseType;
      previews.set(p.requestId, p);
      return Promise.resolve(p);
    }),
    runDiscovery: vi.fn().mockImplementation((id: string) => {
      const p = previews.get(id)!;
      const r = discoveryResult(p);
      r.answer = {
        terms: [],
        meanings: [],
        rankings: [],
        interpretations: [],
        readingOrder: [],
        unknowns: [],
        sqlDraft: { sql: draftSql, explanation: "Lists order IDs and totals.", assumptions: [], clarification: [] },
      };
      return Promise.resolve(r);
    }),
    cancelDiscovery: vi.fn().mockResolvedValue(undefined),
    executeReadonlyQuery: vi.fn().mockResolvedValue({
      queryId: "q",
      columns: [{ name: "id", databaseType: "INT" }],
      rows: [[{ kind: "number" as const, value: 1 }]],
      rowCount: 1,
      durationMs: 1,
      truncated: false,
      notices: [],
    }),
  };
  return {
    platform: mocks as unknown as NodalStudioPlatform,
    mocks,
    draftSql,
    snapshot: { ...reportSnapshot, database: { ...reportSnapshot.database, databaseType } },
    settings: discoverySettings(),
    semantics: reportSemantics,
  };
}

function flowFixture() {
  const mk = (name: string, cols: string[], comment: string | null = null) => ({
    ...diagramTable(name, cols.map((c) => diagramColumn(c))),
    key: { kind: "table" as const, schema: "flow", name },
    comment,
  });
  const base = setup("mySql");
  return {
    ...base,
    snapshot: {
      ...base.snapshot,
      sourceId: "flow-src",
      id: "flow-snap-1",
      database: { name: "flow", databaseType: "mySql" as const, version: "8.0" },
      schemas: [{
        name: "flow",
        views: [],
        enums: [],
        tables: [
          mk("orders", ["id", "user_id", "status", "total", "created_at"], "订单主表"),
          mk("orders_goods", ["id", "order_id", "goods_id", "qty", "price"], "订单商品明细"),
          mk("coupon", ["id", "code", "discount"], "优惠券"),
          mk("order_coupon", ["id", "order_id", "coupon_id"], "订单优惠券"),
          mk("users", ["id", "name", "email"]),
          mk("payments", ["id", "order_id", "status", "paid_at"]),
          mk("shipments", ["id", "order_id", "tracking_no"]),
          mk("audit_logs", ["id", "actor_id", "action"]),
          mk("system_settings", ["id", "setting_key", "setting_value"]),
          mk("banners", ["id", "title", "url"]),
        ],
      }],
    },
    settings: {
      ...base.settings,
      source: { ...base.settings.source!, sourceId: "flow-src", ai: { ...base.settings.source!.ai, contextScope: "currentTable" as "currentTable" | "oneHop" | "domain" } },
    },
    semantics: { ...reportSemantics, logicalRelationships: [], domainGroups: [], knowledge: [] },
  };
}

async function confirmPreparedSend() {
  fireEvent.click(await screen.findByRole("button", { name: "Send & generate SQL" }));
  await screen.findByLabelText("Generated SQL");
}

describe("Query Agent and AI Canvas", () => {
  beforeEach(() => {
    clearQuerySessions();
    clearWorkingSet();
  });

  it("handles 3-turn order discovery locally with zero remote calls, no 'up'->coupon bug, and topic carryover", () => {
    const f = flowFixture();
    f.mocks.listRecentSnapshotIds.mockResolvedValue([f.snapshot.id]);
    const onLocateTable = vi.fn();
    function LocalizedZh() {
      return (
        <I18nProvider value={useI18n("zhCn")}>
          <QueryDraftPanel {...f} onUseSql={vi.fn()} onOpenSettings={vi.fn()} onLocateTable={onLocateTable} />
        </I18nProvider>
      );
    }
    render(<LocalizedZh />);

    const input = screen.getByLabelText("问题");
    // Turn 1
    fireEvent.change(input, { target: { value: "当前和订单相关的有哪些表" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const canvas1 = screen.getByRole("region", { name: "AI 画布工件" });
    const cards1 = within(canvas1).getAllByRole("article").slice(0, 5).map((el) => el.textContent ?? "");
    expect(cards1.some((c) => c.includes("flow.orders"))).toBe(true);
    expect(cards1.some((c) => c.includes("flow.orders_goods"))).toBe(true);
    expect(cards1.some((c) => c.includes("Direct match"))).toBe(false);

    // Turn 2: repeat question
    fireEvent.change(input, { target: { value: "当前和订单相关的有哪些表" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const cards2 = within(screen.getByRole("region", { name: "AI 画布工件" })).getAllByRole("article").slice(0, 5).map((el) => el.textContent ?? "");
    expect(cards2.some((c) => c.includes("flow.orders"))).toBe(true);
    expect(cards2.some((c) => c.includes("flow.orders_goods"))).toBe(true);
    expect(cards2.some((c) => c.includes("flow.coupon"))).toBe(false);
    expect(cards2.some((c) => /\bup\b/i.test(c))).toBe(false);

    // Turn 3: follow-up "那明细表呢"
    fireEvent.change(input, { target: { value: "那明细表呢" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getAllByText("沿用主题：订单").length).toBeGreaterThan(0);
    const cards3 = within(screen.getByRole("region", { name: "AI 画布工件" })).getAllByRole("article").slice(0, 5).map((el) => el.textContent ?? "");
    expect(cards3[0]).toContain("flow.orders_goods");
    expect(screen.getAllByRole("article", { name: /问题/ })).toHaveLength(3);

    // Zero remote preparation, zero remote send, zero SQL execution across all 3 turns
    expect(f.mocks.prepareDiscovery).not.toHaveBeenCalled();
    expect(f.mocks.runDiscovery).not.toHaveBeenCalled();
    expect(f.mocks.executeReadonlyQuery).not.toHaveBeenCalled();
  });

  it("handles composite find+relate locally with missing-path clues and create-relationship CTA", () => {
    const f = flowFixture();
    f.mocks.listRecentSnapshotIds.mockResolvedValue([f.snapshot.id]);
    const onCreateRelationship = vi.fn();
    render(<QueryDraftPanel {...f} onUseSql={vi.fn()} onOpenSettings={vi.fn()} onCreateRelationship={onCreateRelationship} />);

    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "找订单和明细表，看看能否关联" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const canvas = screen.getByRole("region", { name: "AI canvas artifacts" });
    expect(within(canvas).getByText(/No confirmed physical or logical relationship path/)).toBeVisible();
    expect(within(canvas).getByText(/Unconfirmed column-name clues/)).toBeVisible();
    fireEvent.click(within(canvas).getByRole("button", { name: "Create logical relationship" }));
    expect(onCreateRelationship).toHaveBeenCalledTimes(1);
    expect(f.mocks.prepareDiscovery).not.toHaveBeenCalled();
  });

  it("exposes parallel FKs in relationship check and blocks ambiguous parallel JOIN drafting", () => {
    const f = flowFixture();
    f.mocks.listRecentSnapshotIds.mockResolvedValue([f.snapshot.id]);
    const addresses = {
      ...diagramTable("addresses", [diagramColumn("id"), diagramColumn("city")]),
      key: { kind: "table" as const, schema: "flow", name: "addresses" },
    };
    const orders = f.snapshot.schemas[0].tables[0];
    orders.columns.push(diagramColumn("billing_address_id"), diagramColumn("shipping_address_id"));
    orders.foreignKeys = [
      { ...diagramForeignKey("orders_billing_fk", "billing_address_id", "addresses"), referencedSchema: "flow" },
      { ...diagramForeignKey("orders_shipping_fk", "shipping_address_id", "addresses"), referencedSchema: "flow" },
    ];
    f.snapshot.schemas[0].tables.push(addresses);
    f.settings.source.ai.contextScope = "oneHop";

    render(<QueryDraftPanel {...f} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);
    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "orders 和 addresses 怎么关联？" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText(/Multiple relationships exist between these tables/)).toBeVisible();
    expect(screen.getByText(/billing_address_id/)).toBeVisible();
    expect(screen.getByText(/shipping_address_id/)).toBeVisible();

    // Now attempt to draft SQL joining both tables -> blocked locally without sending
    fireEvent.change(input, { target: { value: "List flow.orders and flow.addresses" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent(/Multiple relationships exist/);
    expect(f.mocks.prepareDiscovery).not.toHaveBeenCalled();
  });

  it("preserves session across unmount/remount (Locate table -> return) and isolates A -> B -> A", () => {
    const f = flowFixture();
    f.mocks.listRecentSnapshotIds.mockResolvedValue([f.snapshot.id]);
    const view = render(<QueryDraftPanel {...f} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);
    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "当前和订单相关的有哪些表" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByLabelText("Query conversation")).toHaveTextContent("当前和订单相关的有哪些表");

    // Unmount (e.g. navigated to Explore via Locate table) and remount
    view.unmount();
    const view2 = render(<QueryDraftPanel {...f} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.getByLabelText("Query conversation")).toHaveTextContent("当前和订单相关的有哪些表");

    // Switch to source B, then back to A
    const sourceB = { ...setup(), snapshot: { ...reportSnapshot, sourceId: "source-b", id: "snap-b" } };
    sourceB.mocks.listRecentSnapshotIds.mockResolvedValue(["snap-b"]);
    view2.rerender(<QueryDraftPanel {...sourceB} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.getByLabelText("Query conversation")).not.toHaveTextContent("当前和订单相关的有哪些表");
    view2.rerender(<QueryDraftPanel {...f} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.getByLabelText("Query conversation")).toHaveTextContent("当前和订单相关的有哪些表");
    expect(f.mocks.runDiscovery).not.toHaveBeenCalled();
  });

  it("supports SQLite local exploration in AI canvas while blocking SQL drafting locally and allowing manual results", () => {
    const p = setup("sqlite");
    const view = render(<QueryPage {...p} runtimeKind="desktop" />);
    expect(screen.getByRole("tab", { name: "AI canvas" })).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "AI canvas" }));
    expect(screen.getByText(/SQLite supports local table, schema, and relationship exploration/)).toBeVisible();

    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "Which tables relate to orders?" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(within(screen.getByRole("region", { name: "AI canvas artifacts" })).getByText(/Found 2 matching tables/)).toBeVisible();

    fireEvent.change(input, { target: { value: "Count orders by status" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(p.mocks.prepareDiscovery).not.toHaveBeenCalled();
    expect(p.mocks.runDiscovery).not.toHaveBeenCalled();

    // Switch to SQL editor, run manual SQL, and add result to AI canvas
    fireEvent.click(screen.getByRole("tab", { name: "SQL editor" }));
    saveQuerySession(queryWorkspaceKey(p.snapshot.sourceId), {
      ...loadQuerySession(queryWorkspaceKey(p.snapshot.sourceId)),
      draft: "SELECT id FROM public.orders;",
    });
    view.rerender(<QueryPage {...p} runtimeKind="desktop" />);
    expect(screen.getByRole("button", { name: /^Run/ })).toBeEnabled();
  });

  it("prepares preview first without directSend, requires explicit confirmation to send, and permits goal brief editing", async () => {
    const p = setup();
    render(<StrictMode><QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} /></StrictMode>);
    fireEvent.change(screen.getByLabelText("Question"), { target: { value: "Show public.orders IDs" } });
    fireEvent.click(screen.getByRole("button", { name: "Create SQL draft" }));

    // Preview is prepared automatically, but NOTHING is sent until explicit confirmation!
    await screen.findByRole("button", { name: "Send & generate SQL" });
    expect(p.mocks.prepareDiscovery).toHaveBeenCalledTimes(1);
    expect(p.mocks.runDiscovery).not.toHaveBeenCalled();

    await confirmPreparedSend();
    expect(p.mocks.runDiscovery).toHaveBeenCalledTimes(1);
    expect((p.mocks.prepareDiscovery.mock.calls[0][0] as DiscoveryInput).task.candidates).toEqual(seed.tables);
    expect((p.mocks.prepareDiscovery.mock.calls[0][0] as DiscoveryInput).replyLanguage).toEqual({
      currentQuestion: "Show public.orders IDs",
      uiLocale: "en",
    });
  });

  it("handles SQL clarification follow-ups cleanly without internal tags and never sends local result rows", async () => {
    const p = setup("mySql");
    p.mocks.runDiscovery.mockImplementationOnce((id: string) => Promise.resolve({
      ...discoveryResult(discoveryPreview({
        snapshotId: reportSnapshot.id,
        domainId: null,
        task: { operation: "draftSql", question: seed.question, root: seed.root, candidates: seed.tables, pathTables: [], pathRelationships: [] },
      })),
      requestId: id,
      answer: {
        terms: [],
        meanings: [],
        rankings: [],
        interpretations: [],
        readingOrder: [],
        unknowns: [],
        sqlDraft: { sql: null, explanation: "Business definition needed", assumptions: [], clarification: ["What counts as active?"] },
      },
    }));

    const execution = {
      sql: p.draftSql,
      result: {
        queryId: "local",
        columns: [{ name: "private_note", databaseType: "TEXT" }],
        rows: [[{ kind: "text" as const, value: "LOCAL_RESULT_ONLY", truncated: false }]],
        rowCount: 1,
        durationMs: 2,
        truncated: false,
        notices: [],
      },
    };
    render(<QueryDraftPanel {...p} seed={seed} execution={execution} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);

    await screen.findByRole("button", { name: "Send & generate SQL" });
    fireEvent.click(screen.getByRole("button", { name: "Send & generate SQL" }));
    expect(await screen.findByText("What counts as active?")).toBeVisible();

    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "Active means total > 0" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(p.mocks.prepareDiscovery).toHaveBeenCalledTimes(2));
    const secondInput = p.mocks.prepareDiscovery.mock.calls[1][0] as DiscoveryInput;
    expect(secondInput.task.question).toContain(seed.question);
    expect(secondInput.task.question).toContain("Active means total > 0");
    expect(secondInput.task.question).not.toContain("Follow-up request:");
    expect(JSON.stringify(secondInput)).not.toContain("LOCAL_RESULT_ONLY");
    expect(p.mocks.executeReadonlyQuery).not.toHaveBeenCalled();
  });

  it("redacts a personal alias and stops at preview even when automatic sending is approved", async () => {
    const p = setup();
    const order = p.snapshot.schemas[0].tables[1];
    const alias: PersonalAlias = { recordKey: "personal", alias: "达人商品", normalizedAlias: "达人商品",
      tableKey: objectId(order.key), enabled: true, sourceDisplayName: "fixture" };
    render(<SearchAliasesContext.Provider value={{ sourceId: p.snapshot.sourceId, records: [alias] }}>
      <QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />
    </SearchAliasesContext.Provider>);
    await act(async () => { await Promise.resolve(); queryAgentStore.setAutoSendApproved(p.snapshot.sourceId, true); });
    expect(queryAgentStore.getOrCreateSession(p.snapshot.sourceId).autoSendApproved).toBe(true);

    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "Count 达人商品 by month" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const confirm = await screen.findByRole("button", { name: "Send & generate SQL" });
    expect(p.mocks.runDiscovery).not.toHaveBeenCalled();
    expect(screen.getByText(/personal alias won’t be sent/i)).toBeVisible();
    expect(p.mocks.prepareDiscovery).toHaveBeenCalledTimes(1);
    const request = p.mocks.prepareDiscovery.mock.calls[0][0] as DiscoveryInput;
    expect(request.task.candidates).toEqual([order.key]);
    expect(request.task.question).toBe("Count the selected table by month");
    expect(screen.getByRole("textbox", { name: /request text to send/i })).toHaveValue(request.task.question);
    expect(request.replyLanguage?.currentQuestion).toBe("Count the selected table by month");
    fireEvent.click(confirm);
    await waitFor(() => expect(p.mocks.runDiscovery).toHaveBeenCalledTimes(1));
  });

  it("cancels in-flight remote request when submitting a new turn and discards late responses", async () => {
    const p = setup();
    let finish!: (r: DiscoveryResult) => void;
    p.mocks.runDiscovery.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<QueryDraftPanel {...p} seed={seed} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Send & generate SQL" }));
    await waitFor(() => expect(p.mocks.runDiscovery).toHaveBeenCalledTimes(1));
    const preview = await p.mocks.prepareDiscovery.mock.results[0].value as DiscoveryPreview;

    fireEvent.change(screen.getByLabelText("Question"), { target: { value: "Which tables relate to orders?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send follow-up" }));
    expect(p.mocks.cancelDiscovery).toHaveBeenCalledWith(preview.requestId);

    await act(async () => {
      finish({
        ...discoveryResult(preview),
        answer: { terms: [], meanings: [], rankings: [], interpretations: [], readingOrder: [], unknowns: [], sqlDraft: { sql, explanation: "Late answer", assumptions: [], clarification: [] } },
      });
      await Promise.resolve();
    });
    expect(screen.queryByText("Late answer")).toBeNull();
  });

  it("provides currentTable single-table and settings escape actions when multiple tables are selected", () => {
    const p = setup();
    p.settings.source!.ai.contextScope = "currentTable";
    const onOpenSettings = vi.fn();
    render(
      <QueryDraftPanel
        {...p}
        seed={{ ...seed, tables: reportSnapshot.schemas[0].tables.map((t) => t.key) }}
        onUseSql={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent("outside the configured AI scope");
    expect(screen.getByRole("button", { name: "Adjust AI scope" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Draft on public.orders" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Adjust AI scope" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(p.mocks.prepareDiscovery).not.toHaveBeenCalled();
  });

  it("supports batch execution Result 1 / Result 2 tabs, edited SQL attachment, and 60-point chart locating row 25", async () => {
    const p = setup("postgreSql");
    const sixtyPointResult: QueryExecutionResult = {
      queryId: "q-60",
      columns: [{ name: "day", databaseType: "VARCHAR" }, { name: "orders_count", databaseType: "BIGINT" }],
      rows: Array.from({ length: 30 }, (_, i) => [
        { kind: "text" as const, value: `2026-10-${String(i + 1).padStart(2, "0")}`, truncated: false },
        { kind: "number" as const, value: (i + 1) * 10 },
      ]),
      rowCount: 30,
      durationMs: 18,
      truncated: false,
      notices: [],
    };
    const secondResult: QueryExecutionResult = {
      queryId: "q-second",
      columns: [{ name: "goods_id", databaseType: "INT" }],
      rows: [[{ kind: "number" as const, value: 99 }]],
      rowCount: 1,
      durationMs: 5,
      truncated: false,
      notices: [],
    };
    let call = 0;
    p.mocks.executeReadonlyQuery.mockImplementation(() => Promise.resolve(call++ % 2 === 0 ? sixtyPointResult : secondResult));

    const { container } = render(<QueryPage {...p} runtimeKind="desktop" draftSeed={seed} />);
    await confirmPreparedSend();
    fireEvent.click(screen.getByRole("button", { name: "Review in editor" }));
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));

    // Edit the CodeMirror SQL into a 2-statement batch and run.
    const cmView = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => {
      cmView.dispatch({
        changes: {
          from: 0,
          to: cmView.state.doc.length,
          insert: "SELECT day, orders_count FROM public.orders; SELECT goods_id FROM public.orders;",
        },
      });
    });
    await waitFor(() => expect(loadQuerySession(queryWorkspaceKey(p.snapshot.sourceId)).draft).toContain("goods_id"));

    fireEvent.click(screen.getByRole("button", { name: /^Run/ }));
    await waitFor(() => expect(p.mocks.executeReadonlyQuery).toHaveBeenCalledTimes(2));

    // Agent-attached results should NOT show a duplicate "Add to AI canvas" button.
    expect(screen.queryByRole("button", { name: "Add to AI canvas" })).toBeNull();

    // Switch back to AI canvas -> verify edited SQL badge, Result 1 / Result 2 switching, and 30-point chart locating row 25!
    fireEvent.click(screen.getByRole("tab", { name: "AI canvas" }));
    expect(await screen.findByText("Result from edited SQL")).toBeVisible();
    const result1Tab = screen.getByRole("tab", { name: "Result 1" });
    const result2Tab = screen.getByRole("tab", { name: "Result 2" });
    expect(result1Tab).toHaveAttribute("aria-selected", "true");

    const point25 = await screen.findByRole("button", { name: "2026-10-25: 250" });
    fireEvent.click(point25);
    expect(await screen.findByRole("button", { name: "Close full table" })).toBeVisible();
    const focused = document.querySelector("tr[data-focused-row='true']");
    expect(focused).not.toBeNull();
    expect(focused?.textContent).toContain("2026-10-25");
    expect(focused?.textContent).toContain("250");

    // Switch to Result 2 tab and verify its single-value metric (99) without extra SQL/AI calls.
    fireEvent.click(result2Tab);
    expect(result2Tab).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("99")).toBeVisible();
    expect(p.mocks.executeReadonlyQuery).toHaveBeenCalledTimes(2);
    expect(p.mocks.runDiscovery).toHaveBeenCalledTimes(1);
  });

  it("translates placeholders live without losing typed text or triggering requests", () => {
    const p = setup();
    p.settings.source!.ai.enabled = false;
    function Localized({ language }: { language: "en" | "zhCn" }) {
      return <I18nProvider value={useI18n(language)}><QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} /></I18nProvider>;
    }
    const view = render(<Localized language="en" />);
    const initialEn = "Describe your question, e.g. count orders by month…";
    const initialZh = "描述你的业务问题，例如：按月统计订单数量…";
    fireEvent.change(screen.getByPlaceholderText(initialEn), { target: { value: "Show public.orders IDs" } });
    view.rerender(<Localized language="zhCn" />);
    expect(screen.getByPlaceholderText(initialZh)).toHaveValue("Show public.orders IDs");
    expect(p.mocks.prepareDiscovery).not.toHaveBeenCalled();
    expect(p.mocks.runDiscovery).not.toHaveBeenCalled();
  });

  it("keeps an over-limit follow-up editable without sending truncated context", async () => {
    const p = setup();
    render(<QueryDraftPanel {...p} seed={seed} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);
    await screen.findByRole("button", { name: "Send & generate SQL" });
    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "x".repeat(2000) } });
    fireEvent.click(screen.getByRole("button", { name: "Send follow-up" }));
    expect(screen.getAllByRole("alert").some((el) => el.textContent?.includes("context limit"))).toBe(true);
    expect(input).toHaveValue("x".repeat(2000));
    expect(p.mocks.prepareDiscovery).toHaveBeenCalledTimes(1);
  });

  it("runs read-only SQL directly in AI canvas without tab switching and auto-sends subsequent turns after session approval", async () => {
    const p = setup("postgreSql");
    const growthResult: QueryExecutionResult = {
      queryId: "q-growth",
      columns: [{ name: "day", databaseType: "VARCHAR" }, { name: "user_count", databaseType: "BIGINT" }],
      rows: [
        [{ kind: "text", value: "2026-11-12", truncated: false }, { kind: "number", value: 2 }],
        [{ kind: "text", value: "2026-11-18", truncated: false }, { kind: "number", value: 4 }],
      ],
      rowCount: 2,
      durationMs: 12,
      truncated: false,
      notices: [],
    };
    p.mocks.executeReadonlyQuery.mockResolvedValue(growthResult);

    render(<QueryPage {...p} runtimeKind="desktop" draftSeed={seed} />);
    // Turn 1: confirm once (remember-session checkbox is checked by default)
    await confirmPreparedSend();
    expect(p.mocks.runDiscovery).toHaveBeenCalledTimes(1);

    // Click "Run & view result" right inside the AI canvas (no Replace modal, no SQL editor switch!)
    fireEvent.click(screen.getByRole("button", { name: "Run & view result" }));
    await waitFor(() => expect(p.mocks.executeReadonlyQuery).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: "2026-11-18: 4" })).toBeVisible();
    // Should no longer say "Nothing has run", and re-running replaces the result cleanly without duplicate tabs
    expect(screen.queryByText("Nothing has run")).toBeNull();
    p.mocks.executeReadonlyQuery.mockResolvedValueOnce({ ...growthResult, queryId: "q-growth-2" });
    fireEvent.click(screen.getByRole("button", { name: "Run & view result" }));
    await waitFor(() => expect(p.mocks.executeReadonlyQuery).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("tab", { name: "Result 2" })).toBeNull();
    // Still on AI canvas tab
    expect(screen.getByRole("tab", { name: "AI canvas" })).toHaveAttribute("aria-selected", "true");

    // Turn 2: standalone new SQL question auto-sends without another confirmation click and does not glue Turn 1's question
    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "Count orders by status" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(p.mocks.runDiscovery).toHaveBeenCalledTimes(2));
    const secondInput = p.mocks.prepareDiscovery.mock.calls[1][0] as DiscoveryInput;
    expect(secondInput.task.question).toBe("Count orders by status");
  });

  it("pins the selected table into composer instead of sending a bare 'Draft SQL: table' prompt from find_tables", () => {
    const f = flowFixture();
    f.mocks.listRecentSnapshotIds.mockResolvedValue([f.snapshot.id]);
    render(<QueryDraftPanel {...f} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);

    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "当前和订单相关的有哪些表" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const canvas = screen.getByRole("region", { name: "AI canvas artifacts" });
    const ordersCard = within(canvas).getAllByRole("article").find((el) => within(el).queryByText("flow.orders"))!;
    fireEvent.click(within(ordersCard).getByRole("button", { name: "Draft SQL" }));

    // Pinned table chip appears above composer, focus returns to composer, and ZERO bogus remote preview is prepared!
    expect(screen.getByText("flow.orders", { selector: ".query-pinned-pill" })).toBeVisible();
    expect(input).toHaveAttribute("placeholder", expect.stringContaining("flow.orders"));
    expect(f.mocks.prepareDiscovery).not.toHaveBeenCalled();
    expect(f.mocks.runDiscovery).not.toHaveBeenCalled();
  });

  it("shows no-match guidance on Turn 1 for table-less chart asks, and inherits previous table when asked as a follow-up", async () => {
    const p = setup("postgreSql");
    render(<QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);

    // Turn 1 with no table mentioned -> must show clear guidance + Adjust context CTA (never an empty card!)
    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "画一张可视化的图表" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const canvas = screen.getByRole("region", { name: "AI canvas artifacts" });
    expect(within(canvas).getByText(/couldn’t find a clear match/i)).toBeVisible();
    expect(within(canvas).getByRole("button", { name: "Adjust context" })).toBeVisible();
    expect(document.querySelector(".query-topic-pill")).toBeNull();

    // Now ask a concrete SQL draft on orders, choose public.orders, confirm once, then follow up with "画一张可视化的图表"
    fireEvent.change(input, { target: { value: "按状态统计订单数量" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: /public\.orders/ }));
    await confirmPreparedSend();

    fireEvent.change(input, { target: { value: "画一张可视化的图表" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(p.mocks.runDiscovery).toHaveBeenCalledTimes(2));
    const secondInput = p.mocks.prepareDiscovery.mock.calls[1][0] as DiscoveryInput;
    expect(secondInput.task.candidates).toEqual([p.snapshot.schemas[0].tables[1].key]);
    expect(secondInput.task.question).toContain("按状态统计订单数量");
    expect(secondInput.task.question).toContain("画一张可视化的图表");
  });

  it("never renders empty cards for unmatched relationship queries and lets Turn 2 pivot after a 0-match draft", () => {
    const p = setup("postgreSql");
    render(<QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);

    const input = screen.getByLabelText("Question");
    // Turn 1: 0-match draft
    fireEvent.change(input, { target: { value: "画一张可视化的图表" } });
    fireEvent.keyDown(input, { key: "Enter" });
    // Turn 2: pivot to find_tables -> must NOT be hijacked into draft_sql
    fireEvent.change(input, { target: { value: "当前和订单相关的有哪些表" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(within(screen.getByRole("region", { name: "AI canvas artifacts" })).getByText(/Found 2 matching tables/)).toBeVisible();

    // Turn 3: relationship query matching 0 tables -> must show non-empty fallback notice
    fireEvent.change(input, { target: { value: "火星表和月亮表怎么关联" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const canvas = screen.getByRole("region", { name: "AI canvas artifacts" });
    expect(within(canvas).getByText(/No matching tables/i)).toBeVisible();
    expect(p.mocks.prepareDiscovery).not.toHaveBeenCalled();
  });

  it("redacts edited goal briefs before saving draftGoalBrief and merges matched personal aliases", async () => {
    const p = setup();
    const order = p.snapshot.schemas[0].tables[1];
    const alias: PersonalAlias = {
      recordKey: "personal-edit",
      alias: "达人商品",
      normalizedAlias: "达人商品",
      tableKey: objectId(order.key),
      enabled: true,
      sourceDisplayName: "fixture",
    };
    render(
      <SearchAliasesContext.Provider value={{ sourceId: p.snapshot.sourceId, records: [alias], ready: true }}>
        <QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />
      </SearchAliasesContext.Provider>,
    );
    await waitFor(() => expect(p.mocks.listRecentSnapshotIds).toHaveBeenCalled());

    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "Show public.orders IDs" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("button", { name: "Send & generate SQL" });

    const briefInput = screen.getByRole("textbox", { name: /request text to send/i });
    fireEvent.change(briefInput, { target: { value: "Count 达人商品 by month" } });
    fireEvent.click(screen.getByRole("button", { name: "Update preview" }));

    await waitFor(() => expect(p.mocks.prepareDiscovery).toHaveBeenCalledTimes(2));
    const secondReq = p.mocks.prepareDiscovery.mock.calls[1][0] as DiscoveryInput;
    expect(secondReq.task.question).toBe("Count the selected table by month");
    expect(secondReq.task.question).not.toContain("达人商品");
    expect(p.mocks.runDiscovery).not.toHaveBeenCalled();

    const turn = queryAgentStore.getSession(p.snapshot.sourceId)?.turns.at(-1);
    expect(turn?.draftGoalBrief).toBe("Count the selected table by month");
    expect(turn?.personalAliasUsed).toBe(true);
    expect(turn?.privateAliases?.some((item) => item.normalizedAlias === "达人商品")).toBe(true);
  });

  it("inherits redacted requestText and personalAliasUsed on refinement follow-ups without autoSend", async () => {
    const p = setup();
    const order = p.snapshot.schemas[0].tables[1];
    const alias: PersonalAlias = {
      recordKey: "personal-followup",
      alias: "达人商品",
      normalizedAlias: "达人商品",
      tableKey: objectId(order.key),
      enabled: true,
      sourceDisplayName: "fixture",
    };
    render(
      <SearchAliasesContext.Provider value={{ sourceId: p.snapshot.sourceId, records: [alias], ready: true }}>
        <QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />
      </SearchAliasesContext.Provider>,
    );
    await waitFor(() => expect(p.mocks.listRecentSnapshotIds).toHaveBeenCalled());
    act(() => { queryAgentStore.setAutoSendApproved(p.snapshot.sourceId, true); });

    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "Count 达人商品 by month" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await confirmPreparedSend();
    expect(p.mocks.runDiscovery).toHaveBeenCalledTimes(1);

    // Follow-up refinement does not contain the alias itself, yet must build from redacted requestText and stop at preview.
    fireEvent.change(input, { target: { value: "只看最近30天" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(p.mocks.prepareDiscovery).toHaveBeenCalledTimes(2));
    await screen.findByRole("button", { name: "Send & generate SQL" });
    expect(p.mocks.runDiscovery).toHaveBeenCalledTimes(1);

    const followUpReq = p.mocks.prepareDiscovery.mock.calls[1][0] as DiscoveryInput;
    expect(followUpReq.task.question).toContain("Count the selected table by month");
    expect(followUpReq.task.question).toContain("只看最近30天");
    expect(followUpReq.task.question).not.toContain("达人商品");
    expect(queryAgentStore.getSession(p.snapshot.sourceId)?.turns.at(-1)?.personalAliasUsed).toBe(true);
  });

  it("redacts tier-3 substring seed aliases and forces manual preview even with autoSendApproved", async () => {
    const p = setup();
    const order = p.snapshot.schemas[0].tables[1];
    const tier3Seed: QueryDraftSeed = {
      ...seed,
      question: "人商品",
      root: order.key,
      tables: [order.key],
      privateAliases: [
        { recordKey: "personal-tier3", alias: "达人商品", normalizedAlias: "达人商品", tableKey: objectId(order.key), enabled: true, sourceDisplayName: "fixture" },
        { recordKey: "personal-tier3", alias: "达人商品", normalizedAlias: "人商品", tableKey: objectId(order.key), enabled: true, sourceDisplayName: "fixture" },
      ],
    };
    queryAgentStore.setAutoSendApproved(p.snapshot.sourceId, true);
    render(
      <SearchAliasesContext.Provider value={{ sourceId: p.snapshot.sourceId, records: [tier3Seed.privateAliases![0]], ready: true }}>
        <QueryDraftPanel {...p} seed={tier3Seed} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />
      </SearchAliasesContext.Provider>,
    );
    await screen.findByRole("button", { name: "Send & generate SQL" });
    expect(p.mocks.runDiscovery).not.toHaveBeenCalled();
    const req = p.mocks.prepareDiscovery.mock.calls[0][0] as DiscoveryInput;
    expect(req.task.question).not.toContain("人商品");
    expect(req.replyLanguage?.currentQuestion).not.toContain("人商品");
    expect(queryAgentStore.getSession(p.snapshot.sourceId)?.turns.at(-1)?.personalAliasUsed).toBe(true);
  });

  it("fails closed when latest snapshot verification rejects or returns empty list", async () => {
    const failed = setup();
    failed.mocks.listRecentSnapshotIds.mockRejectedValue(new Error("sqlite busy"));
    const view1 = render(<QueryDraftPanel {...failed} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);

    // Submit immediately before rejection settles, then verify zero remote calls and historicalSnapshot failure.
    const input1 = screen.getByLabelText("Question");
    fireEvent.change(input1, { target: { value: "Show public.orders IDs" } });
    fireEvent.keyDown(input1, { key: "Enter" });
    await waitFor(() => expect(screen.getAllByRole("alert").some((el) => /Unable to verify/i.test(el.textContent ?? ""))).toBe(true));
    // The alert can render before the effect settles the pending turn.
    await waitFor(() => {
      expect(queryAgentStore.getSession(failed.snapshot.sourceId)?.turns.at(-1)?.blockedCode).toBe("historicalSnapshot");
    });
    expect(failed.mocks.prepareDiscovery).not.toHaveBeenCalled();
    expect(failed.mocks.runDiscovery).not.toHaveBeenCalled();
    view1.unmount();

    clearQuerySessions();
    const empty = setup();
    empty.mocks.listRecentSnapshotIds.mockResolvedValue([]);
    render(<QueryDraftPanel {...empty} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />);
    await screen.findByText(/^Historical snapshot /);
    expect(empty.mocks.listRecentSnapshotIds).toHaveBeenCalled();

    const input2 = screen.getByLabelText("Question");
    fireEvent.change(input2, { target: { value: "Show public.orders IDs" } });
    fireEvent.keyDown(input2, { key: "Enter" });
    expect(empty.mocks.prepareDiscovery).not.toHaveBeenCalled();
    expect(empty.mocks.runDiscovery).not.toHaveBeenCalled();
    expect(queryAgentStore.getSession(empty.snapshot.sourceId)?.turns.at(-1)?.blockedCode).toBe("historicalSnapshot");
  });

  it("blocks autoSend while personal aliases query is not ready and invalidates binding when aliases change", async () => {
    const p = setup();
    const order = p.snapshot.schemas[0].tables[1];
    const alias: PersonalAlias = {
      recordKey: "alias-bind",
      alias: "达人商品",
      normalizedAlias: "达人商品",
      tableKey: objectId(order.key),
      enabled: true,
      sourceDisplayName: "fixture",
    };
    const keyEmpty = computeSessionBindingKey(p.snapshot, p.settings, p.semantics, []);
    const keyWithAlias = computeSessionBindingKey(p.snapshot, p.settings, p.semantics, [alias]);
    expect(keyWithAlias).not.toBe(keyEmpty);

    const view = render(
      <SearchAliasesContext.Provider value={{ sourceId: p.snapshot.sourceId, records: [], ready: false }}>
        <QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />
      </SearchAliasesContext.Provider>,
    );
    await waitFor(() => expect(p.mocks.listRecentSnapshotIds).toHaveBeenCalled());
    act(() => { queryAgentStore.setAutoSendApproved(p.snapshot.sourceId, true); });

    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "Show public.orders IDs" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const send = await screen.findByRole("button", { name: "Send & generate SQL" });
    expect(send).toBeDisabled();
    expect(screen.getByText("Checking personal aliases before sending…")).toBeInTheDocument();
    expect(p.mocks.runDiscovery).not.toHaveBeenCalled();

    const retry = vi.fn();
    view.rerender(
      <SearchAliasesContext.Provider value={{ sourceId: p.snapshot.sourceId, records: [], ready: false, failed: true, retry }}>
        <QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />
      </SearchAliasesContext.Provider>,
    );
    expect(screen.getByText("Personal aliases could not be loaded.")).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("region", { name: "Discovery request scope" })).getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledOnce();

    // Updating personal aliases changes the session binding key, expiring preview and clearing autoSendApproved.
    view.rerender(
      <SearchAliasesContext.Provider value={{ sourceId: p.snapshot.sourceId, records: [alias], ready: true }}>
        <QueryDraftPanel {...p} onUseSql={vi.fn()} onOpenSettings={vi.fn()} />
      </SearchAliasesContext.Provider>,
    );
    await waitFor(() => expect(queryAgentStore.getSession(p.snapshot.sourceId)?.autoSendApproved).toBe(false));
    expect(queryAgentStore.getSession(p.snapshot.sourceId)?.turns.at(-1)?.remote.phase).toBe("expired");
  });

  it("applies endpoint-aware boundaries and bounded secondary collision redaction in search-aliases", () => {
    const mkAlias = (alias: string): PersonalAlias => ({
      recordKey: alias,
      alias,
      normalizedAlias: alias.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase(),
      tableKey: '["public","orders"]',
      enabled: true,
      sourceDisplayName: "fixture",
    });

    // Accented and punctuated aliases use word boundaries only on word-character endpoints.
    const cafe = mkAlias("café");
    expect(matchingPersonalAliases("Count CAFÉ orders", [cafe])).toHaveLength(1);
    expect(matchingPersonalAliases("Count decaféinated orders", [cafe])).toHaveLength(0);
    expect(redactPersonalAliasText("Count CAFÉ orders", [cafe], "the selected table")).toBe("Count the selected table orders");
    expect(redactPersonalAliasText("Count decaféinated orders", [cafe], "the selected table")).toBe("Count decaféinated orders");

    const vipUser = mkAlias("vip-user");
    expect(matchingPersonalAliases("Count vip-user orders", [vipUser])).toHaveLength(1);
    expect(matchingPersonalAliases("Count vip-users orders", [vipUser])).toHaveLength(0);
    expect(matchingPersonalAliases("Count myvip-user orders", [vipUser])).toHaveLength(0);

    const cpp = mkAlias("c++");
    expect(matchingPersonalAliases("use c++ now", [cpp])).toHaveLength(1);
    expect(matchingPersonalAliases("use abc++ now", [cpp])).toHaveLength(0);
    expect(matchingPersonalAliases("查c++代码", [cpp])).toHaveLength(1);

    const hashVip = mkAlias("#vip");
    expect(matchingPersonalAliases("查#vip订单", [hashVip])).toHaveLength(1);
    expect(matchingPersonalAliases("查#vips订单", [hashVip])).toHaveLength(0);

    // Secondary collision check: replacement + neighbor forms another alias.
    const a1 = mkAlias("达人");
    const a2 = mkAlias("count the selected table");
    const redacted1 = redactPersonalAliasText("Count 达人", [a1, a2], "the selected table");
    expect(redacted1.toLowerCase()).not.toContain("达人");
    expect(redacted1.toLowerCase()).not.toContain("count the selected table");

    // Space-join secondary collision: removing middle alias joins left + right into another alias.
    const mid = mkAlias("foo");
    const joined = mkAlias("count bar");
    const repCollision = mkAlias("the selected table");
    const redacted2 = redactPersonalAliasText("Count foo bar", [mid, joined, repCollision], "the selected table");
    expect(redacted2.toLowerCase()).not.toContain("foo");
    expect(redacted2.toLowerCase().replace(/\s+/g, " ")).not.toContain("count bar");
  });

  it("shows collapsible auditable local context toggle, uses it for close tie-breaking, allows one-click opt-out, and keeps personal aliases isolated", async () => {
    const base = setup("postgreSql");
    const ledgerTables = [
      { ...diagramTable("ledger_legacy", [diagramColumn("id"), diagramColumn("amount")]), comment: "Settlement payout ledger" },
      { ...diagramTable("ledger_active", [diagramColumn("id"), diagramColumn("amount")]), comment: "Settlement payout ledger" },
    ];
    const snapshot = {
      ...base.snapshot,
      schemas: [{ name: "public", views: [], enums: [], tables: ledgerTables }],
    };
    const settings = {
      ...base.settings,
      source: {
        ...base.settings.source!,
        ai: { ...base.settings.source!.ai, includeComments: true },
      },
    };
    const semantics = { ...base.semantics, logicalRelationships: [], domainGroups: [], knowledge: [] };
    const privateAlias: PersonalAlias = {
      recordKey: "secret-alias-1",
      alias: "机密黑话表",
      normalizedAlias: "机密黑话表",
      tableKey: objectId(ledgerTables[1].key),
      enabled: true,
      sourceDisplayName: "fixture",
    };

    recordWorkingTable(snapshot.sourceId, objectId(ledgerTables[1].key));

    render(
      <LocalAdaptationEnabled.Provider value={true}>
        <SearchAliasesContext.Provider value={{ sourceId: snapshot.sourceId, records: [privateAlias], ready: true }}>
          <QueryDraftPanel
            platform={base.platform}
            snapshot={snapshot}
            settings={settings}
            semantics={semantics}
            onUseSql={vi.fn()}
            onOpenSettings={vi.fn()}
          />
        </SearchAliasesContext.Provider>
      </LocalAdaptationEnabled.Provider>,
    );

    const toggle = await screen.findByLabelText("Reference local frequent tables & working set");
    expect(toggle).toBeChecked();
    expect(screen.getByText("Local tables (1)")).toBeTruthy();
    // Local context preview only contains verified physical table names, never personal aliases.
    const localDetails = screen.getByText("Local tables (1)").closest("details")!;
    expect(localDetails.textContent).toContain("public.ledger_active");
    expect(localDetails.textContent).not.toContain("机密黑话表");

    // With local context enabled, close-score ambiguity resolves to working table and shows transparent audit disclosure.
    const input = screen.getByLabelText("Question");
    fireEvent.change(input, { target: { value: "Summarize settlement payout" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("button", { name: "Send & generate SQL" });
    expect(screen.getByText("Referenced local working set / frequent tables")).toBeTruthy();
    expect(base.mocks.prepareDiscovery).toHaveBeenCalledTimes(1);
    const preparedArg = base.mocks.prepareDiscovery.mock.calls[0]?.[0] as DiscoveryInput;
    expect(preparedArg.task.candidates).toEqual([ledgerTables[1].key]);

    // Toggling local context off for the session reverts to clarification on a new conversation.
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    fireEvent.click(screen.getByLabelText("Reference local frequent tables & working set"));
    expect(screen.getByLabelText("Reference local frequent tables & working set")).not.toBeChecked();
    fireEvent.change(input, { target: { value: "Summarize settlement payout" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("A little more context")).toBeTruthy();
  });
});
