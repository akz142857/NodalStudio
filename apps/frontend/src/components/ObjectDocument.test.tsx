import { findDocumentObject } from "./object-document-model";
import { fireEvent, render, screen } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../i18n";
import type { Language } from "../platform/settings-types";
import { ObjectDocument, ObjectDocumentProperties } from "./ObjectDocument";
import { reportSnapshot } from "../test/schema-report-fixture";
import type { ProgramDefinition, ViewDefinition } from "../platform/types";

const program: ProgramDefinition = { key: { kind: "function", schema: "public", name: "long_function(integer)" }, arguments: "value_in integer", language: "sql", owner: "fixture", resultType: "integer", table: null, enabled: null, definition: `${"-- metadata only\n".repeat(800)}RETURN value_in;` };
describe("Object documents", () => {
  it("keeps the entire long definition read-only and searches beyond the visible viewport", () => {
    render(<ObjectDocument snapshot={reportSnapshot} object={program} onClose={vi.fn()} onSelect={vi.fn()} onSelectTable={vi.fn()} />);
    const content = screen.getByRole("textbox", { name: "Read-only object definition" });
    const editor = EditorView.findFromDOM(content)!;
    expect(editor.state.readOnly).toBe(true);
    expect(editor.state.doc.lines).toBe(801);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "RETURN value_in" } });
    fireEvent.click(screen.getByRole("button", { name: "Find next" }));
    expect(editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to)).toBe("RETURN value_in");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "missing-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Find next" }));
    expect(screen.getByRole("status")).toHaveTextContent("No matches");
  });
  it("does not invent a definition when permissions hide it and resolves identities by kind and schema", () => {
    const close = vi.fn();
    render(<ObjectDocument snapshot={reportSnapshot} object={{ ...program, definition: null }} onClose={close} onSelect={vi.fn()} onSelectTable={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Copy definition" })).toBeDisabled();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Properties" }));
    expect(screen.getByText("value_in integer")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Back to diagram/ }));
    expect(close).toHaveBeenCalledOnce();
    const key = reportSnapshot.schemas[0].views[0].key;
    expect(findDocumentObject(reportSnapshot, key)).toBe(reportSnapshot.schemas[0].views[0]);
    expect(findDocumentObject(reportSnapshot, { ...key, kind: "function" })).toBeUndefined();
  });

  it("displays localized Event status instead of Trigger status for MySQL events in both English and Chinese", () => {
    function LocalizedProperties({ object, language }: { object: ProgramDefinition; language: Language }) {
      return (
        <I18nProvider value={useI18n(language)}>
          <ObjectDocumentProperties object={object} />
        </I18nProvider>
      );
    }

    const enabledEvent: ProgramDefinition = {
      key: { kind: "event", schema: "app", name: "daily_cleanup" },
      arguments: "",
      language: "SQL",
      owner: "root@%",
      resultType: null,
      table: null,
      enabled: "ENABLED",
      definition: "DELETE FROM logs;",
    };
    const slavesideDisabledEvent: ProgramDefinition = {
      ...enabledEvent,
      enabled: "SLAVESIDE_DISABLED",
    };
    const trigger: ProgramDefinition = {
      key: { kind: "trigger", schema: "public", name: "orders_audit_trg" },
      arguments: "",
      language: "plpgsql",
      owner: "postgres",
      resultType: null,
      table: { kind: "table", schema: "public", name: "orders" },
      enabled: "O",
      definition: "BEGIN RETURN NEW; END;",
    };

    const { rerender } = render(<LocalizedProperties object={enabledEvent} language="en" />);
    expect(screen.getByText("Event status")).toBeVisible();
    expect(screen.getByText("Enabled")).toBeVisible();
    expect(screen.queryByText("Trigger status")).not.toBeInTheDocument();

    rerender(<LocalizedProperties object={slavesideDisabledEvent} language="zhCn" />);
    expect(screen.getByText("事件状态")).toBeVisible();
    expect(screen.getByText("从库禁用")).toBeVisible();
    expect(screen.queryByText("触发器状态")).not.toBeInTheDocument();

    rerender(<LocalizedProperties object={trigger} language="zhCn" />);
    expect(screen.getByText("触发器状态")).toBeVisible();
    expect(screen.getByText("启用（源端／本地）")).toBeVisible();
  });

  it("renders structured Event schedule, Routine attributes, and View metadata in Model mode properties", () => {
    function LocalizedProperties({ object, language }: { object: ProgramDefinition | ViewDefinition; language: Language }) {
      return (
        <I18nProvider value={useI18n(language)}>
          <ObjectDocumentProperties object={object} />
        </I18nProvider>
      );
    }

    const recurringEvent: ProgramDefinition = {
      key: { kind: "event", schema: "flow", name: "assignment" },
      arguments: "",
      language: "SQL",
      owner: "root@localhost",
      resultType: null,
      table: null,
      enabled: "DISABLED",
      definition: "BEGIN CALL sync_assignment(); END",
      eventMeta: {
        definer: "root@localhost",
        status: "DISABLED",
        onCompletion: "PRESERVE",
        scheduleType: "RECURRING",
        executeAt: null,
        intervalValue: "5",
        intervalField: "MINUTE",
        starts: "2026-01-01 00:00:00",
        ends: "2027-01-01 00:00:00",
        timeZone: "+08:00",
        comment: "Sync assignment state every 5 minutes",
        body: "BEGIN CALL sync_assignment(); END",
      },
    };

    const { rerender } = render(<LocalizedProperties object={recurringEvent} language="zhCn" />);
    expect(screen.getByText("调度配置")).toBeVisible();
    expect(screen.getByText("周期重复 (EVERY)")).toBeVisible();
    expect(screen.getByText("EVERY 5 MINUTE")).toBeVisible();
    expect(screen.getByText("2026-01-01 00:00:00")).toBeVisible();
    expect(screen.getByText("2027-01-01 00:00:00")).toBeVisible();
    expect(screen.getByText("+08:00")).toBeVisible();
    expect(screen.getByText("PRESERVE（保留）")).toBeVisible();
    expect(screen.getByText("Sync assignment state every 5 minutes")).toBeVisible();

    const routine: ProgramDefinition = {
      key: { kind: "function", schema: "shop", name: "calc_fee" },
      arguments: "IN amount DECIMAL(10,2)",
      language: "SQL",
      owner: "app@%",
      resultType: "DECIMAL(10,2)",
      table: null,
      enabled: null,
      definition: "RETURN amount * 0.05;",
      routineMeta: {
        securityType: "INVOKER",
        deterministic: true,
        sqlDataAccess: "READS SQL DATA",
        comment: "Calculates platform fee",
      },
    };

    rerender(<LocalizedProperties object={routine} language="zhCn" />);
    expect(screen.getByText("例程属性")).toBeVisible();
    expect(screen.getByText("calc_fee(IN amount DECIMAL(10,2))")).toBeVisible();
    expect(screen.getByText("INVOKER")).toBeVisible();
    expect(screen.getByText("是")).toBeVisible();
    expect(screen.getByText("READS SQL DATA")).toBeVisible();
    expect(screen.getByText("Calculates platform fee")).toBeVisible();

    const pgView: ViewDefinition = {
      key: { kind: "view", schema: "public", name: "active_orders" },
      definition: "SELECT * FROM orders",
      materialized: false,
      comment: "Only active orders",
      viewMeta: {
        securityInvoker: true,
        securityBarrier: false,
        checkOption: "LOCAL",
      },
    };

    rerender(<LocalizedProperties object={pgView} language="en" />);
    expect(screen.getByText("View Options")).toBeVisible();
    expect(screen.getByText("Security invoker")).toBeVisible();
    expect(screen.getByText("Security barrier")).toBeVisible();
    expect(screen.getByText("LOCAL")).toBeVisible();
    expect(screen.getByText("Only active orders")).toBeVisible();
  });
});
