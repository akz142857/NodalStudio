import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import type { Language } from "../../platform/settings-types";
import type {
  CaptureSnapshotResult,
  DatabaseSnapshot,
  NodalStudioPlatform,
  ViewDefinition,
} from "../../platform/types";
import type { SchemaDdlTarget } from "../../platform/schema-ddl";
import { ViewDesigner, type ViewDesignerProps } from "./ViewDesigner";

const pgView: ViewDefinition = {
  key: { kind: "view", schema: "public", name: "active_orders" },
  definition: "SELECT id, total FROM orders WHERE status = 'active';",
  materialized: false,
  comment: "Active orders view",
  viewMeta: {
    securityInvoker: true,
    securityBarrier: false,
    checkOption: "LOCAL",
  },
};

const pgMatView: ViewDefinition = {
  key: { kind: "view", schema: "public", name: "monthly_revenue" },
  definition: "SELECT date_trunc('month', created_at) AS month, SUM(total) FROM orders GROUP BY 1",
  materialized: true,
  comment: null,
};

const pgSnapshot: DatabaseSnapshot = {
  id: "snap-pg-1",
  sourceId: "src-pg-1",
  capturedAt: "2026-12-03T00:00:00Z",
  fingerprint: "fp-pg-1",
  database: { name: "app_prod", databaseType: "postgreSql", version: "16.2" },
  schemas: [
    {
      name: "public",
      tables: [],
      views: [pgView, pgMatView],
      enums: [],
      programs: [],
      dependencies: [],
    },
  ],
};

const pgTarget: SchemaDdlTarget = {
  databaseType: "postgreSql",
  sourceId: "src-pg-1",
  host: "pg.internal",
  port: 5432,
  database: "app_prod",
  username: "postgres",
  profileUpdatedAt: "2026-12-03T00:00:00Z",
};

const mysqlView: ViewDefinition = {
  key: { kind: "view", schema: "shop", name: "vip_customers" },
  definition: "SELECT id, email FROM customers WHERE tier = 'vip'",
  materialized: false,
  comment: null,
  viewMeta: {
    algorithm: "MERGE",
    definer: "rds_admin@%",
    sqlSecurity: "DEFINER",
    checkOption: "CASCADED",
  },
};

const mysqlSnapshot: DatabaseSnapshot = {
  id: "snap-mysql-1",
  sourceId: "src-mysql-1",
  capturedAt: "2026-12-03T00:00:00Z",
  fingerprint: "fp-mysql-1",
  database: { name: "shop", databaseType: "mySql", version: "8.0.36" },
  schemas: [
    {
      name: "shop",
      tables: [],
      views: [mysqlView],
      enums: [],
      programs: [],
      dependencies: [],
    },
  ],
};

const mysqlTarget: SchemaDdlTarget = {
  databaseType: "mySql",
  sourceId: "src-mysql-1",
  host: "mysql.internal",
  port: 3306,
  database: "shop",
  username: "app_user",
  profileUpdatedAt: "2026-12-03T00:00:00Z",
};

const sqliteView: ViewDefinition = {
  key: { kind: "view", schema: "main", name: "open_tasks" },
  definition: 'CREATE VIEW "main"."open_tasks" AS SELECT id, title FROM tasks WHERE done = 0;',
  materialized: false,
  comment: null,
};

const sqliteSnapshot: DatabaseSnapshot = {
  id: "snap-sqlite-1",
  sourceId: "src-sqlite-1",
  capturedAt: "2026-12-03T00:00:00Z",
  fingerprint: "fp-sqlite-1",
  database: { name: "local.db", databaseType: "sqlite", version: "3.45.0" },
  schemas: [
    {
      name: "main",
      tables: [],
      views: [sqliteView],
      enums: [],
      programs: [],
      dependencies: [],
    },
  ],
};

const sqliteTarget: SchemaDdlTarget = {
  databaseType: "sqlite",
  sourceId: "src-sqlite-1",
  filePath: "/tmp/local.db",
};

