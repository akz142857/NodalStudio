import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import type { NetworkTableChangesPreview } from "../../platform/types";
import { NetworkTableEditDialog, type NetworkTableEditDialogProps } from "./NetworkTableEditDialog";

const samplePreview: NetworkTableChangesPreview = {
  statements: [
    'INSERT INTO "public"."orders" ("code", "note") VALUES (\'ORD-10\', NULL);',
    'UPDATE "public"."orders" SET "note" = \'paid\' WHERE "id" = 42 AND "note" IS NOT DISTINCT FROM \'pending\';',
    'DELETE FROM "public"."orders" WHERE "id" = 99 AND "code" IS NOT DISTINCT FROM \'ORD-99\';',
  ],
  insertCount: 1,
  updateCount: 1,
  deleteCount: 1,
};

function Harness(props: Omit<NetworkTableEditDialogProps, "host" | "port" | "database">) {
  const i18n = useI18n("en");
  return (
    <I18nProvider value={i18n}>
      <NetworkTableEditDialog {...props} host="db.internal" port={5432} database="flow_prod" />
    </I18nProvider>
  );
}

describe("NetworkTableEditDialog", () => {
  it("renders target metadata, PROD warning banner, +N / ~M / -K counts, SQL preview, and triggers confirm/cancel", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <Harness
        connectionName="RDS Flow Prod"
        schema="public"
        table="orders"
        databaseType="postgreSql"
        environment="production"
        preview={samplePreview}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByText("RDS Flow Prod")).toBeVisible();
    expect(screen.getByText("db.internal:5432")).toBeVisible();
    expect(screen.getByText("flow_prod")).toBeVisible();
    expect(screen.getByText("public.orders")).toBeVisible();
    expect(screen.getByText("PROD")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(/Production database warning/i);
    expect(screen.getByText("+1 / ~1 / -1")).toBeVisible();
    expect(screen.getByText("+1 inserted")).toBeVisible();
    expect(screen.getByText("~1 updated")).toBeVisible();
    expect(screen.getByText("-1 deleted")).toBeVisible();
    expect(screen.getByText(/INSERT INTO "public"\."orders"/)).toBeVisible();
    expect(screen.getByText(/IS NOT DISTINCT FROM 'pending'/)).toBeVisible();
    expect(screen.getByText(/DELETE FROM "public"\."orders"/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Confirm Save" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("omits PROD warning on development connections and displays rollback conflict errors clearly", () => {
    render(
      <Harness
        connectionName="Local Dev MySQL"
        schema="app"
        table="orders"
        databaseType="mySql"
        environment="development"
        preview={samplePreview}
        error="Row conflict: expected 1 row affected, got 0. Transaction rolled back."
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText("DEV")).toBeVisible();
    expect(screen.queryByText(/Production database warning/i)).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/Row conflict: expected 1 row affected, got 0/i);
  });

  it("does NOT falsely prepend 'Save rolled back:' to OutcomeUnknown, non-transactional, or partial-write errors and shows MySQL engine scope hint", () => {
    const unknownOutcome = "The server did not confirm the commit outcome. Refresh the table before retrying.";
    render(
      <Harness
        connectionName="MySQL Prod"
        schema="app"
        table="legacy_logs"
        databaseType="mySql"
        environment="development"
        preview={samplePreview}
        error={unknownOutcome}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Save failed:");
    expect(alert).toHaveTextContent(unknownOutcome);
    expect(alert).not.toHaveTextContent(/Save rolled back/i);
    expect(screen.getByText(/requires a transactional MySQL storage engine such as InnoDB/i)).toBeVisible();
  });
});
