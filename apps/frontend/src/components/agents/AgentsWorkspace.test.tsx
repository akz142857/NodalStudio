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

function renderWorkspace(props?: { sidebarOpen?: boolean; contextDockOpen?: boolean }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AgentsWorkspace
        snapshot={mockSnapshot}
        semantics={mockSemantics}
        ontologyDefinitions={[]}
        sidebarOpen={props?.sidebarOpen ?? true}
        contextDockOpen={props?.contextDockOpen ?? true}
        onOpenModelSettings={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe("AgentsWorkspace Multi-LLM Session Studio", () => {
  beforeEach(() => {
    resetInMemoryAgentStoreForTests();
  });

  it("starts with a Main Session, supports handoff to a new session, and mounts DB context", async () => {
    renderWorkspace();

    // Switch left activity rail to Sessions; default session list has 1 Main Session
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    const sessionList = screen.getByRole("tablist", { name: "Sessions" });
    expect(sessionList.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(screen.getByRole("tab", { name: /Main Session/ })).toBeTruthy();

    // Handoff to a new Review & Fix session
    fireEvent.click(screen.getByRole("button", { name: "Handoff to New Session" }));
    fireEvent.click(screen.getByRole("button", { name: "Create & Run" }));

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Review & Fix/ })).toBeTruthy();
    });

    // Right Context Dock shows connected DB and lets user opt-in to mount a table
    expect(screen.getByLabelText("Shared Context Dock")).toBeTruthy();
    expect(screen.getByText("opsique_harness")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("public.orders"));
    const virtualRelCheckbox = screen.getByLabelText("Include related virtual relationships");
    fireEvent.click(virtualRelCheckbox);
    expect(virtualRelCheckbox).not.toBeChecked();

    await waitFor(() => {
      expect(screen.getByText(/202 \/ 12,000 chars/)).toBeTruthy();
    });
  });

  it("hides left sidebar and right context dock when controlled off by global header toggles", () => {
    renderWorkspace({ sidebarOpen: false, contextDockOpen: false });
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByLabelText("Shared Context Dock")).toBeNull();
  });
});
