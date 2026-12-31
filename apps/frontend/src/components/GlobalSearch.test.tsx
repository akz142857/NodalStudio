import { createRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: tauriMocks.isTauri,
  invoke: tauriMocks.invoke,
}));

import { createTranslator } from "../i18n";
import type { SearchAssetLink } from "../graph/asset-links";
import { objectId } from "../graph/snapshot-search-index";
import { LocalAdaptationEnabled } from "../platform/local-adaptation";
import { LocalSemanticEnabled, SEMANTIC_RECALL_DEBOUNCE_MS } from "../platform/local-semantic";
import { SearchAliasesContext, type PersonalAlias } from "../platform/search-aliases";
import { clearWorkingSet, recordWorkingTable } from "../platform/working-set";
import { reportSnapshot } from "../test/schema-report-fixture";
import { GlobalSearch, type GlobalSearchProps } from "./GlobalSearch";
import { createSchemaSearchStore } from "./schema-search-store";

afterEach(() => {
  cleanup();
  clearWorkingSet();
  tauriMocks.isTauri.mockReset();
  tauriMocks.isTauri.mockReturnValue(false);
  tauriMocks.invoke.mockReset();
  vi.useRealTimers();
});

const [customers, orders] = reportSnapshot.schemas[0].tables;
const label = (name: string) => new RegExp(name, "i");

function tableSearchProps() {
  return {
    store: createSchemaSearchStore(), inputRef: createRef<HTMLInputElement>(), snapshot: reportSnapshot,
    context: { includeComments: false }, showActions: true, canOpenInQuery: true, t: createTranslator("en"),
    onPreviewTable: vi.fn(), onLocate: vi.fn(), onOpenInQuery: vi.fn(), onShowRelated: vi.fn(),
  } satisfies GlobalSearchProps;
}

it("previews the selected schema on Enter and the clicked row on click, independently of the other actions", () => {
  const props = tableSearchProps();
  render(<GlobalSearch {...props} />);
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "orders" } });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  const archivedOrders = reportSnapshot.schemas[1].tables[0];
  expect(screen.getByRole("option", { name: /orders archive/, selected: true })).toBeVisible();
  expect(input).toHaveAccessibleDescription("archive.orders Press Enter to preview data");
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(props.onPreviewTable).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(props.onPreviewTable).toHaveBeenCalledWith(expect.objectContaining({ table: archivedOrders }));
  fireEvent.click(screen.getByRole("option", { name: /orders public/ }));
  expect(props.onPreviewTable).toHaveBeenLastCalledWith(expect.objectContaining({ table: orders }));
  expect(props.onLocate).not.toHaveBeenCalled();

  fireEvent.pointerMove(screen.getByRole("option", { name: /orders archive/ }));
  fireEvent.click(screen.getByRole("button", { name: "Locate in Model" }));
  expect(props.onLocate).toHaveBeenCalledWith(expect.objectContaining({ table: archivedOrders }));
  fireEvent.click(screen.getByRole("button", { name: "Use in Query" }));
  expect(props.onOpenInQuery).toHaveBeenCalledWith(expect.objectContaining({ table: archivedOrders }));
  fireEvent.click(screen.getByRole("button", { name: "View relationships" }));
  expect(props.onShowRelated).toHaveBeenCalledWith(archivedOrders);
  expect(props.onPreviewTable).toHaveBeenCalledTimes(2);
});

