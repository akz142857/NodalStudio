import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CaptureSnapshotResult, SemanticBundle } from "./platform";
import { getPlatform } from "./platform";
import { reportSnapshot, reportSemantics } from "./test/schema-report-fixture";
import type { ComponentProps } from "react";
import type { InspectorPanel } from "./components/InspectorPanel";
import type { SchemaCanvasProps } from "./components/SchemaCanvas";
import { App } from "./App";

vi.mock("./components/InspectorPanel", () => ({ InspectorPanel: (props: ComponentProps<typeof InspectorPanel>) => <>
  <button onClick={() => props.onSelectSnapshot({ ...reportSnapshot, id: "older-snapshot" }, false)}>Open historical model</button>
  <button onClick={() => props.onSelectSnapshot(reportSnapshot, false)}>Open same object in history</button>
  <button onClick={() => props.onSelectSnapshot(reportSnapshot, true)}>Reopen same live object</button>
</> }));

const canvas = vi.hoisted(() => ({ props: undefined as SchemaCanvasProps | undefined }));
const positions = { "public.orders": { x: 100, y: 200, width: 280, height: 300 } };
vi.mock("./components/ConnectionPanel", () => ({ ConnectionPanel: ({ onSnapshot }: { onSnapshot: (result: CaptureSnapshotResult) => void }) => <button onClick={() => onSnapshot({ snapshot: reportSnapshot, changeSet: null, stored: true })}>Capture layout source</button> }));
vi.mock("./components/SchemaCanvas", () => ({ SchemaCanvas: (props: SchemaCanvasProps) => {
  canvas.props = props;
  const [result, setResult] = useState("");
  return <><p>{props.layoutLoaded ? "Layout loaded" : "Layout loading"}</p>
    <p>{props.savedView?.name ?? "Full workspace"}</p>
    <p>{props.temporaryViewLabel}</p>
    <button onClick={() => props.onApplyView?.(props.semantics?.savedViews[0])}>Open saved workspace</button>
    <button disabled={!props.layoutLoaded} onClick={() => {
      void Promise.resolve(props.onSaveLayout?.(positions)).then(() => setResult("Save completed"), (reason: unknown) => setResult(reason instanceof Error ? reason.message : "Save failed"));
    }}>Save test layout</button><p role="status">{result}</p></>;
} }));

function mount() {
  const platform = getPlatform();
  vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: "desktop", label: "Desktop runtime", version: "test" });
  const getSemantics = vi.spyOn(platform, "getSemantics");
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><App /></QueryClientProvider>);
  return { platform, getSemantics };
}

