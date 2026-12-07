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

  it("does not hijack normal queries with id/parent/detail columns and handles leading comments + MySQL nested_loop costs", () => {
    expect(buildExplainStatement("-- note\nEXPLAIN SELECT 1", "postgreSql")).toBe("-- note\nEXPLAIN SELECT 1");

    const normalTableResult: QueryExecutionResult = {
      queryId: "q-normal",
      columns: [
        { name: "id", databaseType: "int" },
        { name: "parent", databaseType: "int" },
        { name: "detail", databaseType: "text" },
        { name: "created_at", databaseType: "timestamp" },
      ],
      rows: [[
        { kind: "number", value: 1 },
        { kind: "number", value: 2 },
        { kind: "text", value: "row", truncated: false },
        { kind: "text", value: "2026-01-01", truncated: false },
      ]],
      rowCount: 1,
      durationMs: 1,
      truncated: false,
      notices: [],
    };
    expect(parseExplainResult(normalTableResult, "postgreSql")).toBeUndefined();
    expect(parseExplainResult(normalTableResult, "sqlite")).toBeUndefined();

    const mysqlJoinPlan = {
      query_block: {
        select_id: 1,
        cost_info: { query_cost: "100.00" },
        nested_loop: [
          { table: { table_name: "orders", access_type: "ALL", cost_info: { read_cost: "40.00", eval_cost: "20.00" } } },
          { table: { table_name: "users", access_type: "eq_ref", key: "PRIMARY", cost_info: { read_cost: "30.00", eval_cost: "10.00" } } },
        ],
      },
    };
    const mysqlResult: QueryExecutionResult = {
      queryId: "q-mysql-explain",
      columns: [{ name: "EXPLAIN", databaseType: "text" }],
      rows: [[{ kind: "text", value: JSON.stringify(mysqlJoinPlan), truncated: false }]],
      rowCount: 1,
      durationMs: 1,
      truncated: false,
      notices: [],
    };
    const parsedMysql = parseExplainResult(mysqlResult, "mySql");
    expect(parsedMysql).toBeDefined();
    expect(parsedMysql?.roots[0].exclusiveCost).toBeCloseTo(0, 2);
    expect(parsedMysql?.roots[0].children[0].children[0].sharePercent).toBeCloseTo(60, 0);
    expect(parsedMysql?.roots[0].children[0].children[1].sharePercent).toBeCloseTo(40, 0);
  });
});