it("shows both schemas for a shared alias and keeps the alias when previewing or using it in a query", () => {
  const props = tableSearchProps();
  const archivedOrders = reportSnapshot.schemas[1].tables[0];
  const records = [orders, archivedOrders].map((table): PersonalAlias => ({
    alias: "交易", normalizedAlias: "交易", tableKey: objectId(table.key), recordKey: table.key.schema,
    enabled: true, sourceDisplayName: reportSnapshot.database.name,
  }));
  render(<SearchAliasesContext.Provider value={{ sourceId: reportSnapshot.sourceId, records }}>
    <GlobalSearch {...props} onSaveAlias={vi.fn()} t={createTranslator("zh-CN")} />
  </SearchAliasesContext.Provider>);
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "交易" } });
  expect(screen.getByRole("option", { name: /orders public · 别名 · 交易/ })).toBeVisible();
  fireEvent.pointerMove(screen.getByRole("option", { name: /orders archive · 别名 · 交易/ }));
  expect(input).toHaveAccessibleDescription("archive.orders 按 Enter 预览数据");
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "用于查询" }));
  const expected = { table: archivedOrders, alias: "交易" };
  expect(props.onPreviewTable).toHaveBeenCalledWith(expect.objectContaining(expected));
  expect(props.onOpenInQuery).toHaveBeenCalledWith(expect.objectContaining(expected));
  fireEvent.click(screen.getByRole("button", { name: "定位到模型" }));
  expect(props.onLocate).toHaveBeenCalledWith(expect.objectContaining(expected));
});

it("previews frequent tables and restores model navigation when the preview handler is removed", () => {
  const props = tableSearchProps();
  const context = { ...props.context, workingSetScores: new Map([[objectId(customers.key), 1]]) };
  const { rerender } = render(<GlobalSearch {...props} context={context} />);
  const input = screen.getByRole("combobox");
  fireEvent.focus(input);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(props.onPreviewTable).toHaveBeenCalledWith(expect.objectContaining({ table: customers }));
  expect(screen.getByRole("button", { name: "Locate in Model" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Use in Query" })).toBeNull();

  rerender(<GlobalSearch {...props} context={context} onPreviewTable={undefined} />);
  fireEvent.change(input, { target: { value: "customer" } });
  expect(input).not.toHaveAttribute("aria-describedby");
  expect(screen.queryByRole("button", { name: "Locate in Model" })).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.click(screen.getByRole("option", { name: /customers.*public/ }));
  expect(props.onLocate).toHaveBeenCalledTimes(2);
  expect(props.onPreviewTable).toHaveBeenCalledTimes(1);
});

it("binds and undoes the explicitly targeted row after pointer moves", async () => {
  const snapshot = {
    ...reportSnapshot, schemas: [{ ...reportSnapshot.schemas[0], tables: [customers, orders].map((table) => ({ ...table, comment: "客户明细" })) }],
  };
  const alias: PersonalAlias = { alias: "客户明细", normalizedAlias: "客户明细", tableKey: objectId(orders.key),
    recordKey: "record", enabled: true, sourceDisplayName: snapshot.database.name };
  const onSaveAlias = vi.fn().mockResolvedValue(alias);
  const onUndoAlias = vi.fn().mockResolvedValue(undefined);
  const store = createSchemaSearchStore();
  const inputRef = createRef<HTMLInputElement>();
  const onLocate = vi.fn<GlobalSearchProps["onLocate"]>();
  function Harness() {
    const [records, setRecords] = useState<PersonalAlias[]>([]);
    return <SearchAliasesContext.Provider value={{ sourceId: snapshot.sourceId, records }}>
      <GlobalSearch store={store} inputRef={inputRef} snapshot={snapshot}
        context={{ includeComments: true }} showActions={false} canOpenInQuery={false} t={createTranslator("en")}
        onLocate={onLocate} onShowRelated={vi.fn()} onOpenInQuery={vi.fn()}
        onSaveAlias={async (input) => {
          await onSaveAlias(input);
          setRecords([alias]);
          return alias;
        }} onUndoAlias={async (sourceId, key) => {
          await onUndoAlias(sourceId, key);
          setRecords([]);
        }} />
    </SearchAliasesContext.Provider>;
  }
  render(<Harness />);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "客户明细" } });
  fireEvent.pointerMove(screen.getByRole("option", { name: label("customers") }));
  fireEvent.pointerMove(screen.getByRole("option", { name: label("orders") }));
  fireEvent.click(screen.getByRole("button", { name: "Save alias for public.orders" }));
  expect(onSaveAlias).toHaveBeenCalledWith(expect.objectContaining({ tableKey: objectId(orders.key), alias: "客户明细" }));
  const undo = await screen.findByRole("button", { name: "Undo" });
  expect(screen.getByRole("option", { name: /orders.*客户明细/i, selected: true })).toBeVisible();
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
  expect(onLocate.mock.lastCall?.[0].table.key).toEqual(orders.key);
  fireEvent.click(undo);
  await waitFor(() => expect(onUndoAlias).toHaveBeenCalledWith(snapshot.sourceId, "record"));
  expect(screen.getByRole("option", { name: /orders/i, selected: true })).toBeVisible();
});

