import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CellValueInspector } from "./CellValueInspector";
import {
  formatDialectJsonExpression,
  formatJsonPath,
  inspectCellValue,
} from "./cell-value-inspector";

describe("cell-value-inspector helpers", () => {
  it("formats JSONPath and dialect extraction expressions accurately", () => {
    expect(formatJsonPath(["income", 0, "salary"])).toBe("$.income[0].salary");
    expect(formatJsonPath(["a b", 2])).toBe('$["a b"][2]');
    expect(
      formatDialectJsonExpression("emp_info", ["income", 0, "salary"], 30000, "postgreSql"),
    ).toBe(`"emp_info"->'income'->0->>'salary'`);
    expect(
      formatDialectJsonExpression("emp_info", ["income", 0], { salary: 30000 }, "postgreSql"),
    ).toBe(`"emp_info"->'income'->0`);
    expect(
      formatDialectJsonExpression("emp_info", ["income", 0, "salary"], 30000, "mySql"),
    ).toBe("JSON_EXTRACT(`emp_info`, '$.income[0].salary')");
    expect(
      formatDialectJsonExpression("emp_info", ["income", 0, "salary"], 30000, "sqlite"),
    ).toBe(`json_extract("emp_info", '$.income[0].salary')`);
  });

  it("auto-detects valid JSON inside text columns", () => {
    const inspected = inspectCellValue(
      { kind: "text", value: '{"emp_name":"Liu Bei","income":[{"salary":30000}]}', truncated: false },
      "emp_info",
      "text",
    );
    expect(inspected.isJson).toBe(true);
    expect(inspected.isFormatted).toBe(true);
    expect(inspected.lineCount).toBeGreaterThan(1);
  });
});

describe("CellValueInspector", () => {
  it("renders JSON tree, switches to text mode, and exposes JSONPath on node selection", () => {
    const onClose = vi.fn();
    render(
      <CellValueInspector
        columnName="emp_info"
        databaseType="jsonb"
        dialect="postgreSql"
        cell={{
          kind: "json",
          value: { emp_name: "Liu Bei", income: [{ salary: 30000 }] },
          raw: '{"emp_name":"Liu Bei","income":[{"salary":30000}]}',
          truncated: false,
        }}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole("tree")).toBeInTheDocument();
    expect(screen.getByText("emp_name")).toBeInTheDocument();
    fireEvent.click(screen.getByText("emp_name"));
    expect(screen.getByText("$.emp_name")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Text" }));
    expect(screen.queryByRole("tree")).not.toBeInTheDocument();
    expect(screen.getByText(/"emp_name": "Liu Bei"/)).toBeInTheDocument();
  });
});
