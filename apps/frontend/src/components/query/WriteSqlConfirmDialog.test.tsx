import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import type { SqlClassificationReport } from "../../platform";
import { WriteSqlConfirmDialog } from "./WriteSqlConfirmDialog";

afterEach(() => {
  cleanup();
});

const mediumSingleReport: SqlClassificationReport = {
  statementCount: 1,
  highestRisk: "medium",
  containsDdl: false,
  containsMysqlImplicitCommitDdl: false,
  canRollbackBatch: true,
  requiresTargetConfirmation: false,
  confirmationTarget: null,
  statements: [
    {
      index: 0,
      sql: "UPDATE public.orders SET status = 'shipped' WHERE id = 42;",
      riskLevel: "medium",
      category: "dmlWithWhere",
      reason: "UPDATE statement scoped by WHERE clause.",
      isDdl: false,
    },
  ],
};

const highRiskProdReport: SqlClassificationReport = {
  statementCount: 2,
  highestRisk: "high",
  containsDdl: false,
  containsMysqlImplicitCommitDdl: false,
  canRollbackBatch: true,
  requiresTargetConfirmation: true,
  confirmationTarget: "flow_prod",
  statements: [
    {
      index: 0,
      sql: "DELETE FROM orders;",
      riskLevel: "high",
      category: "dmlWithoutWhere",
      reason: "DELETE without a WHERE clause affects all rows.",
      isDdl: false,
    },
    {
      index: 1,
      sql: "DROP TABLE archive_orders;",
      riskLevel: "high",
      category: "dropOrTruncate",
      reason: "DROP permanently removes database objects.",
      isDdl: true,
    },
  ],
};

const mysqlImplicitCommitBatchReport: SqlClassificationReport = {
  statementCount: 2,
  highestRisk: "medium",
  containsDdl: true,
  containsMysqlImplicitCommitDdl: true,
  canRollbackBatch: false,
  requiresTargetConfirmation: false,
  confirmationTarget: null,
  statements: [
    {
      index: 0,
      sql: "ALTER TABLE orders ADD COLUMN note VARCHAR(255);",
      riskLevel: "medium",
      category: "ddl",
      reason: "MySQL ALTER TABLE implicitly commits.",
      isDdl: true,
      isImplicitCommitDdl: true,
    },
    {
      index: 1,
      sql: "UPDATE orders SET note = 'migrated' WHERE id = 1;",
      riskLevel: "medium",
      category: "dmlWithWhere",
      reason: "UPDATE statement scoped by WHERE clause.",
      isDdl: false,
    },
  ],
};

const pureDmlBatchReport: SqlClassificationReport = {
  statementCount: 2,
  highestRisk: "medium",
  containsDdl: false,
  containsMysqlImplicitCommitDdl: false,
  canRollbackBatch: true,
  requiresTargetConfirmation: false,
  confirmationTarget: null,
  statements: [
    {
      index: 0,
      sql: "INSERT INTO audit_events (kind) VALUES ('sync');",
      riskLevel: "medium",
      category: "insertOrReplace",
      reason: "INSERT adds new rows.",
      isDdl: false,
    },
    {
      index: 1,
      sql: "UPDATE orders SET status = 'synced' WHERE id = 7;",
      riskLevel: "medium",
      category: "dmlWithWhere",
      reason: "UPDATE statement scoped by WHERE clause.",
      isDdl: false,
    },
  ],
};

