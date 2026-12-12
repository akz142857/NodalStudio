import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { QueryExecutionResult } from "../../platform";
import { QueryResultGrid } from "./QueryResultGrid";

describe("QueryResultGrid", () => {
  it("defers JSON detection until the row is visible and leaves nested button keys alone", () => {
    const read = vi.fn(() => '{"page":2}');
    const rows: QueryExecutionResult["rows"] = Array.from({ length: 200 }, () => [{ kind: "null" }]);
    rows.push([{ kind: "text", get value() { return read(); }, truncated: false }]);
    render(<QueryResultGrid result={{
      queryId: "paged", columns: [{ name: "payload", databaseType: "text" }], rows,
      rowCount: rows.length, durationMs: 1, truncated: false, notices: [],
    }} />);
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const row = screen.getByText('{"page":2}').closest("tr")!;
    const inspect = row.querySelector("button")!;
    expect(inspect).toBeVisible();
    expect(fireEvent.keyDown(inspect, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(row, { key: " ", keyCode: 229 })).toBe(true);
    expect(row).toHaveAttribute("aria-selected", "false");
    fireEvent.keyDown(row, { key: "Enter" });
    expect(row).toHaveAttribute("aria-selected", "true");
  });

  it("keeps null, JSON, binary, and truncated text semantically distinct", () => {
    const result: QueryExecutionResult = {
      queryId: "query",
      columns: [
        { name: "nothing", databaseType: "text" },
        { name: "payload", databaseType: "jsonb" },
        { name: "content", databaseType: "text" },
        { name: "blob", databaseType: "bytea" },
      ],
      rows: [[
        { kind: "null" },
        { kind: "json", value: { active: true }, truncated: false },
        { kind: "text", value: "partial", truncated: true },
        { kind: "binary", byteLength: 42 },
      ]],
      rowCount: 1,
      durationMs: 4,
      truncated: false,
      notices: [],
    };
    render(<QueryResultGrid result={result} />);
    expect(screen.getByText("NULL")).toHaveClass("query-null");
    expect(screen.getByText('{"active":true}')).toBeInTheDocument();
    expect(screen.getByText("partial… [truncated]")).toBeInTheDocument();
    expect(screen.getByText("[Binary not loaded · 42 bytes]")).toBeInTheDocument();

    const selectedRow = screen.getByText("partial… [truncated]").closest("tr");
    expect(selectedRow).not.toBeNull();
    fireEvent.click(selectedRow!);
    expect(selectedRow).toHaveAttribute("aria-selected", "true");

    const resizer = screen.getByRole("separator", { name: "Resize content column" });
    expect(resizer).toHaveAttribute("aria-valuenow", "220");
    fireEvent.mouseDown(resizer, { clientX: 300 });
    fireEvent.mouseMove(window, { clientX: 360 });
    fireEvent.mouseUp(window, { clientX: 360 });
    expect(resizer).toHaveAttribute("aria-valuenow", "280");
    expect(document.body).not.toHaveClass("is-resizing-query-column");

    Object.defineProperty(resizer, "offsetWidth", { value: 8 });
    vi.spyOn(resizer, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 12, 20));
    fireEvent.mouseDown(resizer, { clientX: 300 });
    fireEvent.mouseMove(window, { clientX: 360 });
    expect(resizer).toHaveAttribute("aria-valuenow", "320");
    expect(resizer).toHaveAttribute("data-resizing", "true");
    fireEvent.mouseUp(window);
    expect(resizer).not.toHaveAttribute("data-resizing");
  });
});
