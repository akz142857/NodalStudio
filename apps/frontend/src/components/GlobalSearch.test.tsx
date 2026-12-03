import { createRef, useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createTranslator } from "../i18n";
import { objectId } from "../graph/snapshot-search-index";
import { SearchAliasesContext, type PersonalAlias } from "../platform/search-aliases";
import { reportSnapshot } from "../test/schema-report-fixture";
import { GlobalSearch, type GlobalSearchProps } from "./GlobalSearch";
import { createSchemaSearchStore } from "./schema-search-store";

const [customers, orders] = reportSnapshot.schemas[0].tables;
const label = (name: string) => new RegExp(name, "i");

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