describe("WriteSqlConfirmDialog", () => {
  it("renders medium risk badge, connection metadata, and per-statement breakdown", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <WriteSqlConfirmDialog
        report={mediumSingleReport}
        databaseName="app_dev"
        connectionName="Local Postgres"
        databaseType="postgreSql"
        environment="development"
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Confirm Write SQL Execution" });
    expect(within(dialog).getAllByText("Medium Risk").length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByText("Local Postgres")).toBeVisible();
    expect(within(dialog).getByText("app_dev")).toBeVisible();
    expect(within(dialog).getByText("DEV")).toBeVisible();
    expect(within(dialog).getByText("DML (with WHERE)")).toBeVisible();
    expect(within(dialog).getByText("UPDATE statement scoped by WHERE clause.")).toBeVisible();
    expect(within(dialog).getByText(/UPDATE public\.orders SET status = 'shipped'/)).toBeVisible();

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));
    expect(onConfirm).toHaveBeenCalledWith({ rollbackOnError: true });

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("enforces high-risk PROD database-name typing gate before unlocking execution", () => {
    const onConfirm = vi.fn();
    render(
      <WriteSqlConfirmDialog
        report={highRiskProdReport}
        databaseName="flow_prod"
        connectionName="RDS Flow Prod"
        databaseType="postgreSql"
        environment="production"
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Confirm High-Risk SQL Execution" });
    expect(within(dialog).getByText("PROD")).toBeVisible();
    expect(within(dialog).getByText(/Production database warning/)).toBeVisible();
    expect(within(dialog).getAllByText("High Risk").length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByText("DML without WHERE")).toBeVisible();
    expect(within(dialog).getByText("DROP / TRUNCATE")).toBeVisible();

    const confirmBtn = within(dialog).getByRole("button", { name: "Confirm High-Risk Execution" });
    expect(confirmBtn).toBeDisabled();

    const gateInput = within(dialog).getByPlaceholderText("Type flow_prod");
    fireEvent.change(gateInput, { target: { value: "wrong_db" } });
    expect(confirmBtn).toBeDisabled();

    fireEvent.change(gateInput, { target: { value: "flow_prod" } });
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith({
      rollbackOnError: true,
      confirmationInput: "flow_prod",
    });
  });

  it("disables batch rollback and shows honest MySQL implicit-commit DDL warning", () => {
    const onConfirm = vi.fn();
    render(
      <WriteSqlConfirmDialog
        report={mysqlImplicitCommitBatchReport}
        databaseName="shop"
        connectionName="Staging MySQL"
        databaseType="mySql"
        environment="staging"
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Confirm Write SQL Execution" });
    expect(
      within(dialog).getByText(
        "MySQL DDL statements implicitly commit and cannot be rolled back automatically. Execution stops on the first error, leaving earlier DDL applied.",
      ),
    ).toBeVisible();

    const rollbackCheckbox = within(dialog).getByRole("checkbox", {
      name: "Roll back all statements on error",
    });
    expect(rollbackCheckbox).toBeDisabled();
    expect(rollbackCheckbox).not.toBeChecked();

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));
    expect(onConfirm).toHaveBeenCalledWith({ rollbackOnError: false });
  });

  it("defaults pure DML batch rollback to checked and respects user toggle", () => {
    const onConfirm = vi.fn();
    render(
      <WriteSqlConfirmDialog
        report={pureDmlBatchReport}
        databaseName="shop"
        databaseType="mySql"
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Confirm Write SQL Execution" });
    const rollbackCheckbox = within(dialog).getByRole("checkbox", {
      name: "Roll back all statements on error",
    });
    expect(rollbackCheckbox).toBeEnabled();
    expect(rollbackCheckbox).toBeChecked();
    expect(within(dialog).getByText(/InnoDB/i)).toBeVisible();
    expect(within(dialog).getByText(/triggers or procedures that modify non-transactional tables cannot be rolled back/i)).toBeVisible();

    fireEvent.click(rollbackCheckbox);
    expect(rollbackCheckbox).not.toBeChecked();

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));
    expect(onConfirm).toHaveBeenCalledWith({ rollbackOnError: false });
  });

  it("disables controls while busy", () => {
    render(
      <WriteSqlConfirmDialog
        report={mediumSingleReport}
        databaseName="app_dev"
        databaseType="postgreSql"
        busy
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Executing…" })).toBeDisabled();
  });

  it("localizes statement reasonCode in zh-CN and exposes keyboard-focusable SQL preview regions", () => {
    const localizedReport: SqlClassificationReport = {
      ...highRiskProdReport,
      statements: [
        {
          index: 0,
          sql: "DELETE FROM orders;",
          riskLevel: "high",
          category: "dmlWithoutWhere",
          reasonCode: "dmlWithoutWhere",
          reason: "English fallback reason",
          isDdl: false,
        },
        {
          index: 1,
          sql: "DROP TABLE archive_orders;",
          riskLevel: "high",
          category: "dropOrTruncate",
          reasonCode: "dropOrTruncate",
          reason: "English drop fallback",
          isDdl: true,
        },
      ],
    };

    function ZhHarness() {
      const i18n = useI18n("zhCn");
      return (
        <I18nProvider value={i18n}>
          <WriteSqlConfirmDialog
            report={localizedReport}
            databaseName="flow_prod"
            databaseType="postgreSql"
            environment="production"
            onCancel={vi.fn()}
            onConfirm={vi.fn()}
          />
        </I18nProvider>
      );
    }

    render(<ZhHarness />);
    const dialog = screen.getByRole("dialog", { name: "确认执行高危 SQL" });
    expect(within(dialog).getByText("不带 WHERE 条件的 UPDATE 或 DELETE 将影响整张表的所有行。")).toBeVisible();
    expect(within(dialog).getByText("破坏性 DROP 或 TRUNCATE 语句将永久删除对象或清空表数据。")).toBeVisible();
    expect(within(dialog).queryByText("English fallback reason")).toBeNull();
    expect(dialog.querySelector("ol.write-sql-statement-list")).toHaveAttribute("tabindex", "0");
    expect(dialog.querySelector("pre.write-sql-statement-sql")).toHaveAttribute("tabindex", "0");
  });
});
