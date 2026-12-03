import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { MySqlEventDesigner, type MySqlEventDesignerProps } from "./MySqlEventDesigner";

const sampleEvent: ProgramDefinition = {
  key: { kind: "event", schema: "flow_prod", name: "purge_old_logs" },
  definition: "-- legacy",
  arguments: "",
  language: "SQL",
  resultType: null,
  owner: "rds_owner@%",
  table: null,
  enabled: "ENABLED",
  eventMeta: {
    definer: "rds_owner@%",
    status: "ENABLED",
    onCompletion: "PRESERVE",
    scheduleType: "RECURRING",
    executeAt: null,
    intervalValue: "1",
    intervalField: "DAY",
    starts: "2026-01-01 02:00:00",
    ends: null,
    timeZone: "+08:00",
    comment: "Daily log cleanup",
    body: "BEGIN\n  DELETE FROM logs WHERE created_at < NOW() - INTERVAL 30 DAY;\nEND",
  },
};

const mysqlSnapshot: DatabaseSnapshot = {
  id: "snap-mysql-1",
  sourceId: "src-mysql-1",
  capturedAt: "2026-12-03T00:00:00Z",
  fingerprint: "fp-1",
  database: { name: "flow_prod", databaseType: "mySql", version: "8.0.36" },
  schemas: [
    {
      name: "flow_prod",
      tables: [],
      views: [],
      enums: [],
      programs: [sampleEvent],
      dependencies: [],
    },
  ],
};

const mysqlTarget: SchemaDdlTarget = {
  databaseType: "mySql",
  sourceId: "src-mysql-1",
  host: "prod-rds.internal",
  port: 3306,
  database: "flow_prod",
  username: "app_user",
  profileUpdatedAt: "2026-12-03T00:00:00Z",
};

function makePlatform(overrides: Partial<NodalStudioPlatform> = {}) {
  const executeMySqlEventDdl = vi.fn<NodalStudioPlatform["executeMySqlEventDdl"]>().mockResolvedValue({
    kind: "refreshed",
    capture: {
      snapshot: { ...mysqlSnapshot, id: "snap-mysql-2" },
      stored: true,
      changeSet: null,
    } satisfies CaptureSnapshotResult,
  });
  const getMySqlEventSchedulerStatus = vi.fn<NodalStudioPlatform["getMySqlEventSchedulerStatus"]>().mockResolvedValue({
    status: "ON",
  });
  const platform = {
    executeMySqlEventDdl,
    getMySqlEventSchedulerStatus,
    ...overrides,
  } as unknown as NodalStudioPlatform;
  return { platform, executeMySqlEventDdl, getMySqlEventSchedulerStatus };
}

function Harness({
  language = "en",
  ...props
}: MySqlEventDesignerProps & { language?: Language }) {
  const i18n = useI18n(language);
  return (
    <I18nProvider value={i18n}>
      <MySqlEventDesigner {...props} />
    </I18nProvider>
  );
}

