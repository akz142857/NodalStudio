import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DatabaseSnapshot, TableDefinition } from "../../platform";
import { RelationshipTargetPicker } from "./RelationshipTargetPicker";

function table(name: string, column: string): TableDefinition {
  return { key: { kind: "table", schema: "public", name }, tableKind: "ordinary", columns: [{ name: column, ordinalPosition: 1, formattedType: "uuid", typeSchema: "pg_catalog", typeName: "uuid", nullable: false, defaultValue: null, identity: null, generated: false, comment: null }], primaryKey: null, foreignKeys: [], indexes: [], constraints: [], comment: null };
}

const snapshot: DatabaseSnapshot = { id: "snapshot", sourceId: "source", capturedAt: "2026-07-12T00:00:00Z", fingerprint: "fp", database: { name: "app", databaseType: "postgreSql", version: "17" }, schemas: [{ name: "public", tables: [table("orders", "user_id"), table("users", "id")], views: [], enums: [] }] };

describe("RelationshipTargetPicker", () => {
  it("searches schema table and field and selects a compatible target", () => {
    const onSelect = vi.fn();
    render(<RelationshipTargetPicker snapshot={snapshot} source={{ schema: "public", table: "orders", columns: ["user_id"] }} onSelect={onSelect} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Search target field"), { target: { value: "users.id" } });
    const result = screen.getByRole("option");
    expect(result).toHaveTextContent("compatible");
    fireEvent.click(result);
    expect(onSelect).toHaveBeenCalledWith({ schema: "public", table: "users", columns: ["id"] });
  });

  it("moves through matching fields and confirms a target without leaving the search input", () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const withTwoTargets = { ...snapshot, schemas: [{ ...snapshot.schemas[0], tables: [...snapshot.schemas[0].tables, table("vendors", "id")] }] };
    render(<RelationshipTargetPicker snapshot={withTwoTargets} source={{ schema: "public", table: "orders", columns: ["user_id"] }} onSelect={onSelect} onCancel={onCancel} />);
    const search = screen.getByLabelText("Search target field");
    fireEvent.change(search, { target: { value: "id" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ schema: "public", table: "vendors", columns: ["id"] });
    expect(search).toHaveFocus();
    expect(search).toHaveRole("combobox");
    expect(search).toHaveAttribute("aria-controls", screen.getByRole("listbox").id);
    expect(search).toHaveAttribute("aria-activedescendant", screen.getByRole("option", { selected: true }).id);
    fireEvent.keyDown(search, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