it("does not display a previous database alias after the visible snapshot changes", () => {
  const alias: PersonalAlias = { alias: "达人商品", normalizedAlias: "达人商品", tableKey: objectId(orders.key),
    recordKey: "record", enabled: true, sourceDisplayName: reportSnapshot.database.name };
  const source = { sourceId: reportSnapshot.sourceId, records: [alias] };
  const props = { store: createSchemaSearchStore(), inputRef: createRef<HTMLInputElement>(), context: { includeComments: false },
    showActions: false, canOpenInQuery: false, t: createTranslator("en"), onLocate: vi.fn(), onShowRelated: vi.fn(),
    onOpenInQuery: vi.fn(), onSaveAlias: vi.fn() };
  const result = render(<SearchAliasesContext.Provider value={source}><GlobalSearch {...props} snapshot={reportSnapshot} /></SearchAliasesContext.Provider>);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "达人" } });
  expect(screen.getByRole("option", { name: label("orders") })).toBeVisible();
  result.rerender(<SearchAliasesContext.Provider value={source}>
    <GlobalSearch {...props} snapshot={{ ...reportSnapshot, sourceId: "different-source", id: "other" }} />
  </SearchAliasesContext.Provider>);
  expect(screen.queryByRole("option", { name: label("orders") })).toBeNull();
});

