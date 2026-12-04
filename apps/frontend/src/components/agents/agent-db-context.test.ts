import { describe, expect, it } from "vitest";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { buildHandoffMarkdown, buildTeamPlanningPrompt } from "../code-view/agents/agent-handoff";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import {
  compileAgentDatabaseContext,
  EMPTY_DB_CONTEXT_SELECTION,
  sanitizeLogicalDatabaseName,
} from "./agent-db-context";

const sampleSnapshot: DatabaseSnapshot = {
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
          comment: "Customer orders",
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
              comment: "Order primary key",
            },
            {
              name: "status",
              ordinalPosition: 2,
              formattedType: "text",
              typeSchema: "pg_catalog",
              typeName: "text",
              nullable: false,
              defaultValue: null,
              identity: null,
              generated: false,
              comment: null,
            },
          ],
        },
        {
          key: { kind: "table", schema: "public", name: "payments" },
          tableKind: "ordinary",
          comment: null,
          primaryKey: { name: "payments_pkey", columns: ["id"] },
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
            {
              name: "order_id",
              ordinalPosition: 2,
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

const sampleSemantics: SemanticBundle = {
  annotations: [
    {
      sourceId: "src-1",
      objectKey: { kind: "table", schema: "public", name: "orders" },
      description: "Core order ledger",
      tags: ["commerce", "core"],
      owner: "checkout",
      isCore: true,
      updatedAt: "2026-12-01T00:00:00Z",
    },
  ],
  orphanedAnnotations: [],
  domainGroups: [],
  savedViews: [
    {
      id: "view-checkout",
      sourceId: "src-1",
      name: "Checkout Flow",
      rootTableKeys: [{ kind: "table", schema: "public", name: "orders" }],
      relationshipDepth: 1,
      updatedAt: "2026-12-01T00:00:00Z",
    },
  ],
  layout: null,
  logicalRelationships: [
    {
      id: "rel-1",
      sourceId: "src-1",
      name: "payment_belongs_to_order",
      source: { schema: "public", table: "payments", columns: ["order_id"] },
      target: { schema: "public", table: "orders", columns: ["id"] },
      cardinality: "manyToOne",
      status: "active",
      origin: "manual",
      note: "Virtual FK confirmed by checkout team",
      evidence: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    },
  ],
  ignoredRelationshipInferences: [],
};

const sampleOntology: ConfirmedDefinition[] = [
  {
    id: "ont-paid-orders",
    revision: 2,
    confirmedSnapshotId: "snap-1",
    impacts: [],
    sample: {
      month: "2026-11",
      expectedOrderIds: ["SECRET_ORDER_ROW_99999"],
    },
    definition: {
      name: "Paid Orders",
      timeZone: "Asia/Singapore",
      order: {
        name: "Order",
        table: { kind: "table", schema: "public", name: "orders" },
        idColumn: "id",
      },
      payment: {
        name: "Payment",
        table: { kind: "table", schema: "public", name: "payments" },
        orderIdColumn: "order_id",
        statusColumn: "status",
        successValue: "succeeded",
        paidAtColumn: "paid_at",
      },
    },
  },
];

describe("agent-db-context", () => {
  it("stays strictly opt-in and returns empty output when nothing is selected", () => {
    const compiled = compileAgentDatabaseContext({
      snapshot: sampleSnapshot,
      semantics: sampleSemantics,
      ontologyDefinitions: sampleOntology,
      selection: EMPTY_DB_CONTEXT_SELECTION,
    });
    expect(compiled.markdown).toBe("");
    expect(compiled.summary).toHaveLength(0);
    expect(compiled.charCount).toBe(0);
  });

  it("sanitizes SQLite absolute file paths to logical basename only", () => {
    expect(sanitizeLogicalDatabaseName("/Users/alice/private/prod.sqlite", "sqlite")).toBe("prod.sqlite");
    expect(sanitizeLogicalDatabaseName("C:\\Users\\alice\\secret\\local.db", "sqlite")).toBe("local.db");
    expect(sanitizeLogicalDatabaseName("opsique_harness", "postgreSql")).toBe("opsique_harness");
  });

  it("compiles selected model view (with 1-hop virtual FK expansion), annotations, and ontology without row samples", () => {
    const compiled = compileAgentDatabaseContext({
      snapshot: sampleSnapshot,
      semantics: sampleSemantics,
      ontologyDefinitions: sampleOntology,
      selection: {
        selectedViewIds: ["view-checkout"],
        selectedTableIds: [],
        selectedOntologyIds: ["ont-paid-orders"],
        includeVirtualRelationships: true,
      },
    });

    expect(compiled.selectedTableCount).toBe(2);
    expect(compiled.summary).toHaveLength(1);
    expect(compiled.summary[0]?.kind).toBe("database");
    expect(compiled.markdown).toContain("### Database: opsique_harness (postgreSql)");
    expect(compiled.markdown).toContain("#### Model Views");
    expect(compiled.markdown).toContain("Checkout Flow");
    expect(compiled.markdown).toContain("public.orders");
    expect(compiled.markdown).toContain("Core order ledger");
    expect(compiled.markdown).toContain("public.payments");
    expect(compiled.markdown).toContain("#### Virtual Relationships");
    expect(compiled.markdown).toContain("payment_belongs_to_order");
    expect(compiled.markdown).toContain("#### Confirmed Ontology Definitions");
    expect(compiled.markdown).toContain("Paid Orders");
    // Privacy guard: sample row IDs must never appear in compiled context.
    expect(compiled.markdown).not.toContain("SECRET_ORDER_ROW_99999");
  });

  it("truncates compiled markdown when exceeding maxChars budget", () => {
    const compiled = compileAgentDatabaseContext({
      snapshot: sampleSnapshot,
      semantics: sampleSemantics,
      ontologyDefinitions: sampleOntology,
      selection: {
        selectedViewIds: ["view-checkout"],
        selectedTableIds: [],
        selectedOntologyIds: ["ont-paid-orders"],
        includeVirtualRelationships: true,
      },
      maxChars: 180,
    });
    expect(compiled.truncated).toBe(true);
    expect(compiled.charCount).toBeLessThanOrEqual(180);
    expect(compiled.markdown.endsWith("...(truncated)")).toBe(true);
    expect(compiled.summary[0]?.truncated).toBe(true);
  });

  it("injects compiled database context into handoff markdown", () => {
    const compiled = compileAgentDatabaseContext({
      snapshot: sampleSnapshot,
      semantics: sampleSemantics,
      ontologyDefinitions: sampleOntology,
      selection: {
        selectedViewIds: [],
        selectedTableIds: ["public.orders"],
        selectedOntologyIds: [],
        includeVirtualRelationships: false,
      },
    });
    const task: AgentTaskRecord = {
      id: "task-1",
      repoKey: "repo-1",
      title: "Add order archive column",
      goal: "Support soft archiving",
      acceptanceCriteria: "Migration passes",
      stage: "plan",
      revision: 1,
      deviceWorktreePath: null,
      baseCommit: "abcdef123456",
      targetCommit: "123456abcdef",
      isWorktreeSnapshot: false,
      diffFingerprint: null,
      contextPaths: ["src/orders.ts"],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    };

    const md = buildHandoffMarkdown({
      projectName: "NodalStudio",
      task,
      roleLabel: "Plan",
      nextAction: "Draft schema migration",
      databaseContextMarkdown: compiled.markdown,
    });
    expect(md).toContain("## Database Context");
    expect(md).toContain("public.orders");
  });

  it("builds a zero-API team planning prompt with installed native tools and sanitized DB context", () => {
    const compiled = compileAgentDatabaseContext({
      snapshot: sampleSnapshot,
      semantics: sampleSemantics,
      ontologyDefinitions: sampleOntology,
      selection: {
        selectedViewIds: ["view-checkout"],
        selectedTableIds: [],
        selectedOntologyIds: ["ont-paid-orders"],
        includeVirtualRelationships: true,
      },
    });
    const prompt = buildTeamPlanningPrompt({
      projectName: "NodalStudio",
      repoKey: "repo-1",
      goalText: "Add soft delete to orders without breaking Paid Orders ontology",
      installedTools: [
        { id: "claude_code", displayName: "Claude Code", available: true },
        { id: "antigravity", displayName: "Antigravity", available: true },
        { id: "opencode", displayName: "OpenCode", available: false },
      ],
      changedPaths: ["src/orders.ts"],
      databaseContextMarkdown: compiled.markdown,
    });
    expect(prompt).toContain("Claude Code (`claude_code`)");
    expect(prompt).toContain("Antigravity (`antigravity`)");
    expect(prompt).not.toContain("OpenCode (`opencode`)");
    expect(prompt).toContain("## Database Context");
    expect(prompt).toContain("Paid Orders");
    expect(prompt).not.toContain("SECRET_ORDER_ROW_99999");
  });

  it("attaches auditable Local Working Context when enabled, filters ghost tables, and omits it when disabled", () => {
    const localContext = {
      workingTables: ["public.orders", "public.ghost_table"],
      frequentTables: ["public.payments", "public.orders"],
      frequentJoins: [
        { tableA: "public.orders", tableB: "public.payments", score: 4 },
        { tableA: "public.orders", tableB: "public.ghost_table", score: 9 },
      ],
      savedQueryTables: ["public.payments"],
      hasAny: true,
    };

    const withLocal = compileAgentDatabaseContext({
      snapshot: sampleSnapshot,
      semantics: sampleSemantics,
      ontologyDefinitions: sampleOntology,
      selection: {
        ...EMPTY_DB_CONTEXT_SELECTION,
        selectedTableIds: ["public.orders"],
        includeLocalContext: true,
      },
      localContext,
    });
    expect(withLocal.markdown).toContain("### Local Working Context");
    expect(withLocal.markdown).toContain("`public.orders`");
    expect(withLocal.markdown).toContain("`public.payments`");
    expect(withLocal.markdown).toContain("`public.orders` <-> `public.payments`");
    expect(withLocal.markdown).not.toContain("ghost_table");
    expect(withLocal.summary).toHaveLength(2);
    expect(withLocal.summary[1]?.path).toContain("local working context");

    // Default selection keeps Local Working Context strictly opt-in so DB metadata is never silently attached.
    const defaultOptOut = compileAgentDatabaseContext({
      snapshot: sampleSnapshot,
      semantics: sampleSemantics,
      selection: EMPTY_DB_CONTEXT_SELECTION,
      localContext,
    });
    expect(EMPTY_DB_CONTEXT_SELECTION.includeLocalContext).toBe(false);
    expect(defaultOptOut.markdown).toBe("");
    expect(defaultOptOut.summary).toHaveLength(0);
    expect(defaultOptOut.localTableCount).toBe(0);
    expect(defaultOptOut.localJoinCount).toBe(0);

    // Explicit opt-in works standalone even without table checkboxes and populates explicit table/JOIN counts.
    const localOnly = compileAgentDatabaseContext({
      snapshot: sampleSnapshot,
      semantics: sampleSemantics,
      selection: {
        ...EMPTY_DB_CONTEXT_SELECTION,
        includeLocalContext: true,
      },
      localContext,
    });
    expect(localOnly.markdown).toContain("### Local Working Context");
    expect(localOnly.summary).toHaveLength(1);
    expect(localOnly.summary[0]?.path).toContain("local working context");
    expect(localOnly.localTableCount).toBe(2);
    expect(localOnly.localJoinCount).toBe(1);
    expect(localOnly.attachmentDetail).toContain("2 local table(s)");
    expect(localOnly.attachmentDetail).toContain("1 JOIN(s)");

    // Respects maxChars truncation budget even with Local Working Context.
    const truncated = compileAgentDatabaseContext({
      snapshot: sampleSnapshot,
      semantics: sampleSemantics,
      selection: {
        ...EMPTY_DB_CONTEXT_SELECTION,
        includeLocalContext: true,
      },
      localContext,
      maxChars: 120,
    });
    expect(truncated.truncated).toBe(true);
    expect(truncated.charCount).toBeLessThanOrEqual(120);
  });
});
