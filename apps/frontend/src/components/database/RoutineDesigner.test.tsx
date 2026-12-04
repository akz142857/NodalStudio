import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import type { Language } from "../../platform/settings-types";
import type {
  CaptureSnapshotResult,
  DatabaseSnapshot,
  NodalStudioPlatform,
  ProgramDefinition,
} from "../../platform/types";
import type { SchemaDdlTarget } from "../../platform/schema-ddl";
import { RoutineDesigner, type RoutineDesignerProps } from "./RoutineDesigner";

const pgFunction: ProgramDefinition = {
  key: { kind: "function", schema: "public", name: "calc_discount(price numeric)" },
  definition: 'CREATE OR REPLACE FUNCTION public.calc_discount(price numeric DEFAULT 0, OUT result numeric)\n RETURNS numeric\n LANGUAGE plpgsql\nAS $$\nBEGIN\n  result := price * 0.9;\nEND;\n$$;',
  arguments: "price numeric DEFAULT '0', OUT result numeric",
  language: "plpgsql",
  resultType: "numeric",
  owner: "postgres",
  table: null,
  enabled: null,
  routineMeta: {
    securityType: "INVOKER",
    comment: "Applies 10% discount",
  },
};

const pgSnapshot: DatabaseSnapshot = {
  id: "snap-pg-r1",
  sourceId: "src-pg-r1",
  capturedAt: "2026-12-03T00:00:00Z",
  fingerprint: "fp-pg-r1",
  database: { name: "billing", databaseType: "postgreSql", version: "16.2" },
  schemas: [
    {
      name: "public",
      tables: [],
      views: [],
      enums: [],
      programs: [pgFunction],
      dependencies: [],
    },
  ],
};

const pgTarget: SchemaDdlTarget = {
  databaseType: "postgreSql",
  sourceId: "src-pg-r1",
  host: "pg.internal",
  port: 5432,
  database: "billing",
  username: "postgres",
  profileUpdatedAt: "2026-12-03T00:00:00Z",
};

const mysqlProcedure: ProgramDefinition = {
  key: { kind: "procedure", schema: "shop", name: "reconcile_orders" },
  definition: "BEGIN\n  SELECT COUNT(*) FROM orders;\nEND",
  arguments: "IN batch_size INT",
  language: "SQL",
  resultType: null,
  owner: "app@%",
  table: null,
  enabled: null,
  routineMeta: {
    securityType: "DEFINER",
    deterministic: false,
    sqlDataAccess: "READS SQL DATA",
    comment: "Nightly reconciliation",
  },
};

const mysqlSnapshot: DatabaseSnapshot = {
  id: "snap-mysql-r1",
  sourceId: "src-mysql-r1",
  capturedAt: "2026-12-03T00:00:00Z",
  fingerprint: "fp-mysql-r1",
  database: { name: "shop", databaseType: "mySql", version: "8.0.36" },
  schemas: [
    {
      name: "shop",
      tables: [],
      views: [],
      enums: [],
      programs: [mysqlProcedure],
      dependencies: [],
    },
  ],
};

const mysqlTarget: SchemaDdlTarget = {
  databaseType: "mySql",
  sourceId: "src-mysql-r1",
  host: "mysql.internal",
  port: 3306,
  database: "shop",
  username: "app",
  profileUpdatedAt: "2026-12-03T00:00:00Z",
};

const sqliteSnapshot: DatabaseSnapshot = {
  id: "snap-sqlite-r1",
  sourceId: "src-sqlite-r1",
  capturedAt: "2026-12-03T00:00:00Z",
  fingerprint: "fp-sqlite-r1",
  database: { name: "local.db", databaseType: "sqlite", version: "3.45.0" },
  schemas: [{ name: "main", tables: [], views: [], enums: [], programs: [], dependencies: [] }],
};

function makePlatform(snapshot: DatabaseSnapshot, refreshedSnapshot?: DatabaseSnapshot) {
  const executeRoutineDdl = vi.fn<NodalStudioPlatform["executeRoutineDdl"]>().mockResolvedValue({
    kind: "refreshed",
    capture: {
      snapshot: refreshedSnapshot ?? { ...snapshot, id: `${snapshot.id}-refreshed` },
      stored: true,
      changeSet: null,
    } satisfies CaptureSnapshotResult,
  });
  return {
    platform: { executeRoutineDdl } as unknown as NodalStudioPlatform,
    executeRoutineDdl,
  };
}

function Harness({ language = "en", ...props }: RoutineDesignerProps & { language?: Language }) {
  const i18n = useI18n(language);
  return (
    <I18nProvider value={i18n}>
      <RoutineDesigner {...props} />
    </I18nProvider>
  );
}