describe("App layout persistence wiring", () => {
  // A previous test may have persisted the expanded inspector after the debounce.
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it("opens layout saving only after the loaded snapshot's semantics finish loading", async () => {
    const { getSemantics } = mount();
    let finish!: (bundle: SemanticBundle) => void;
    getSemantics.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await screen.findByText("Desktop runtime");
    fireEvent.click(screen.getByRole("button", { name: "Capture layout source" }));
    expect(screen.getByText("Layout loading")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save test layout" })).toBeDisabled();
    act(() => { finish(reportSemantics); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save test layout" })).toBeEnabled());
  });

  it("binds relationship mutations to the current snapshot and rejects stale callbacks in history", async () => {
    const { platform, getSemantics } = mount();
    getSemantics.mockResolvedValue(reportSemantics);
    const remove = vi.spyOn(platform, "deleteLogicalRelationship").mockResolvedValue(true);
    const otherWrites = [
      vi.spyOn(platform, "createLogicalRelationship"), vi.spyOn(platform, "updateLogicalRelationship"),
      vi.spyOn(platform, "ignoreRelationshipInference"), vi.spyOn(platform, "restoreRelationshipInference"),
      vi.spyOn(platform, "applyRelationshipBatch"), vi.spyOn(platform, "undoRelationshipBatch"),
    ];
    await screen.findByText("Desktop runtime");
    fireEvent.click(screen.getByRole("button", { name: "Capture layout source" }));
    await screen.findByText("Layout loaded");
    const live = canvas.props!;
    const request = { sourceId: reportSnapshot.sourceId, snapshotId: reportSnapshot.id, action: "ignore" as const, entries: [{ key: "candidate" }] };
    const batch = { request, revision: "1", batchId: "review", approvedKeys: ["candidate"] };
    await expect(live.relationshipBatchApi!.apply({ ...batch, request: { ...request, snapshotId: "old" } })).rejects.toThrow();
    await act(() => live.onDeleteLogicalRelationship!("logical-1", 3));
    expect(remove).toHaveBeenCalledExactlyOnceWith(reportSnapshot.sourceId, "logical-1", reportSnapshot.id, 3);
    fireEvent.click(screen.getByRole("button", { name: "Expand right inspector" }));
    fireEvent.click(screen.getByRole("button", { name: "Open historical model" }));
    await screen.findByText("Historical snapshot.");
    const history = canvas.props!;
    expect(history.onCreateLogicalRelationship).toBeUndefined();
    expect(history.onUpdateLogicalRelationship).toBeUndefined();
    expect(history.onDeleteLogicalRelationship).toBeUndefined();
    expect(history.onIgnoreRelationshipInference).toBeUndefined();
    expect(history.onRestoreRelationshipInference).toBeUndefined();
    expect(history.relationshipBatchApi).toBeUndefined();
    const existing = reportSemantics.logicalRelationships[0];
    await expect(live.onCreateLogicalRelationship!({ ...existing, id: undefined })).rejects.toThrow();
    await expect(live.onUpdateLogicalRelationship!(existing)).rejects.toThrow();
    await expect(live.onDeleteLogicalRelationship!("logical-2", 7)).rejects.toThrow();
    await expect(live.onIgnoreRelationshipInference!("candidate")).rejects.toThrow();
    await expect(live.onRestoreRelationshipInference!("candidate")).rejects.toThrow();
    await expect(live.relationshipBatchApi!.apply(batch)).rejects.toThrow();
    await expect(live.relationshipBatchApi!.undo(request.sourceId, batch.batchId)).rejects.toThrow();
    expect(remove).toHaveBeenCalledTimes(1);
    for (const write of otherWrites) expect(write).not.toHaveBeenCalled();
  });

  it("revokes previous callbacks permanently after a live → history → live round trip on the same object", async () => {
    const { platform, getSemantics } = mount();
    getSemantics.mockResolvedValue(reportSemantics);
    const remove = vi.spyOn(platform, "deleteLogicalRelationship").mockResolvedValue(true);
    await screen.findByText("Desktop runtime");
    fireEvent.click(screen.getByRole("button", { name: "Capture layout source" }));
    await screen.findByText("Layout loaded");
    const first = canvas.props!;
    fireEvent.click(screen.getByRole("button", { name: "Expand right inspector" }));
    fireEvent.click(screen.getByRole("button", { name: "Open same object in history" }));
    await screen.findByText("Historical snapshot.");
    expect(canvas.props!.snapshot).toBe(first.snapshot);
    expect(canvas.props!.onDeleteLogicalRelationship).toBeUndefined();
    await expect(first.onDeleteLogicalRelationship!("stale", 1)).rejects.toThrow();
    fireEvent.click(screen.getByRole("button", { name: "Reopen same live object" }));
    await waitFor(() => expect(canvas.props!.onDeleteLogicalRelationship).toBeDefined());
    expect(canvas.props!.snapshot).toBe(first.snapshot);
    await expect(first.onDeleteLogicalRelationship!("stale", 1)).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
    await act(() => canvas.props!.onDeleteLogicalRelationship!("current", 2));
    expect(remove).toHaveBeenCalledExactlyOnceWith(reportSnapshot.sourceId, "current", reportSnapshot.id, 2);
  });

  it("saves independent view layouts and blocks historical writes even when invoked directly", async () => {
    const { platform, getSemantics } = mount();
    const view = { id: "view-a", sourceId: reportSnapshot.sourceId, name: "Orders workspace", rootTableKeys: [reportSnapshot.schemas[0].tables[0].key], relationshipDepth: 0, updatedAt: "now" };
    getSemantics.mockResolvedValue({ ...reportSemantics, savedViews: [view] });
    const save = vi.spyOn(platform, "saveLayout").mockResolvedValue(undefined);
    vi.spyOn(platform, "listRecentSnapshotIds").mockResolvedValue([reportSnapshot.id]);
    vi.spyOn(platform, "getSnapshot").mockResolvedValue(reportSnapshot);
    await screen.findByText("Desktop runtime");
    fireEvent.click(screen.getByRole("button", { name: "Capture layout source" }));
    await screen.findByText("Layout loaded");
    fireEvent.click(screen.getByRole("button", { name: "Open saved workspace" }));
    await screen.findByText("Orders workspace");
    fireEvent.click(screen.getByRole("button", { name: "Save test layout" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(reportSnapshot.sourceId, view.id, positions, undefined, reportSnapshot.id));
    fireEvent.click(screen.getByRole("button", { name: "Expand right inspector" }));
    fireEvent.click(screen.getByRole("button", { name: "Open historical model" }));
    await screen.findByText("Historical snapshot.");
    await screen.findByText("Layout loaded");
    fireEvent.click(screen.getByRole("button", { name: "Save test layout" }));
    await screen.findByText(/Historical layouts are temporary/);
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Return to latest model" }));
    await screen.findByText("Orders workspace");
    expect(screen.queryByText("Historical snapshot.")).not.toBeInTheDocument();
  });

  it("returns platform failures to the canvas and saves with the current source's global view id", async () => {
    const { platform, getSemantics } = mount();
    getSemantics.mockResolvedValue(reportSemantics);
    const save = vi.spyOn(platform, "saveLayout").mockRejectedValueOnce(new Error("layout storage failed")).mockResolvedValue(undefined);
    await screen.findByText("Desktop runtime");
    fireEvent.click(screen.getByRole("button", { name: "Capture layout source" }));
    await screen.findByText("Layout loaded");
    fireEvent.click(screen.getByRole("button", { name: "Save test layout" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("layout storage failed"));
    expect(save).toHaveBeenCalledWith(reportSnapshot.sourceId, null, positions, undefined, reportSnapshot.id);
    fireEvent.click(screen.getByRole("button", { name: "Save test layout" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Save completed"));
  });
});
