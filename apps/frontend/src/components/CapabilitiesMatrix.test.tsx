import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CapabilitiesMatrix } from "./CapabilitiesMatrix";
import { reportSnapshot } from "../test/schema-report-fixture";
import { capabilityTargets, resolveCapability } from "../platform/capabilities";
import { capabilityMessages } from "../i18n/capabilities";
import { createTranslator } from "../i18n";
describe("CapabilitiesMatrix", () => {
  it("shows six combinations, highlights the current context and explains SQL scope", () => {
    render(<CapabilitiesMatrix runtime={{ kind: "desktop", label: "Desktop", version: "test" }} database={reportSnapshot.database} />);
    const table = screen.getByRole("table"); expect(within(table).getAllByRole("columnheader")).toHaveLength(7);
    expect(within(table).getByRole("columnheader", { name: "Desktop · PostgreSQL Current" })).toHaveAttribute("data-current", "true");
    const row = within(table).getByRole("row", { name: /Read-only SQL execution/ });
    expect(within(row).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["Supported", "Unavailable", "Supported", "Supported", "Unavailable", "Unavailable"]);
    const details = screen.getByRole("region", { name: "Capability details" });
    expect(details).toHaveTextContent("maximum 5,000"); expect(details).toHaveTextContent("Desktop MySQL: read-only SELECT or WITH queries");
  });
  it("describes reviewed writes, locks, row limits and store restrictions in both locales", () => {
    const en = createTranslator("en");
    const zh = createTranslator("zh-CN");
    for (const id of ["controlled-write-sql", "physical-edit", "data-export"] as const) {
      for (const target of capabilityTargets) {
        const scope = capabilityMessages[id].targets[target.id];
        expect(en(scope)).toBe(resolveCapability(id, target.runtime, target.database).scope);
        expect(zh(scope)).not.toEqual(en(scope));
      }
    }
    expect(zh("capabilities.controlledWriteSql.desktopSqlite.scope")).toContain("一条受支持的 DDL");
    expect(zh("capabilities.controlledWriteSql.desktopMysql.scope")).toContain("全局只读");
    render(<CapabilitiesMatrix runtime={{ kind: "desktop", label: "Desktop", version: "test", distribution: "macAppStore" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("26 of 26 capabilities");
    expect(screen.getByRole("status")).toHaveTextContent("six combinations");
    fireEvent.click(screen.getByRole("button", { name: "Controlled write SQL execution" }));
    const details = screen.getByRole("region", { name: "Capability details" });
    expect(details).toHaveTextContent("one supported DDL");
    expect(details).toHaveTextContent("SQL tabs detect writes");
    expect(details).toHaveTextContent("Global and connection read-only locks");
    fireEvent.click(screen.getByRole("button", { name: "Query results and database exports" }));
    const row = screen.getByRole("row", { name: /Query results and database exports/ });
    expect(within(row).getAllByRole("cell")[2]).toHaveTextContent("Partial");
    expect(details).toHaveTextContent("Query limits still apply");
    expect(details).toHaveTextContent("SQL dumps are unavailable in the Mac App Store build");
    expect(details).toHaveTextContent("Web Viewer exports shared metadata only");
  });
  it("updates context without assuming PostgreSQL when no database is loaded", () => {
    const { rerender, container } = render(<CapabilitiesMatrix />);
    expect(screen.getByText(/Current context/)).toHaveTextContent("Runtime not detected · No loaded database");
    expect(container.querySelector("[data-current=true]")).toBeNull();
    rerender(<CapabilitiesMatrix runtime={{ kind: "web", label: "Web", version: "test" }} database={{ ...reportSnapshot.database, databaseType: "mySql", version: "8.4" }} />);
    expect(screen.getByText(/Current context/)).toHaveTextContent("Web · MySQL 8.4");
    expect(screen.getByRole("columnheader", { name: "Web · MySQL Current" })).toHaveAttribute("data-current", "true");
  });
  it("filters by scope text and status, selects explanations and handles empty results", () => {
    render(<CapabilitiesMatrix />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search capabilities" }), { target: { value: "collation" } });
    expect(screen.getByRole("button", { name: "Structure preflight" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Structure preflight" }));
    expect(screen.getByRole("region", { name: "Capability details" })).toHaveTextContent("No database-validity guarantee");
    fireEvent.change(screen.getByRole("combobox", { name: "Status" }), { target: { value: "supported" } });
    expect(screen.queryByRole("button", { name: "Structure preflight" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search capabilities" }), { target: { value: "zz-no-feature" } });
    expect(screen.getByText(/No capabilities match/)).toBeVisible(); expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });
});