it("closes the search panel when clicking outside an open row context menu", () => {
  const snapshot = {
    ...reportSnapshot,
    schemas: [{ ...reportSnapshot.schemas[0], tables: [customers, orders].map((table) => ({ ...table, comment: "客户明细" })) }],
  };
  const store = createSchemaSearchStore();
  render(
    <div>
      <button type="button">Outside</button>
      <GlobalSearch store={store} inputRef={createRef<HTMLInputElement>()} snapshot={snapshot}
        context={{ includeComments: true }} showActions={false} canOpenInQuery={false} t={createTranslator("en")}
        onLocate={vi.fn()} onShowRelated={vi.fn()} onOpenInQuery={vi.fn()} onSaveAlias={vi.fn()} />
    </div>,
  );
  const input = screen.getByRole("combobox");
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "客户明细" } });
  const option = screen.getByRole("option", { name: label("customers") });
  fireEvent.contextMenu(option, { clientX: 20, clientY: 20 });
  expect(screen.getByRole("menu")).toBeVisible();
  fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("allows aliases for disabled duplicates and dotless schema prefixes, clears status on input change, and restores focus after keyboard save/undo", async () => {
  const snapshot = {
    ...reportSnapshot,
    schemas: [{ ...reportSnapshot.schemas[0], tables: [customers, orders].map((table) => ({ ...table, comment: "客户明细" })) }],
  };
  const disabledAlias: PersonalAlias = {
    alias: "pub", normalizedAlias: "pub", tableKey: objectId(customers.key),
    recordKey: "disabled-1", enabled: false, sourceDisplayName: snapshot.database.name,
  };
  const savedAlias: PersonalAlias = {
    alias: "pub", normalizedAlias: "pub", tableKey: objectId(customers.key),
    recordKey: "saved-1", enabled: true, sourceDisplayName: snapshot.database.name,
  };
  const onSaveAlias = vi.fn().mockResolvedValue(savedAlias);
  const onUndoAlias = vi.fn().mockResolvedValue(undefined);
  const inputRef = createRef<HTMLInputElement>();
  const store = createSchemaSearchStore();
  render(
    <SearchAliasesContext.Provider value={{ sourceId: snapshot.sourceId, records: [disabledAlias] }}>
      <GlobalSearch store={store} inputRef={inputRef} snapshot={snapshot}
        context={{ includeComments: true }} showActions={false} canOpenInQuery={false} t={createTranslator("en")}
        onLocate={vi.fn()} onShowRelated={vi.fn()} onOpenInQuery={vi.fn()}
        onSaveAlias={onSaveAlias} onUndoAlias={onUndoAlias} />
    </SearchAliasesContext.Provider>,
  );
  const input = screen.getByRole("combobox");
  // "pub" is a dotless prefix of schema "public" and matches a disabled alias, so saving is still allowed.
  fireEvent.change(input, { target: { value: "pub" } });
  const saveButton = screen.getByRole("button", { name: "Save alias for public.customers" });
  saveButton.focus();
  expect(saveButton).toHaveFocus();
  fireEvent.click(saveButton);
  const undoButton = await screen.findByRole("button", { name: "Undo" });
  // Save button unmounted -> focus returns to input.
  expect(input).toHaveFocus();
  // Undo via keyboard (button focused) -> Undo button unmounts -> focus returns to input.
  undoButton.focus();
  expect(undoButton).toHaveFocus();
  fireEvent.click(undoButton);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).toBeNull());
  expect(input).toHaveFocus();
  // Typing clears error/saved state.
  onSaveAlias.mockRejectedValueOnce(new Error("boom"));
  fireEvent.click(screen.getByRole("button", { name: "Save alias for public.customers" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("boom");
  fireEvent.change(input, { target: { value: "public.cust" } });
  expect(screen.queryByRole("alert")).toBeNull();
  // With a dot, "public.cust" is a qualified name prefix -> saving alias is suppressed.
  expect(screen.queryByRole("button", { name: /Save alias/ })).toBeNull();
});

it("displays soft asset-link explanations for saved queries and code references in English and Chinese", () => {
  const assetLinks: SearchAssetLink[] = [
    {
      kind: "savedQuery",
      tableKey: objectId(orders.key),
      label: "达人商品退货日报",
      normalizedTerms: ["达人商品退货日报"],
    },
    {
      kind: "code",
      tableKey: objectId(customers.key),
      label: "src/services/customerRepo.ts",
      symbol: "CustomerRepo",
      normalizedTerms: ["customerrepo", "客诉服务"],
    },
  ];

  const zhRender = render(
    <GlobalSearch
      store={createSchemaSearchStore()}
      inputRef={createRef<HTMLInputElement>()}
      snapshot={reportSnapshot}
      context={{ includeComments: false, assetLinks }}
      showActions={false}
      canOpenInQuery={false}
      t={createTranslator("zh-CN")}
      onLocate={vi.fn()}
      onShowRelated={vi.fn()}
      onOpenInQuery={vi.fn()}
    />,
  );
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "达人商品" } });
  expect(screen.getByRole("option", { name: /orders.*来自常用查询 · 达人商品退货日报/i })).toBeVisible();
  expect(screen.getAllByText("来自常用查询 · 达人商品退货日报")).toHaveLength(2);
  expect(screen.queryByRole("alert")).toBeNull();

  fireEvent.change(input, { target: { value: "客诉服务" } });
  expect(screen.getByRole("option", { name: /customers.*来自代码引用 · src\/services\/customerRepo\.ts · CustomerRepo/i })).toBeVisible();
  zhRender.unmount();

  render(
    <GlobalSearch
      store={createSchemaSearchStore()}
      inputRef={createRef<HTMLInputElement>()}
      snapshot={reportSnapshot}
      context={{ includeComments: false, assetLinks }}
      showActions={false}
      canOpenInQuery={false}
      t={createTranslator("en")}
      onLocate={vi.fn()}
      onShowRelated={vi.fn()}
      onOpenInQuery={vi.fn()}
    />,
  );
  const enInput = screen.getByRole("combobox");
  fireEvent.change(enInput, { target: { value: "达人商品" } });
  expect(screen.getAllByText("From saved query · 达人商品退货日报")).toHaveLength(2);
  fireEvent.change(enInput, { target: { value: "customerrepo" } });
  expect(screen.getAllByText("From code reference · src/services/customerRepo.ts · CustomerRepo")).toHaveLength(2);
});

