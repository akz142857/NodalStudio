import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { QueryExecutionResult } from "../../platform/types";
import { ExplainPlanView } from "./ExplainPlanView";
import { buildExplainStatement, parseExplainResult } from "./explain-plan";

describe("explain-plan parser and view", () => {
  it("builds dialect-appropriate read-only EXPLAIN statements", () => {
    expect(buildExplainStatement("SELECT * FROM employee;", "postgreSql")).toBe(
      "EXPLAIN (FORMAT JSON) SELECT * FROM employee",
    );
    expect(buildExplainStatement("SELECT * FROM employee", "mySql")).toBe(
      "EXPLAIN FORMAT=JSON SELECT * FROM employee",
    );
    expect(buildExplainStatement("SELECT * FROM employee", "sqlite")).toBe(
      "EXPLAIN QUERY PLAN SELECT * FROM employee",
    );
    expect(buildExplainStatement("EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1", "postgreSql")).toBe(
      "EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1",
    );
  });

  it("parses PostgreSQL EXPLAIN JSON with exclusive shares and renders plan tree", () => {
    const pgPlan = [{
      Plan: {
        "Node Type": "Nested Loop",
        "Join Type": "Inner",
        "Plan Rows": 25,
        "Total Cost": 100,
        Plans: [
          {
            "Node Type": "Seq Scan",
            "Relation Name": "employee",
            Alias: "e",
            "Plan Rows": 25,
            "Total Cost": 9,
          },
          {
            "Node Type": "Index Scan",
            "Relation Name": "department",
            Alias: "d",
            "Index Name": "department_pkey",
            "Index Cond": "(dept_id = e.dept_id)",
            "Plan Rows": 1,
            "Total Cost": 15,
          },
        ],
      },
    }];

    const result: QueryExecutionResult = {
      queryId: "q-explain",
      columns: [{ name: "QUERY PLAN", databaseType: "json" }],
      rows: [[{ kind: "json", value: pgPlan, raw: JSON.stringify(pgPlan), truncated: false }]],
      rowCount: 1,
      durationMs: 3,
      truncated: false,
      notices: [],
    };

    const parsed = parseExplainResult(result);
    expect(parsed).toBeDefined();
    expect(parsed?.dialect).toBe("postgreSql");
    expect(parsed?.roots[0].sharePercent).toBeCloseTo(76, 0);
    expect(parsed?.roots[0].children[0].sharePercent).toBeCloseTo(9, 0);
    expect(parsed?.roots[0].children[1].sharePercent).toBeCloseTo(15, 0);

    const onShowRaw = vi.fn();
    render(<ExplainPlanView plan={parsed!} sql="SELECT * FROM employee e JOIN department d ON d.dept_id = e.dept_id" onShowRaw={onShowRaw} />);
    expect(screen.getByText("Nested Loop (Inner)")).toBeInTheDocument();
    expect(screen.getByText("Seq Scan")).toBeInTheDocument();
    expect(screen.getByText("76%")).toBeInTheDocument();
    expect(screen.getByText("15%")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Index Scan"));
    expect(screen.getByText("department_pkey")).toBeInTheDocument();
  });
});
