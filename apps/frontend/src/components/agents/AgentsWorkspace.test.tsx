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

describe("AgentsWorkspace 3-Column Command Center", () => {
  beforeEach(() => {
    resetInMemoryAgentStoreForTests();
  });

  it("renders left task queue, center role pipeline, and collapsible right context dock", async () => {
    renderWorkspace();

    // Role Pipeline Strip tabs
    const pipeline = screen.getByRole("tablist", { name: "Virtual Team Role Pipeline" });
    expect(pipeline).toBeTruthy();
    const reviewTab = screen.getByRole("tab", { name: /Review/ });
    fireEvent.click(reviewTab);
    expect(reviewTab.getAttribute("aria-selected")).toBe("true");

    // Right Context Dock shows connected DB and lets user opt-in to mount a table
    expect(screen.getByLabelText("Shared Context Dock")).toBeTruthy();
    expect(screen.getByText("opsique_harness")).toBeTruthy();
    const tableCheckbox = screen.getByLabelText("public.orders");
    fireEvent.click(tableCheckbox);

    await waitFor(() => {
      expect(screen.getByText(/Database context mounted|chars/)).toBeTruthy();
    });

    // Collapsing the Right Context Dock hides the dock cleanly
    const dockToggle = screen.getByRole("button", { name: "Context Dock" });
    fireEvent.click(dockToggle);
    expect(screen.queryByLabelText("Shared Context Dock")).toBeNull();
  });
});