it("short-circuits working set tables when LocalAdaptationEnabled is false", () => {
  recordWorkingTable(reportSnapshot.sourceId, objectId(orders.key));
  const store = createSchemaSearchStore();
  const rendered = render(
    <LocalAdaptationEnabled.Provider value={false}>
      <GlobalSearch
        store={store}
        inputRef={createRef<HTMLInputElement>()}
        snapshot={reportSnapshot}
        context={{ includeComments: false }}
        showActions={false}
        canOpenInQuery={false}
        t={createTranslator("en")}
        onLocate={vi.fn()}
        onShowRelated={vi.fn()}
        onOpenInQuery={vi.fn()}
      />
    </LocalAdaptationEnabled.Provider>,
  );
  fireEvent.focus(screen.getByRole("combobox"));
  expect(screen.queryByRole("option", { name: label("orders") })).toBeNull();

  rendered.rerender(
    <LocalAdaptationEnabled.Provider value={true}>
      <GlobalSearch
        store={store}
        inputRef={createRef<HTMLInputElement>()}
        snapshot={reportSnapshot}
        context={{ includeComments: false }}
        showActions={false}
        canOpenInQuery={false}
        t={createTranslator("en")}
        onLocate={vi.fn()}
        onShowRelated={vi.fn()}
        onOpenInQuery={vi.fn()}
      />
    </LocalAdaptationEnabled.Provider>,
  );
  expect(screen.getByRole("option", { name: label("orders") })).toBeVisible();
});

it("renders soft semantic recall labels in zh-CN and en, appends tier-5 results via IPC, and skips IPC when tiers 0-4 already have 10 matches", async () => {
  vi.useFakeTimers();
  tauriMocks.isTauri.mockReturnValue(true);
  tauriMocks.invoke.mockImplementation((command: string) => {
    if (command === "semantic_index_search") {
      return Promise.resolve([{ tableKey: objectId(orders.key), score: 0.87 }]);
    }
    return Promise.resolve([]);
  });

  // 1. Fewer than 10 matches in tiers 0-4 -> invokes semantic_index_search and shows soft labels in zh-CN.
  const zhRender = render(
    <LocalSemanticEnabled.Provider value={true}>
      <GlobalSearch
        store={createSchemaSearchStore()}
        inputRef={createRef<HTMLInputElement>()}
        snapshot={reportSnapshot}
        context={{ includeComments: false }}
        showActions={false}
        canOpenInQuery={false}
        t={createTranslator("zh-CN")}
        onLocate={vi.fn()}
        onShowRelated={vi.fn()}
        onOpenInQuery={vi.fn()}
      />
    </LocalSemanticEnabled.Provider>,
  );
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "达人商品" } });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SEMANTIC_RECALL_DEBOUNCE_MS);
    await Promise.resolve();
  });
  expect(tauriMocks.invoke).toHaveBeenCalledWith("semantic_index_search", {
    input: { sourceId: reportSnapshot.sourceId, snapshotId: reportSnapshot.id, query: "达人商品", limit: 10 },
  });
  expect(screen.getByRole("option", { name: /orders.*语义相近/i })).toBeVisible();
  expect(screen.getAllByText("语义相近")).toHaveLength(2);
  expect(screen.queryByRole("alert")).toBeNull();
  zhRender.unmount();

  // 2. English soft label ("Semantically related") via semanticHits context.
  const enRender = render(
    <GlobalSearch
      store={createSchemaSearchStore()}
      inputRef={createRef<HTMLInputElement>()}
      snapshot={reportSnapshot}
      context={{ includeComments: false, semanticHits: [{ tableKey: objectId(orders.key), score: 0.81 }] }}
      showActions={false}
      canOpenInQuery={false}
      t={createTranslator("en")}
      onLocate={vi.fn()}
      onShowRelated={vi.fn()}
      onOpenInQuery={vi.fn()}
    />,
  );
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "creator goods" } });
  expect(screen.getByRole("option", { name: /orders.*Semantically related/i })).toBeVisible();
  expect(screen.getAllByText("Semantically related")).toHaveLength(2);
  enRender.unmount();

  // 3. When tiers 0-4 already fill all 10 slots, semantic_index_search must NOT be called.
  tauriMocks.invoke.mockClear();
  const tenTables = Array.from({ length: 10 }, (_, index) => ({
    ...orders,
    key: { ...orders.key, name: `order_batch_${index}` },
  }));
  const fullSnapshot = {
    ...reportSnapshot,
    schemas: [{ ...reportSnapshot.schemas[0], tables: tenTables }],
  };
  render(
    <LocalSemanticEnabled.Provider value={true}>
      <GlobalSearch
        store={createSchemaSearchStore()}
        inputRef={createRef<HTMLInputElement>()}
        snapshot={fullSnapshot}
        context={{ includeComments: false }}
        showActions={false}
        canOpenInQuery={false}
        t={createTranslator("en")}
        onLocate={vi.fn()}
        onShowRelated={vi.fn()}
        onOpenInQuery={vi.fn()}
      />
    </LocalSemanticEnabled.Provider>,
  );
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "order_batch" } });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SEMANTIC_RECALL_DEBOUNCE_MS + 50);
    await Promise.resolve();
  });
  expect(screen.getAllByRole("option")).toHaveLength(10);
  expect(tauriMocks.invoke).not.toHaveBeenCalledWith("semantic_index_search", expect.anything());
});

