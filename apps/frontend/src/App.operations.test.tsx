import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { getPlatform } from "./platform";
import type { CaptureSnapshotResult, DatabaseSnapshot } from "./platform";
import type { ChangeReviewWorkspace } from "./platform/change-review-types";
import { diagramChangeSet } from "./test/diagram-comparison-fixture";
import { reportSemantics, reportSnapshot } from "./test/schema-report-fixture";
import { DatabaseSnapshotHeader } from "./components/DatabaseSnapshotHeader";
import type { SchemaCanvasProps } from "./components/SchemaCanvas";
const other = { ...reportSnapshot, sourceId: "other-source", id: "other-snapshot", database: { ...reportSnapshot.database, name: "Other Commerce" } };
vi.mock("./components/ConnectionPanel", () => ({ ConnectionPanel: ({ onSnapshot }: { onSnapshot: (result: CaptureSnapshotResult) => void }) => <>
  <button onClick={() => onSnapshot({ snapshot: reportSnapshot, stored: true, changeSet: null })}>Load operation fixture</button>
  <button onClick={() => onSnapshot({ snapshot: other, stored: true, changeSet: null })}>Load other source</button>
</> }));
vi.mock("./components/SchemaCanvas", () => ({ SchemaCanvas: ({ snapshot, onOpenHistory, refreshState, onSelectTable, selectedTable }: SchemaCanvasProps) => <>
  <DatabaseSnapshotHeader snapshot={snapshot} onOpenHistory={onOpenHistory} refreshState={refreshState} />
  <p data-testid="operation-canvas">{snapshot.sourceId} · {snapshot.id}</p>
  <button onClick={() => onSelectTable(snapshot.schemas[0].tables[1], "total")}>Select order field</button>
  <output data-testid="selected-table">{selectedTable?.key.name}</output>
</> }));
async function mount() {
  const platform = getPlatform();
  vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: "desktop", label: "Desktop test runtime", version: "test" });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><App /></QueryClientProvider>);
  await screen.findByText("Desktop test runtime"); fireEvent.click(screen.getByRole("button", { name: "Load operation fixture" }));
  return platform;
}
const refresh = () => screen.getAllByRole("button", { name: "Refresh schema" })[0];
function reviewFor(snapshot: DatabaseSnapshot, pendingCount: number): ChangeReviewWorkspace {
  return { sourceId: snapshot.sourceId, roundId: "round", baseline: "baseline", target: snapshot.id,
    baselineAt: snapshot.capturedAt, targetAt: snapshot.capturedAt, revision: snapshot.id, initialized: true,
    pendingCount, impactCount: pendingCount, structureCount: 0, total: pendingCount, nextCursor: null,
    completed: false, identityChanged: false, items: [], events: [], coverage: "observedMetadataOnly" };
}
describe("App snapshot operation feedback", () => {
  beforeEach(() => localStorage.clear()); afterEach(() => vi.restoreAllMocks());
  it("places Settings to the right of notifications in the topbar and hosts review + structure tools in the model subview bar", async () => {
    vi.spyOn(getPlatform(), "getSemantics").mockResolvedValue(reportSemantics);
    await mount();
    const appTools = within(screen.getByRole("group", { name: "Application tools" }));
    for (const name of ["Refresh schema", "Open Cloud Sync", "Open notifications", "Open Settings"]) {
      const button = appTools.getByRole("button", { name });
      for (const child of button.children) expect(child).toHaveAttribute("aria-hidden", "true");
    }
    const appButtons = appTools.getAllByRole("button").map((btn) => btn.getAttribute("aria-label"));
    expect(appButtons.indexOf("Open Settings")).toBeGreaterThan(appButtons.indexOf("Open notifications"));
    expect(appTools.queryByRole("button", { name: "Review changes" })).not.toBeInTheDocument();
    expect(appTools.queryByRole("button", { name: "Structure tools" })).not.toBeInTheDocument();

    const workspaceTools = within(screen.getByRole("group", { name: "Workspace actions" }));
    for (const name of ["Review changes", "Structure tools"]) {
      const button = workspaceTools.getByRole("button", { name });
      for (const child of button.children) expect(child).toHaveAttribute("aria-hidden", "true");
    }
    const trigger = workspaceTools.getByRole("button", { name: "Structure tools" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveAttribute("aria-pressed", "true"));
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = within(workspaceTools.getByRole("menu", { name: "Structure tools" }));
    expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Preview DDL…", "Structure preflight", "Export structure document…", "Export interactive viewer…",
    ]);
    expect(menu.getByRole("separator")).toBeInTheDocument();
    const ddl = menu.getByRole("menuitem", { name: "Preview DDL…" });
    expect(ddl).toHaveFocus();
    fireEvent.keyDown(ddl, { key: "ArrowDown" });
    const preflight = menu.getByRole("menuitem", { name: "Structure preflight" });
    expect(preflight).toHaveFocus();
    fireEvent.keyDown(preflight, { key: "End" });
    const viewer = menu.getByRole("menuitem", { name: "Export interactive viewer…" });
    expect(viewer).toHaveFocus();
    fireEvent.keyDown(viewer, { key: "Escape" });
    expect(trigger).toHaveFocus();
    expect(workspaceTools.queryByRole("menu")).not.toBeInTheDocument();

    // Entering Review changes keeps the model subview bar visible so users can switch right back to ER Model.
    fireEvent.click(workspaceTools.getByRole("button", { name: "Review changes" }));
    expect(screen.getByRole("button", { name: "Review changes" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "ER Model" }));
    expect(screen.getByRole("button", { name: "ER Model" })).toHaveAttribute("aria-pressed", "true");

    // Database mode topbar stays clean without model-scoped structure tools, while keeping Refresh schema.
    fireEvent.click(screen.getByRole("button", { name: "Database" }));
    expect(screen.queryByRole("button", { name: "Review changes" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Structure tools" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh schema" })).toBeVisible();

    // Agents mode hides database-scoped Refresh schema from the topbar.
    fireEvent.click(within(screen.getByRole("group", { name: "View mode" })).getByRole("button", { name: "Agents" }));
    expect(screen.queryByRole("button", { name: "Refresh schema" })).not.toBeInTheDocument();

    // Return to Model and test outside click + Structure preflight opening.
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    const modelTrigger = screen.getByRole("button", { name: "Structure tools" });
    fireEvent.click(modelTrigger);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Open Settings" }));
    expect(modelTrigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(modelTrigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Structure preflight" }));
    expect(screen.queryByRole("menu", { name: "Structure tools" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Structure preflight" })).toBeVisible();
  });
  it("locates an exact review column and restores the filtered queue and its note on return", async () => {
    const table = reportSnapshot.schemas[0].tables[1];
    const object = { kind: "column" as const, schema: table.key.schema + "." + table.key.name, name: "total" };
    const review = { ...reviewFor(reportSnapshot, 1), impactCount: 0, structureCount: 1 };
    vi.spyOn(getPlatform(), "getChangeReview").mockImplementation((_, request) => Promise.resolve({
      ...review, items: request?.view !== "structure" ? [] : [{
        key: "new-total", kind: "structure", title: "public.orders.total", object, reason: "addColumn", operationType: "addColumn",
        risk: "medium", before: null, after: { name: "total" }, evidence: "e1", status: "open", note: "", actions: ["seen", "defer"],
      }],
    }));
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    await screen.findByRole("heading", { name: "public.orders.total" });
    fireEvent.change(screen.getByRole("textbox", { name: "Find an item" }), { target: { value: "orders" } });
    const reason = "Reason for deferral, archival or accepted limitation";
    fireEvent.change(await screen.findByLabelText(reason), { target: { value: "Check the billing job" } });
    fireEvent.click(screen.getByRole("button", { name: "Locate in model" }));
    expect(await screen.findByTestId("selected-table")).toHaveTextContent("orders");
    fireEvent.click(screen.getByRole("button", { name: "Back to review" }));
    expect(screen.getByRole("textbox", { name: "Find an item" })).toHaveValue("orders");
    expect(screen.getByLabelText(reason)).toHaveValue("Check the billing job");
  });

  it("offers direct review after a manual schema change and scopes pending counts to the current source", async () => {
    const updated = { ...reportSnapshot, id: "updated-model" };
    const platform = getPlatform();
    let currentReview = reviewFor(reportSnapshot, 0);
    const loadReview = vi.spyOn(platform, "getChangeReviewSummary").mockImplementation((sourceId) =>
      Promise.resolve(sourceId === other.sourceId ? reviewFor(other, 0) : currentReview));
    const loadQueue = vi.spyOn(platform, "getChangeReview").mockImplementation(() => Promise.resolve(currentReview));
    await mount();
    await waitFor(() => expect(loadReview).toHaveBeenCalledWith(reportSnapshot.sourceId));
    expect(screen.getByRole("button", { name: "Review changes" })).toBeVisible();
    vi.spyOn(platform, "capturePostgresSnapshot").mockImplementation(() => {
      currentReview = reviewFor(updated, 3);
      return Promise.resolve({ snapshot: updated, stored: true, changeSet: diagramChangeSet });
    });
    fireEvent.click(refresh());
    const viewChanges = await screen.findByRole("button", { name: "View changes" });
    expect(screen.getByRole("button", { name: "Review changes (3 pending)" })).toBeVisible();
    fireEvent.click(viewChanges);
    expect(screen.getByRole("button", { name: "Current review" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(loadQueue).toHaveBeenCalledWith(updated.sourceId, expect.objectContaining({ view: "structure" })));
    expect(screen.queryByRole("button", { name: "View changes" })).not.toBeInTheDocument();
    const filter = await screen.findByRole("textbox", { name: "Find an item" });
    fireEvent.change(filter, { target: { value: "orders" } });
    const navigation = within(screen.getByRole("group", { name: "View mode" }));
    fireEvent.click(navigation.getByRole("button", { name: "Database" }));
    expect(filter).not.toBeVisible();
    fireEvent.click(navigation.getByRole("button", { name: "Model" }));
    expect(screen.getByRole("button", { name: "Current review" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /^All structure changes/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("textbox", { name: "Find an item" })).toBe(filter);
    expect(filter).toHaveValue("orders");
    fireEvent.click(screen.getByRole("button", { name: "Load other source" }));
    expect(screen.getByRole("button", { name: "Review changes" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Review changes (3 pending)" })).not.toBeInTheDocument();
  });
  it("keeps the source sidebar for navigation and opens History from the Database title", async () => {
    await mount();
    expect(screen.queryByRole("region",{name:"Active snapshot"})).toBeNull();
    expect(document.querySelector(".sidebar")?.textContent).not.toContain("Snapshot");
    expect(screen.getAllByRole("button",{name:"Refresh schema"})).toHaveLength(1);
    const collapse = screen.queryByRole("button",{name:"Collapse right inspector"});
    if (collapse) fireEvent.click(collapse);
    fireEvent.click(screen.getByRole("button",{name:"Open schema history"}));
    expect(screen.getByRole("complementary", { name: "Inspector" })).toBeVisible();
    expect(await screen.findByRole("region",{name:"Schema history"})).toBeVisible();
    expect(screen.getByRole("region",{name:"Viewing snapshot details"})).toHaveTextContent(reportSnapshot.fingerprint);
  });
  it("keeps the active ontology definition draft when leaving Model", async () => {
    vi.spyOn(getPlatform(), "listOntology").mockResolvedValue([]);
    await mount();
    const navigation = within(screen.getByRole("group", { name: "View mode" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Ontology" }));
      await import("./components/ontology/OntologyWorkspace");
    });
    const add = screen.getByRole("button", { name: "New Definition" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    const draft = screen.getByLabelText("Definition Name");
    fireEvent.change(draft, { target: { value: "Unfinished order definition" } });
    fireEvent.click(navigation.getByRole("button", { name: "Agents" }));
    expect(draft).toBeInTheDocument();
    expect(draft).not.toBeVisible();
    fireEvent.click(navigation.getByRole("button", { name: "Model" }));
    expect(screen.getByRole("button", { name: "Ontology" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("textbox", { name: "Definition Name" })).toBe(draft);
    expect(draft).toHaveValue("Unfinished order definition");
  });
  it("keeps normal refreshes quiet, reports errors, blocks duplicates and retries with the current source", async () => {
    const platform = await mount(); let reject!: (reason: Error) => void;
    const capture = vi.spyOn(platform, "capturePostgresSnapshot").mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; })).mockResolvedValue({ snapshot: reportSnapshot, stored: false, changeSet: null });
    const button = refresh(); fireEvent.click(button); fireEvent.click(button);
    expect(screen.queryByRole("group", { name: "Snapshot refresh" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Refreshing…" })[0]).toBeDisabled(); expect(capture).toHaveBeenCalledOnce();
    await act(() => Promise.resolve(reject(new Error("Connection interrupted"))));
    const failure = within(screen.getByRole("group", { name: "Snapshot refresh" })).getByRole("alert");
    expect(failure).toHaveTextContent("The loaded snapshot remains available");
    expect(failure).toHaveTextContent("Connection interrupted");
    expect(screen.getByTestId("operation-canvas")).toHaveTextContent(reportSnapshot.id);
    fireEvent.click(screen.getByRole("button", { name: "Retry snapshot refresh" }));
    await waitFor(() => expect(refresh()).toBeEnabled());
    expect(capture).toHaveBeenCalledTimes(2); expect(capture).toHaveBeenLastCalledWith(reportSnapshot.sourceId, "manual");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Snapshot refresh" })).not.toBeInTheDocument();
  });
  it("keeps automatic refresh enabled without replacing unchanged models or clearing the selected field", async () => {
    const timers = vi.spyOn(window, "setInterval");
    const platform = await mount();
    let finish!: (result: CaptureSnapshotResult) => void;
    const capture = vi.spyOn(platform, "capturePostgresSnapshot").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Select order field" }));
    const header = screen.getByRole("banner", { name: "Database snapshot context" });
    const initialContent = header.innerHTML;
    const field = document.querySelector('[data-column-focus="true"]');
    expect(field).toHaveTextContent("Calculated order total");
    const getSemantics = vi.spyOn(platform, "getSemantics");
    const tick = timers.mock.calls.filter(([, delay]) => delay === 30_000).at(-1)?.[0];
    expect(tick).toBeTypeOf("function");

    for (let poll = 0; poll < 2; poll += 1) {
      act(() => tick!());
      expect(capture).toHaveBeenLastCalledWith(reportSnapshot.sourceId, "background");
      expect(header.innerHTML).toBe(initialContent);
      expect(screen.getByRole("button", { name: "Refreshing…" })).toHaveAttribute("aria-busy", "true");
      await act(() => Promise.resolve(finish({ snapshot: reportSnapshot, stored: false, changeSet: null })));
      expect(header.innerHTML).toBe(initialContent);
      expect(screen.getByTestId("selected-table")).toHaveTextContent("orders");
      expect(document.querySelector('[data-column-focus="true"]')).toBe(field);
    }
    expect(capture).toHaveBeenCalledTimes(2);
    expect(getSemantics).not.toHaveBeenCalled();

    act(() => tick!());
    await act(() => Promise.resolve(finish({ snapshot: { ...reportSnapshot, id: "updated-model", fingerprint: "changed-structure" }, stored: true, changeSet: null })));
    expect(screen.getByTestId("operation-canvas")).toHaveTextContent("updated-model");
    expect(getSemantics).toHaveBeenCalled();

    // Background refresh capturing a new snapshot while in Agents mode must not yank the user back to Model.
    const navigation = within(screen.getByRole("group", { name: "View mode" }));
    fireEvent.click(navigation.getByRole("button", { name: "Agents" }));
    expect(navigation.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-pressed", "true");
    const agentsTick = timers.mock.calls.filter(([, delay]) => delay === 30_000).at(-1)?.[0];
    expect(agentsTick).toBeTypeOf("function");
    act(() => agentsTick!());
    await act(() => Promise.resolve(finish({ snapshot: { ...reportSnapshot, id: "updated-in-agents", fingerprint: "changed-in-agents" }, stored: true, changeSet: null })));
    expect(navigation.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-pressed", "true");
    expect(navigation.getByRole("button", { name: "Model" })).toHaveAttribute("aria-pressed", "false");
  });
  it.each(["success", "failure"])("does not replace the current source or show a late refresh %s", async (outcome) => {
    const platform = await mount(); let finish!: (value: CaptureSnapshotResult) => void; let fail!: (error: Error) => void;
    vi.spyOn(platform, "capturePostgresSnapshot").mockImplementation(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    fireEvent.click(refresh()); fireEvent.click(screen.getByRole("button", { name: "Load other source" }));
    expect(screen.queryByRole("group", { name: "Snapshot refresh" })).not.toBeInTheDocument();
    await act(async () => { if (outcome === "success") finish({ snapshot: { ...reportSnapshot, id: "late-id" }, stored: true, changeSet: null }); else fail(new Error("Old source failed")); await Promise.resolve(); });
    expect(screen.getByTestId("operation-canvas")).toHaveTextContent("other-source · other-snapshot");
    expect(screen.queryByText("Old source failed")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Snapshot refresh" })).not.toBeInTheDocument();
  });
});