function makePlatform(snapshot: DatabaseSnapshot) {
  const executeViewDdl = vi.fn<NodalStudioPlatform["executeViewDdl"]>().mockResolvedValue({
    kind: "refreshed",
    capture: {
      snapshot: { ...snapshot, id: `${snapshot.id}-refreshed` },
      stored: true,
      changeSet: null,
    } satisfies CaptureSnapshotResult,
  });
  return {
    platform: { executeViewDdl } as unknown as NodalStudioPlatform,
    executeViewDdl,
  };
}

function Harness({ language = "en", ...props }: ViewDesignerProps & { language?: Language }) {
  const i18n = useI18n(language);
  return (
    <I18nProvider value={i18n}>
      <ViewDesigner {...props} />
    </I18nProvider>
  );
}

describe("ViewDesigner", () => {
  it("edits a PostgreSQL view with security options and commits via confirmation modal", async () => {
    const { platform, executeViewDdl } = makePlatform(pgSnapshot);
    const onDdlCommitted = vi.fn();

    render(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={pgSnapshot}
        schema="public"
        view={pgView}
        ddlTarget={pgTarget}
        connectionName="PG Staging"
        connectionEnvironment="staging"
        readOnlyLock={false}
        runtimeKind="desktop"
        onDdlCommitted={onDdlCommitted}
      />,
    );

    expect(screen.getByRole("textbox", { name: "View SELECT query" })).toHaveTextContent(
      "SELECT id, total FROM orders WHERE status = 'active'",
    );

    // Switch to Advanced tab and toggle Security barrier
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    fireEvent.click(screen.getByLabelText("Security barrier"));

    // Preview SQL
    fireEvent.click(screen.getByRole("button", { name: "SQL Preview" }));
    expect(screen.getByRole("textbox", { name: "Read-only object definition" })).toHaveTextContent(
      "security_invoker = true, security_barrier = true",
    );

    // Save View -> confirm
    fireEvent.click(screen.getByRole("button", { name: "Save View" }));
    const dialog = screen.getByRole("region", { name: "Update View" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => {
      expect(executeViewDdl).toHaveBeenCalledTimes(1);
    });
    expect(executeViewDdl.mock.calls[0]?.[0]).toMatchObject({
      sourceId: "src-pg-1",
      databaseType: "postgreSql",
      action: {
        kind: "replace",
        spec: {
          schema: "public",
          name: "active_orders",
          securityInvoker: true,
          securityBarrier: true,
          checkOption: "LOCAL",
        },
      },
    });
    expect(onDdlCommitted).toHaveBeenCalled();
  });

  it("compares generated definitions without publishing a conflicting local edit", () => {
    const { platform, executeViewDdl } = makePlatform(pgSnapshot);
    const props = { platform, mode: "edit", schema: "public", ddlTarget: pgTarget, readOnlyLock: false } as const;
    const { rerender } = render(<Harness {...props} snapshot={pgSnapshot} view={pgView} />);
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    fireEvent.click(screen.getByLabelText("Security barrier"));

    const changed = { ...pgView, definition: "SELECT 42 AS upstream" };
    rerender(<Harness {...props} snapshot={{ ...pgSnapshot, id: "new" }} view={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Compare definitions" }));
    const dialog = within(screen.getByRole("dialog", { name: "Compare definitions" }));
    expect(dialog.getByRole("button", { name: "Resize window" }).parentElement).toHaveAttribute("data-dialog-window", "view-compare");
    expect(dialog.getByLabelText("Current snapshot · generated SQL")).toHaveTextContent(changed.definition);
    expect(dialog.getByLabelText("Local draft · generated SQL")).toHaveTextContent("security_barrier = true");
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "Save View" })).toBeDisabled();
    expect(executeViewDdl).not.toHaveBeenCalled();
  });

  it("supports refreshing and PROD-gated dropping a PostgreSQL materialized view", async () => {
    const { platform, executeViewDdl } = makePlatform(pgSnapshot);
    const onViewDropped = vi.fn();

    render(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={pgSnapshot}
        schema="public"
        view={pgMatView}
        ddlTarget={pgTarget}
        connectionName="PG Prod"
        connectionEnvironment="production"
        readOnlyLock={false}
        runtimeKind="desktop"
        onViewDropped={onViewDropped}
      />,
    );

    expect(screen.queryByRole("button", { name: "Save View" })).not.toBeInTheDocument();

    // Refresh concurrently
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const refreshDialog = screen.getByRole("region", { name: "Refresh Materialized View" });
    fireEvent.click(within(refreshDialog).getByLabelText(/Refresh concurrently/i));
    expect(refreshDialog).toHaveTextContent('REFRESH MATERIALIZED VIEW CONCURRENTLY "public"."monthly_revenue";');
    fireEvent.click(within(refreshDialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => {
      expect(executeViewDdl).toHaveBeenCalledWith(expect.objectContaining({
        action: { kind: "refreshMaterialized", schema: "public", name: "monthly_revenue", concurrently: true },
      }));
    });

    // Drop on PROD requires typing exact view name
    fireEvent.click(screen.getByRole("button", { name: "Drop Materialized View" }));
    const dropDialog = screen.getByRole("region", { name: "Drop Materialized View" });
    const confirmDrop = within(dropDialog).getByRole("button", { name: "Confirm Drop View" });
    expect(confirmDrop).toBeDisabled();

    fireEvent.click(within(dropDialog).getByLabelText(/CASCADE/i));
    fireEvent.change(within(dropDialog).getByLabelText(/Type the view name/i), {
      target: { value: "monthly_revenue" },
    });
    expect(confirmDrop).toBeEnabled();
    fireEvent.click(confirmDrop);

    await waitFor(() => {
      expect(executeViewDdl).toHaveBeenCalledWith(expect.objectContaining({
        action: { kind: "drop", schema: "public", name: "monthly_revenue", materialized: true, cascade: true },
      }));
    });
    expect(onViewDropped).toHaveBeenCalledWith(pgMatView.key);
  });

  it("offers RDS Definer CURRENT_USER fix on MySQL Advanced tab and renders clean SQLite info card", () => {
    const { platform: mysqlPlatform } = makePlatform(mysqlSnapshot);
    const { unmount } = render(
      <Harness
        mode="edit"
        platform={mysqlPlatform}
        snapshot={mysqlSnapshot}
        schema="shop"
        view={mysqlView}
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByText(/rds_admin@%/i)).toBeVisible();
    fireEvent.click(screen.getAllByRole("button", { name: "Use CURRENT_USER" })[0]);
    expect(screen.getByLabelText("Definer")).toHaveValue("CURRENT_USER");
    unmount();

    const { platform: sqlitePlatform } = makePlatform(sqliteSnapshot);
    render(
      <Harness
        mode="edit"
        platform={sqlitePlatform}
        snapshot={sqliteSnapshot}
        schema="main"
        view={sqliteView}
        ddlTarget={sqliteTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
      />,
    );

    // SQLite extracts SELECT body cleanly from CREATE VIEW ... AS ...
    expect(screen.getByRole("textbox", { name: "View SELECT query" })).toHaveTextContent(
      "SELECT id, title FROM tasks WHERE done = 0",
    );
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByText(/DROP VIEW IF EXISTS followed by CREATE VIEW/i)).toBeVisible();
  });

  it("creates a new view and invokes onViewCreated", async () => {
    const { platform, executeViewDdl } = makePlatform(sqliteSnapshot);
    const onViewCreated = vi.fn();

    render(
      <Harness
        mode="create"
        platform={platform}
        snapshot={sqliteSnapshot}
        schema="main"
        ddlTarget={sqliteTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
        onViewCreated={onViewCreated}
      />,
    );

    const createBtn = screen.getByRole("button", { name: "Create View" });
    expect(createBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText("View name"), { target: { value: "recent_items" } });
    expect(createBtn).toBeEnabled();
    fireEvent.click(createBtn);

    const dialog = screen.getByRole("region", { name: "Create View" });
    expect(dialog).toHaveTextContent('CREATE VIEW "main"."recent_items" AS');
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => {
      expect(executeViewDdl).toHaveBeenCalledTimes(1);
    });
    expect(executeViewDdl.mock.calls[0]?.[0]).toMatchObject({
      databaseType: "sqlite",
      sqliteFilePath: "/tmp/local.db",
      action: {
        kind: "create",
        spec: { schema: "main", name: "recent_items", selectSql: "SELECT 1 AS id" },
      },
    });
    expect(onViewCreated).toHaveBeenCalledWith({ kind: "view", schema: "main", name: "recent_items" });
  });
});