describe("MySqlEventDesigner", () => {
  it("switches across all 5 tabs, shows event_scheduler OFF banner, and preserves timezone in SQL preview", async () => {
    const { platform } = makePlatform({
      getMySqlEventSchedulerStatus: vi.fn().mockResolvedValue({ status: "OFF" }),
    });
    const onOpenSqlTab = vi.fn();

    render(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        event={sampleEvent}
        ddlTarget={mysqlTarget}
        connectionName="RDS Flow Prod"
        connectionEnvironment="production"
        readOnlyLock={false}
        runtimeKind="desktop"
        onOpenSqlTab={onOpenSqlTab}
      />,
    );

    expect(await screen.findByText(/event_scheduler: OFF/i)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(/will not execute automatically/i);

    // Switch to Schedule tab
    fireEvent.click(screen.getByRole("button", { name: "Schedule" }));
    expect(screen.getByLabelText("Time zone (TIME_ZONE)")).toHaveValue("+08:00");
    expect(screen.getByLabelText("Every")).toHaveValue("1");

    // Switch to Properties & Comment tab — verifies localized Event status (not Trigger status)
    fireEvent.click(screen.getByRole("button", { name: "Properties & Comment" }));
    expect(screen.getByLabelText("Comment")).toHaveValue("Daily log cleanup");
    expect(screen.getByText("Event status")).toBeVisible();
    expect(screen.queryByText("Trigger status")).not.toBeInTheDocument();

    // Switch to SQL Preview tab and open in SQL tab
    fireEvent.click(screen.getByRole("button", { name: "SQL Preview" }));
    expect(screen.getByRole("textbox", { name: "Read-only object definition" })).toHaveTextContent("SET SESSION time_zone = '+08:00';");
    fireEvent.click(screen.getByRole("button", { name: "Open in SQL Tab" }));
    expect(onOpenSqlTab).toHaveBeenCalledWith(expect.stringContaining("ALTER DEFINER = `rds_owner`@`%` EVENT `flow_prod`.`purge_old_logs`"), "purge_old_logs.sql");

    // Switch to Dependencies tab
    fireEvent.click(screen.getByRole("button", { name: "Dependencies" }));
    expect(screen.getAllByText(/No catalog-confirmed dependencies/i)).toHaveLength(2);
  });

  it("enforces R01 privilege lock when body is null while still permitting quick ENABLE/DISABLE", async () => {
    const { platform, executeMySqlEventDdl } = makePlatform();
    const lockedEvent: ProgramDefinition = {
      ...sampleEvent,
      definition: null,
      eventMeta: { ...sampleEvent.eventMeta!, body: null },
    };

    render(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        event={lockedEvent}
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(/EVENT_DEFINITION is NULL/i);
    expect(screen.queryByRole("button", { name: "Save Event" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Disable Event" }));
    const dialog = screen.getByRole("region", { name: "Change MySQL Event Status" });
    expect(dialog).toHaveTextContent("ALTER EVENT `flow_prod`.`purge_old_logs`");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => {
      expect(executeMySqlEventDdl).toHaveBeenCalledWith(expect.objectContaining({
        sourceId: "src-mysql-1",
        action: { kind: "setStatus", schema: "flow_prod", name: "purge_old_logs", status: "DISABLE" },
      }));
    });
  });

  it("enters read-only mode when readOnlyLock or Web Viewer is active", () => {
    const { platform } = makePlatform();

    const { rerender } = render(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        event={sampleEvent}
        ddlTarget={mysqlTarget}
        readOnlyLock
        runtimeKind="desktop"
      />,
    );

    expect(screen.getByText(/Read-only lock is enabled/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Save Event" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Drop Event" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Definer")).toBeDisabled();

    rerender(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        event={sampleEvent}
        ddlTarget={undefined}
        readOnlyLock={false}
        runtimeKind="web"
      />,
    );

    expect(screen.getByText(/Web Viewer is read-only/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Save Event" })).not.toBeInTheDocument();
  });

  it("tracks dirty edits, offers one-click RDS CURRENT_USER fix, and commits Save via confirmation modal", async () => {
    const { platform, executeMySqlEventDdl } = makePlatform();
    const onDirtyChange = vi.fn();
    const onDdlCommitted = vi.fn();

    render(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        event={sampleEvent}
        ddlTarget={mysqlTarget}
        connectionName="RDS Flow Staging"
        connectionEnvironment="staging"
        readOnlyLock={false}
        runtimeKind="desktop"
        onDirtyChange={onDirtyChange}
        onDdlCommitted={onDdlCommitted}
      />,
    );

    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(screen.getByText(/rds_owner@%/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Save Event" })).toBeDisabled();

    // Click one-click Use CURRENT_USER button (there are two: one in RDS banner, one inline)
    fireEvent.click(screen.getAllByRole("button", { name: "Use CURRENT_USER" })[0]);
    expect(screen.getByLabelText("Definer")).toHaveValue("CURRENT_USER");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole("button", { name: "Save Event" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Save Event" }));
    const dialog = screen.getByRole("region", { name: "Update MySQL Event" });
    expect(dialog).toHaveTextContent("RDS Flow Staging");
    expect(dialog).toHaveTextContent("ALTER EVENT `flow_prod`.`purge_old_logs`");
    expect(dialog).not.toHaveTextContent("DEFINER =");

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => {
      expect(executeMySqlEventDdl).toHaveBeenCalledTimes(1);
    });
    const alterPayload = executeMySqlEventDdl.mock.calls[0]?.[0];
    expect(alterPayload).toMatchObject({
      sourceId: "src-mysql-1",
      databaseType: "mySql",
    });
    expect(alterPayload?.action).toMatchObject({
      kind: "alter",
      spec: {
        schema: "flow_prod",
        name: "purge_old_logs",
        definer: null,
        timeZone: "+08:00",
      },
    });
    expect(onDdlCommitted).toHaveBeenCalledWith(mysqlTarget, expect.objectContaining({ stored: true }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("requires typing the exact event name to confirm Drop Event on production", async () => {
    const { platform, executeMySqlEventDdl } = makePlatform();
    const onEventDropped = vi.fn();

    render(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        event={sampleEvent}
        ddlTarget={mysqlTarget}
        connectionName="RDS Flow Prod"
        connectionEnvironment="production"
        readOnlyLock={false}
        runtimeKind="desktop"
        onEventDropped={onEventDropped}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Drop Event" }));
    const dialog = screen.getByRole("region", { name: "Drop MySQL Event" });
    expect(dialog).toHaveTextContent(/Production database warning/i);
    expect(dialog).toHaveTextContent("DROP EVENT `flow_prod`.`purge_old_logs`;");

    const confirmBtn = within(dialog).getByRole("button", { name: "Confirm Drop Event" });
    expect(confirmBtn).toBeDisabled();

    const input = within(dialog).getByLabelText(/Type the event name/i);
    fireEvent.change(input, { target: { value: "wrong_name" } });
    expect(confirmBtn).toBeDisabled();

    fireEvent.change(input, { target: { value: "purge_old_logs" } });
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(executeMySqlEventDdl).toHaveBeenCalledWith(expect.objectContaining({
        action: { kind: "drop", schema: "flow_prod", name: "purge_old_logs" },
      }));
    });
    expect(onEventDropped).toHaveBeenCalledWith(sampleEvent.key);
  });

  it("supports creating a new MySQL event with AT schedule and calls onEventCreated", async () => {
    const { platform, executeMySqlEventDdl } = makePlatform();
    const onEventCreated = vi.fn();

    render(
      <Harness
        mode="create"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        ddlTarget={mysqlTarget}
        connectionName="Dev MySQL"
        connectionEnvironment="development"
        readOnlyLock={false}
        runtimeKind="desktop"
        onEventCreated={onEventCreated}
      />,
    );

    const createBtn = screen.getByRole("button", { name: "Create Event" });
    expect(createBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Event name"), { target: { value: "once_cleanup" } });
    fireEvent.click(screen.getByRole("button", { name: "Schedule" }));
    fireEvent.click(screen.getByLabelText("One-time (AT)"));
    fireEvent.click(screen.getByRole("button", { name: "Use CURRENT_TIMESTAMP" }));

    expect(createBtn).toBeEnabled();
    fireEvent.click(createBtn);

    const dialog = screen.getByRole("region", { name: "Create MySQL Event" });
    expect(dialog).toHaveTextContent("CREATE EVENT `flow_prod`.`once_cleanup`");
    expect(dialog).toHaveTextContent("ON SCHEDULE AT CURRENT_TIMESTAMP");

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));
    await waitFor(() => {
      expect(executeMySqlEventDdl).toHaveBeenCalledTimes(1);
    });
    const createPayload = executeMySqlEventDdl.mock.calls[0]?.[0];
    expect(createPayload?.action).toMatchObject({
      kind: "create",
      spec: {
        schema: "flow_prod",
        name: "once_cleanup",
        schedule: { kind: "at", timestamp: "CURRENT_TIMESTAMP", interval: null },
      },
    });
    expect(onEventCreated).toHaveBeenCalledWith({ kind: "event", schema: "flow_prod", name: "once_cleanup" });
  });

  it("locks editing on pre-M2 legacy snapshots without eventMeta while still allowing quick status toggle and drop", async () => {
    const { platform, executeMySqlEventDdl } = makePlatform();
    const legacyEvent: ProgramDefinition = {
      key: { kind: "event", schema: "flow_prod", name: "legacy_job" },
      definition: "-- Schedule: EVERY 1 DAY\n-- Time zone: +08:00 · On completion: PRESERVE\n\nCALL legacy_proc();",
      arguments: "",
      language: "SQL",
      resultType: null,
      owner: "ops@%",
      table: null,
      enabled: "ENABLED",
    };

    render(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        event={legacyEvent}
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(/Refresh the schema to load full Event schedule/i);
    expect(screen.queryByRole("button", { name: "Save Event" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Definer")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Drop Event" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Disable Event" }));
    const dialog = screen.getByRole("region", { name: "Change MySQL Event Status" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));
    await waitFor(() => {
      expect(executeMySqlEventDdl).toHaveBeenCalledWith(expect.objectContaining({
        action: { kind: "setStatus", schema: "flow_prod", name: "legacy_job", status: "DISABLE" },
      }));
    });
  });

  it("preserves post-save positive feedback and dirty edits across snapshot.id updates", async () => {
    const updatedEvent: ProgramDefinition = {
      ...sampleEvent,
      owner: "app_user@%",
      eventMeta: { ...sampleEvent.eventMeta!, definer: "app_user@%" },
    };
    const refreshedSnapshot: DatabaseSnapshot = {
      ...mysqlSnapshot,
      id: "snap-mysql-2",
      schemas: [{ ...mysqlSnapshot.schemas[0], programs: [updatedEvent] }],
    };
    const { platform } = makePlatform({
      executeMySqlEventDdl: vi.fn().mockResolvedValue({
        kind: "refreshed",
        capture: { snapshot: refreshedSnapshot, stored: true, changeSet: null },
      }),
    });

    const onDirtyChange = vi.fn();
    let currentSnapshot = mysqlSnapshot;
    let currentEvent = sampleEvent;

    const { rerender } = render(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={currentSnapshot}
        schema="flow_prod"
        event={currentEvent}
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
        onDirtyChange={onDirtyChange}
        onDdlCommitted={(_target, capture) => {
          if (capture) {
            currentSnapshot = capture.snapshot;
            currentEvent = capture.snapshot.schemas[0].programs![0];
          }
        }}
      />,
    );

    // Edit Definer and commit Save
    fireEvent.click(screen.getAllByRole("button", { name: "Use CURRENT_USER" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save Event" }));
    const dialog = screen.getByRole("region", { name: "Update MySQL Event" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => {
      expect(screen.getByText(/Event “purge_old_logs” updated and snapshot refreshed\./i)).toBeVisible();
    });

    // Rerender with the refreshed snapshot.id (simulating App state update from onDdlCommitted)
    rerender(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={currentSnapshot}
        schema="flow_prod"
        event={currentEvent}
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
        onDirtyChange={onDirtyChange}
      />,
    );

    // (a) Post-save positive feedback banner stays visible across snapshot.id update
    expect(screen.getByText(/Event “purge_old_logs” updated and snapshot refreshed\./i)).toBeVisible();
    expect(screen.getByLabelText("Definer")).toHaveValue("app_user@%");

    // Now make a dirty edit in Properties & Comment
    fireEvent.click(screen.getByRole("button", { name: "Properties & Comment" }));
    fireEvent.change(screen.getByLabelText("Comment"), { target: { value: "Unsaved local edit" } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    // (b) An unrelated snapshot.id refresh arrives while dirty -> dirty edit must survive!
    rerender(
      <Harness
        mode="edit"
        platform={platform}
        snapshot={{ ...currentSnapshot, id: "snap-mysql-unrelated-3" }}
        schema="flow_prod"
        event={currentEvent}
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        runtimeKind="desktop"
        onDirtyChange={onDirtyChange}
      />,
    );

    expect(screen.getByLabelText("Comment")).toHaveValue("Unsaved local edit");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });

  it("skips live getMySqlEventSchedulerStatus in historyPreview and shows persistent validation banner across tabs", () => {
    const { platform, getMySqlEventSchedulerStatus } = makePlatform();
    render(
      <Harness
        mode="create"
        platform={platform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        historyPreview
        runtimeKind="desktop"
      />,
    );
    expect(getMySqlEventSchedulerStatus).not.toHaveBeenCalled();

    // Non-history create mode shows validation error banner even after switching to Schedule tab
    const { platform: livePlatform } = makePlatform();
    render(
      <Harness
        mode="create"
        platform={livePlatform}
        snapshot={mysqlSnapshot}
        schema="flow_prod"
        ddlTarget={mysqlTarget}
        readOnlyLock={false}
        historyPreview={false}
        runtimeKind="desktop"
      />,
    );
    const scheduleButtons = screen.getAllByRole("button", { name: "Schedule" });
    fireEvent.click(scheduleButtons[1]);
    expect(screen.getByText("Enter an event name.")).toBeVisible();
  });
});