it("renders GitHub URL inside the unified listbox and supports ArrowDown/ArrowUp cycling back to it", () => {
  const onOpenGitHubUrl = vi.fn();
  const onLocate = vi.fn();
  const snapshot = {
    ...reportSnapshot,
    schemas: [
      {
        ...reportSnapshot.schemas[0],
        tables: [
          { ...customers, comment: "https://github.com/acme/nodal/pull/77" },
          { ...orders, comment: "https://github.com/acme/nodal/pull/77" },
        ],
      },
    ],
  };

  render(
    <GlobalSearch
      store={createSchemaSearchStore()}
      inputRef={createRef<HTMLInputElement>()}
      snapshot={snapshot}
      context={{ includeComments: true }}
      showActions={false}
      canOpenInQuery={false}
      t={createTranslator("en")}
      onLocate={onLocate}
      onShowRelated={vi.fn()}
      onOpenInQuery={vi.fn()}
      onOpenGitHubUrl={onOpenGitHubUrl}
    />,
  );

  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "https://github.com/acme/nodal/pull/77" } });

  const listbox = screen.getByRole("listbox");
  expect(input).toHaveAttribute("aria-controls", listbox.id);
  const githubOption = screen.getByRole("option", { name: /Open GitHub PR #77 \(acme\/nodal\)/ });
  expect(listbox).toContainElement(githubOption);
  expect(input).toHaveAttribute("aria-activedescendant", githubOption.id);
  expect(githubOption).toHaveAttribute("aria-selected", "true");

  // ArrowDown moves to first schema option, ArrowUp returns back to GitHub option.
  fireEvent.keyDown(input, { key: "ArrowDown" });
  const customersOption = screen.getByRole("option", { name: label("customers") });
  expect(listbox).toContainElement(customersOption);
  expect(input).toHaveAttribute("aria-activedescendant", customersOption.id);
  expect(githubOption).toHaveAttribute("aria-selected", "false");

  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input).toHaveAttribute("aria-activedescendant", githubOption.id);
  expect(githubOption).toHaveAttribute("aria-selected", "true");

  fireEvent.keyDown(input, { key: "Enter" });
  expect(onOpenGitHubUrl).toHaveBeenCalledWith(
    expect.objectContaining({ owner: "acme", repo: "nodal", kind: "pr", number: 77 }),
  );
  expect(onLocate).not.toHaveBeenCalled();
});
