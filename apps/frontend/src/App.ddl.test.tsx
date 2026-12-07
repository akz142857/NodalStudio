import { chooseStructureTool } from "./test/structure-tools";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { getPlatform } from "./platform";
import { reportSnapshot } from "./test/schema-report-fixture";
import type { CaptureSnapshotResult } from "./platform";
import type { SchemaCanvasProps } from "./components/SchemaCanvas";
vi.mock("./components/ConnectionPanel", () => ({
  ConnectionPanel: ({ onSnapshot, onDatabaseCleared }: {
    onSnapshot: (result: CaptureSnapshotResult) => void;
    onDatabaseCleared: () => void;
  }) => <>
    <button type="button" onClick={() => onSnapshot({ snapshot: reportSnapshot, stored: true, changeSet: null })}>Load live workspace</button>
    <button type="button" onClick={onDatabaseCleared}>Clear live workspace</button>
  </>,
}));
vi.mock("./components/SchemaCanvas", () => ({ SchemaCanvas: ({ snapshot }: SchemaCanvasProps) => <p>Live workspace {snapshot.id}</p> }));
vi.mock("./components/DdlImportPanel", () => ({ DdlImportPanel: ({ onClose, onReturn }: { onClose: () => void; onReturn: () => void }) => <section aria-label="Read-only DDL import preview"><button type="button" onClick={onReturn}>Return to database</button><button type="button" onClick={onClose}>Close DDL preview</button></section> }));
describe("DDL preview workspace isolation", () => {
  beforeEach(() => { localStorage.clear(); window.history.replaceState(null, "", "/"); }); afterEach(() => vi.restoreAllMocks());
  it.each(["desktop", "web"] as const)("opens without a connection and returns to the existing workspace on %s", async (kind) => {
    const platform = getPlatform(); vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind, label: `${kind} fixture`, version: "test" }); vi.spyOn(platform, "loadSharedBundle").mockResolvedValue(null);
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><App /></QueryClientProvider>); await screen.findByText(`${kind} fixture`);
    expect(screen.queryByRole("group", { name: "Workspace actions" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Structure tools" })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "P", ctrlKey: true, shiftKey: true });
    fireEvent.click(screen.getByRole("option", { name: "Open read-only DDL preview" }));
    expect(await screen.findByRole("region", { name: "Read-only DDL import preview" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close DDL preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Load live workspace" })); expect(screen.getByText(`Live workspace ${reportSnapshot.id}`)).toBeVisible();
    const liveCanvas = screen.getByText(`Live workspace ${reportSnapshot.id}`);
    const capture = vi.spyOn(platform, "capturePostgresSnapshot"); const query = vi.spyOn(platform, "executeReadonlyQuery"); const save = vi.spyOn(platform, "saveLayout");
    chooseStructureTool("Preview DDL…"); await screen.findByRole("region", { name: "Read-only DDL import preview" });
    fireEvent.keyDown(window, { key: "r", metaKey: true });
    expect(capture).not.toHaveBeenCalled(); expect(query).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
    const preview = screen.getByRole("region", {name:"Read-only DDL import preview"});
    fireEvent.click(screen.getByRole("button", {name:"Return to database"}));
    expect(screen.getByText(`Live workspace ${reportSnapshot.id}`)).toBe(liveCanvas);
    expect(preview).toBeInTheDocument(); expect(preview).not.toBeVisible();
    chooseStructureTool("Preview DDL…");
    expect(screen.getByRole("region", {name:"Read-only DDL import preview"})).toBe(preview);
    fireEvent.click(screen.getByRole("button", { name: "Close DDL preview" })); expect(screen.getByText(`Live workspace ${reportSnapshot.id}`)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Structure tools" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear live workspace" }));
    expect(screen.queryByRole("button", { name: "Structure tools" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load live workspace" }));
    expect(screen.getByRole("button", { name: "Structure tools" })).toHaveAttribute("aria-expanded", "false");
  });
  it("provides a read-only preview command before loading any database", async () => {
    const platform = getPlatform(); vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: "web", label: "Web fixture", version: "test" }); vi.spyOn(platform, "loadSharedBundle").mockResolvedValue(null);
    render(<QueryClientProvider client={new QueryClient()}><App /></QueryClientProvider>); await screen.findByText("Web fixture");
    fireEvent.keyDown(document.body, { key: "P", ctrlKey: true, shiftKey: true });
    fireEvent.click(screen.getByRole("option", { name: "Open read-only DDL preview" }));
    expect(await screen.findByRole("region", { name: "Read-only DDL import preview" })).toBeVisible();
  });
});
