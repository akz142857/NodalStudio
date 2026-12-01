import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { resetInMemoryAgentStoreForTests } from "../code-view/agents/agent-storage";
import { AgentsWorkspace } from "./AgentsWorkspace";

const mockSnapshot: DatabaseSnapshot = {
  id: "snap-1",
  sourceId: "src-1",
  capturedAt: "2026-12-01T00:00:00Z",
  fingerprint: "fp-1",
  database: {
    name: "opsique_harness",
    databaseType: "postgreSql",
    version: "16.4",
  },
  schemas: [
    {
      name: "public",
      views: [],
      enums: [],
      tables: [
        {
          key: { kind: "table", schema: "public", name: "orders" },
          tableKind: "ordinary",
          comment: "Order table",
          primaryKey: { name: "orders_pkey", columns: ["id"] },
          foreignKeys: [],
          indexes: [],
          constraints: [],
          columns: [
            {
              name: "id",
              ordinalPosition: 1,
              formattedType: "uuid",
              typeSchema: "pg_catalog",
              typeName: "uuid",
              nullable: false,
              defaultValue: null,
              identity: null,
              generated: false,
              comment: null,
            },
          ],
        },
      ],
    },
  ],
};

const mockSemantics: SemanticBundle = {
  annotations: [],
  orphanedAnnotations: [],
  domainGroups: [],
  savedViews: [],
  layout: null,
  logicalRelationships: [],
  ignoredRelationshipInferences: [],
};

function renderWorkspace() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AgentsWorkspace
        snapshot={mockSnapshot}
        semantics={mockSemantics}
        ontologyDefinitions={[]}
        onOpenModelSettings={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe("AgentsWorkspace Dynamic Lead + Specialist Command Center", () => {
  beforeEach(() => {
    resetInMemoryAgentStoreForTests();
  });

  it("starts with a single Lead Agent, allows creating/removing specialists, and mounts DB context", async () => {
    renderWorkspace();

    // Default roster has only 1 Lead Agent tab (no rigid 4-step pipeline)
    const roster = screen.getByRole("tablist", { name: "Project Agent Roster" });
    expect(roster).toBeTruthy();
    const initialTabs = roster.querySelectorAll('[role="tab"]');
    expect(initialTabs).toHaveLength(1);
    expect(initialTabs[0]?.textContent).toContain("Lead Agent");

    // Create a specialist via preset + submit
    fireEvent.click(screen.getByRole("button", { name: /\+ Add Agent/ }));
    fireEvent.click(screen.getByRole("button", { name: "Database Specialist" }));
    fireEvent.click(screen.getByRole("button", { name: "Create Agent" }));

    await waitFor(() => {
      const specialistTab = screen.getByRole("tab", { name: /Database Specialist/ });
      expect(specialistTab.getAttribute("aria-selected")).toBe("true");
    });

    // Remove the specialist -> falls back cleanly to Lead Agent
    fireEvent.click(screen.getByRole("button", { name: "Remove agent: Database Specialist" }));
    await waitFor(() => {
      expect(screen.queryByRole("tab", { name: /Database Specialist/ })).toBeNull();
      expect(screen.getByRole("tab", { name: /Lead Agent/ }).getAttribute("aria-selected")).toBe("true");
    });

    // Right Context Dock shows connected DB and lets user opt-in to mount a table & toggle virtual FKs
    expect(screen.getByLabelText("Shared Context Dock")).toBeTruthy();
    expect(screen.getByText("opsique_harness")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("public.orders"));
    const virtualRelCheckbox = screen.getByLabelText("Include related virtual relationships");
    fireEvent.click(virtualRelCheckbox);
    expect(virtualRelCheckbox).not.toBeChecked();

    await waitFor(() => {
      expect(screen.getByText(/Database context mounted/)).toBeTruthy();
    });

    // Zero-API Team Planning drawer works without any API connection
    fireEvent.click(screen.getByRole("button", { name: /Plan Team/ }));
    expect(screen.getByRole("button", { name: "Copy Planning Prompt" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy Planning Prompt" }));
  });

  it("hides left sidebar and right context dock when controlled off by global header toggles", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <AgentsWorkspace
          snapshot={mockSnapshot}
          semantics={mockSemantics}
          ontologyDefinitions={[]}
          sidebarOpen={false}
          contextDockOpen={false}
          onOpenModelSettings={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByLabelText("Projects & Task Queue")).toBeNull();
    expect(screen.queryByLabelText("Shared Context Dock")).toBeNull();
  });
});