describe("RoutineDesigner", () => {
  it("auto-syncs scaffold edits into SQL, executes PG create, and transitions to server-returned signature key", async () => {
    const createdProgram: ProgramDefinition = {
      key: { kind: "function", schema: "public", name: "net_amount(gross numeric)" },
      definition: 'CREATE OR REPLACE FUNCTION "public"."net_amount"(gross numeric)\nRETURNS numeric\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RETURN gross;\nEND;\n$$;',
      arguments: "gross numeric",
      language: "plpgsql",
      resultType: "numeric",
      owner: "postgres",
      table: null,
      enabled: null,
    };
    const refreshedSnapshot: DatabaseSnapshot = {
      ...pgSnapshot,
      id: "snap-pg-r2",
      schemas: [{ ...pgSnapshot.schemas[0], programs: [pgFunction, createdProgram] }],
    };
    const { platform, executeRoutineDdl } = makePlatform(pgSnapshot, refreshedSnapshot);
    const onRoutineCreated = vi.fn();

    render(
      <Harness
        mode="create"
        routineKind="function"
        platform={platform}
        snapshot={pgSnapshot}
        schema="public"
        ddlTarget={pgTarget}
        connectionName="PG Dev"
        connectionEnvironment="development"
        readOnlyLock={false}
        runtimeKind="desktop"
        onRoutineCreated={onRoutineCreated}
      />,
    );

    const createBtn = screen.getByRole("button", { name: "Create Function" });
    expect(createBtn).toBeDisabled();

    // Typing routine name & params auto-syncs the SQL template without needing to click Apply Template
    fireEvent.change(screen.getByLabelText("Routine name"), { target: { value: "net_amount" } });
    fireEvent.change(screen.getByLabelText("Parameters"), { target: { value: "gross numeric" } });
    fireEvent.change(screen.getByLabelText("Return type"), { target: { value: "numeric" } });

    expect(screen.getByRole("textbox", { name: "Routine SQL definition" })).toHaveTextContent(
      'CREATE OR REPLACE FUNCTION "public"."net_amount"(gross numeric)',
    );

    expect(createBtn).toBeEnabled();
    fireEvent.click(createBtn);

    const dialog = screen.getByRole("region", { name: "Create Function" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => {
      expect(executeRoutineDdl).toHaveBeenCalledTimes(1);
    });
    const payload = executeRoutineDdl.mock.calls[0]?.[0];
    expect(payload).toMatchObject({
      databaseType: "postgreSql",
      action: {
        kind: "create",
        routineKind: "function",
        schema: "public",
        name: "net_amount",
      },
    });
    if (payload?.action.kind === "create") {
      expect(payload.action.ddlSql).toContain('CREATE OR REPLACE FUNCTION "public"."net_amount"(gross numeric)');
    }
    // Transitions using the real server-returned signature key from refreshed snapshot
    expect(onRoutineCreated).toHaveBeenCalledWith(
      { kind: "function", schema: "public", name: "net_amount(gross numeric)" },
      createdProgram,
    );
  });

  it("detects manual SQL header name drift in create mode and recovers via Apply Template", () => {
    const { platform } = makePlatform(pgSnapshot);

    render(
      <Harness
        mode="create"
        routineKind="function"
        platform={platform}
        snapshot={pgSnapshot}
        schema="public"
        ddlTarget={pgTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
      />,
    );

    fireEvent.change(screen.getByLabelText("Routine name"), { target: { value: "net_amount" } });
    const createBtn = screen.getByRole("button", { name: "Create Function" });
    expect(createBtn).toBeEnabled();

    // Manually edit the CodeMirror SQL to use a different function name -> drift validation blocks Create
    const editorDom = screen.getByRole("textbox", { name: "Routine SQL definition" });
    const view = EditorView.findFromDOM(editorDom)!;
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: 'CREATE OR REPLACE FUNCTION "public"."other_name"()\nRETURNS text\nLANGUAGE sql\nAS $$ SELECT \'ok\'; $$;',
        },
      });
    });

    expect(screen.getByText(/does not match the CREATE statement header/i)).toBeVisible();
    expect(createBtn).toBeDisabled();

    // Clicking Apply Template restores synchronization and re-enables Create
    fireEvent.click(screen.getByRole("button", { name: "Apply Template" }));
    expect(screen.queryByText(/does not match the CREATE statement header/i)).not.toBeInTheDocument();
    expect(createBtn).toBeEnabled();
  });

  it("displays MySQL DROP + CREATE info banner, Properties card, and SQL Preview on edit", () => {
    const { platform } = makePlatform(mysqlSnapshot);

    render(
      <Harness
        mode="edit"
        routineKind="procedure"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="shop"
        program={mysqlProcedure}
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
      />,
    );

    expect(screen.getByText(/DROP IF EXISTS followed by CREATE/i)).toBeVisible();

    // Properties tab
    fireEvent.click(screen.getByRole("button", { name: "Properties" }));
    expect(screen.getByText("reconcile_orders(IN batch_size INT)")).toBeVisible();
    expect(screen.getByText("READS SQL DATA")).toBeVisible();
    expect(screen.getByText("Nightly reconciliation")).toBeVisible();

    // SQL Preview tab includes DROP PROCEDURE IF EXISTS + CREATE PROCEDURE
    fireEvent.click(screen.getByRole("button", { name: "SQL Preview" }));
    const preview = screen.getByRole("textbox", { name: "Read-only object definition" });
    expect(preview).toHaveTextContent("DROP PROCEDURE IF EXISTS `shop`.`reconcile_orders`;");
    expect(preview).toHaveTextContent("CREATE DEFINER = `app`@`%` PROCEDURE `shop`.`reconcile_orders`(IN batch_size INT)");
  });

  it("uses PG key identity arguments (never DEFAULT/OUT) for DROP and displays non-duplicated signature in Properties", async () => {
    const { platform, executeRoutineDdl } = makePlatform(pgSnapshot);
    const onRoutineDropped = vi.fn();

    render(
      <Harness
        mode="edit"
        routineKind="function"
        platform={platform}
        snapshot={pgSnapshot}
        schema="public"
        program={pgFunction}
        ddlTarget={pgTarget}
        connectionName="PG Prod"
        connectionEnvironment="production"
        readOnlyLock={false}
        runtimeKind="desktop"
        onRoutineDropped={onRoutineDropped}
      />,
    );

    // Properties tab must NOT double-append (...) on PG key.name "calc_discount(price numeric)"
    fireEvent.click(screen.getByRole("button", { name: "Properties" }));
    expect(screen.getByText("calc_discount(price numeric)", { selector: ".obj-hig-mono-badge" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Drop Function" }));
    const dialog = screen.getByRole("region", { name: "Drop Function" });
    const confirmDrop = within(dialog).getByRole("button", { name: "Confirm Drop Routine" });
    expect(confirmDrop).toBeDisabled();

    fireEvent.click(within(dialog).getByLabelText(/CASCADE/i));
    expect(dialog).toHaveTextContent('DROP FUNCTION "public"."calc_discount"(price numeric) CASCADE;');
    expect(dialog).not.toHaveTextContent("DEFAULT");
    expect(dialog).not.toHaveTextContent("OUT result");

    fireEvent.change(within(dialog).getByLabelText(/Type the routine name/i), {
      target: { value: "calc_discount" },
    });
    expect(confirmDrop).toBeEnabled();
    fireEvent.click(confirmDrop);

    await waitFor(() => {
      expect(executeRoutineDdl).toHaveBeenCalledWith(expect.objectContaining({
        action: {
          kind: "drop",
          routineKind: "function",
          schema: "public",
          name: "calc_discount(price numeric)",
          identityArguments: "price numeric",
          cascade: true,
        },
      }));
    });
    expect(onRoutineDropped).toHaveBeenCalledWith(pgFunction.key);
  });

  it("locks editing when program.definition is null while preserving Properties, Dependencies, and Drop", async () => {
    const lockedProgram: ProgramDefinition = {
      ...mysqlProcedure,
      definition: null,
    };
    const { platform, executeRoutineDdl } = makePlatform(mysqlSnapshot);

    render(
      <Harness
        mode="edit"
        routineKind="procedure"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="shop"
        program={lockedProgram}
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(/definition is NULL/i);
    expect(screen.queryByRole("button", { name: "Save Routine" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Routine SQL definition" })).not.toBeInTheDocument();

    // Properties & Dependencies tabs still work
    fireEvent.click(screen.getByRole("button", { name: "Properties" }));
    expect(screen.getByText("Nightly reconciliation")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dependencies" }));
    expect(screen.getAllByText(/No catalog-confirmed dependencies/i)).toHaveLength(2);

    // Drop remains available when unlocked
    fireEvent.click(screen.getByRole("button", { name: "Drop Procedure" }));
    const dialog = screen.getByRole("region", { name: "Drop Procedure" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm Drop Routine" }));
    await waitFor(() => {
      expect(executeRoutineDdl).toHaveBeenCalledTimes(1);
    });
    expect(executeRoutineDdl.mock.calls[0]?.[0]).toMatchObject({
      action: {
        kind: "drop",
        routineKind: "procedure",
        schema: "shop",
        name: "reconcile_orders",
      },
    });
  });

  it("shows clean read-only SQLite dialect adaptation notice", () => {
    const { platform } = makePlatform(sqliteSnapshot);
    render(
      <Harness
        mode="create"
        routineKind="function"
        platform={platform}
        snapshot={sqliteSnapshot}
        schema="main"
        readOnlyLock={false}
        runtimeKind="desktop"
      />,
    );
    expect(screen.getByText("Stored routines are not supported in SQLite")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Create Function" })).not.toBeInTheDocument();
  });

  it("uses ALTER fast path for MySQL metadata-only edits and enforces high-risk grant ack + PROD typed name on MySQL rebuild", async () => {
    const { platform, executeRoutineDdl } = makePlatform(mysqlSnapshot);
    executeRoutineDdl.mockResolvedValueOnce({
      kind: "refreshed",
      capture: {
        snapshot: { ...mysqlSnapshot, id: "snap-mysql-r2" },
        stored: true,
        changeSet: null,
      },
      warnings: [],
    });

    render(
      <Harness
        mode="edit"
        routineKind="procedure"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="shop"
        program={mysqlProcedure}
        ddlTarget={mysqlTarget}
        connectionName="Shop Prod"
        connectionEnvironment="production"
        readOnlyLock={false}
        runtimeKind="desktop"
      />,
    );

    const editorDom = screen.getByRole("textbox", { name: "Routine SQL definition" });
    const view = EditorView.findFromDOM(editorDom)!;
    const originalDoc = view.state.doc.toString();

    // 1. Metadata-only edit (COMMENT change) -> ALTER fast path, no DROP, no typed PROD name, grants preserved!
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: originalDoc.replace("Nightly reconciliation", "Updated reconciliation"),
        },
      });
    });

    expect(screen.getByText(/Metadata-only edit detected/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save Routine" }));
    const alterDialog = screen.getByRole("region", { name: "Alter Procedure Characteristics" });
    expect(alterDialog).toHaveTextContent("ALTER PROCEDURE `shop`.`reconcile_orders` COMMENT 'Updated reconciliation';");
    expect(within(alterDialog).queryByLabelText(/Type the routine name/i)).toBeNull();
    fireEvent.click(within(alterDialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => {
      expect(executeRoutineDdl).toHaveBeenCalledTimes(1);
    });
    const firstArg = executeRoutineDdl.mock.calls[0]?.[0] as {
      action?: { kind?: string; routineKind?: string; schema?: string; name?: string; comment?: string };
    } | undefined;
    expect(firstArg?.action).toMatchObject({
      kind: "alterCharacteristics",
      routineKind: "procedure",
      schema: "shop",
      name: "reconcile_orders",
      comment: "Updated reconciliation",
    });
    expect(screen.getByText(/characteristics updated via ALTER \(grants preserved\)/i)).toBeVisible();

    // 2. Body edit -> MySQL DROP + CREATE rebuild requires grants checkbox AND typed routine name on PROD,
    // and surfaces backend grant-loss warning banner with warning tone instead of plain green updated banner.
    executeRoutineDdl.mockResolvedValueOnce({
      kind: "refreshed",
      capture: {
        snapshot: { ...mysqlSnapshot, id: "snap-mysql-r3" },
        stored: true,
        changeSet: null,
      },
      warnings: [
        "MySQL rebuilt procedure `shop`.`reconcile_orders` via DROP + CREATE, which revokes routine-level grants. Re-apply EXECUTE / ALTER ROUTINE privileges as needed.",
      ],
    });

    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: view.state.doc.toString().replace("SELECT COUNT(*) FROM orders;", "SELECT 42;"),
        },
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Save Routine" }));
    const replaceDialog = screen.getByRole("region", { name: "Update Procedure" });
    const confirmBtn = within(replaceDialog).getByRole("button", { name: "Confirm & Execute" });
    expect(confirmBtn).toBeDisabled();

    // Typing name alone is not enough without acknowledging grant loss.
    fireEvent.change(within(replaceDialog).getByLabelText(/Type the routine name/i), {
      target: { value: "reconcile_orders" },
    });
    expect(confirmBtn).toBeDisabled();

    // Acknowledging routine-level grant loss unlocks Confirm.
    fireEvent.click(within(replaceDialog).getByLabelText(/drops routine-level EXECUTE/i));
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(executeRoutineDdl).toHaveBeenCalledTimes(2);
    });
    const warningBanner = screen.getByText(/revokes routine-level grants/i).closest(".obj-designer-banner");
    expect(warningBanner).toHaveAttribute("data-tone", "warning");
  });
});
