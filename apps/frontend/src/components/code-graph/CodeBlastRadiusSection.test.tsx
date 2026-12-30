import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import type { DatabaseSnapshot } from "../../platform";
import type {
  CodeGraphPlatform,
  ContextCensusResult,
  CrossLayerBlastRadiusResult,
  ScipImportReceipt,
} from "../../platform/code-graph";
import { resolveReviewBlastTarget } from "../change-review/ChangeReviewWorkspace";
import { CodeBlastRadiusSection } from "./CodeBlastRadiusSection";
import { CodeReviewCrossLayerImpact } from "./CodeReviewCrossLayerImpact";

function Wrapper({ children }: { children: React.ReactNode }) {
  const i18n = useI18n("en");
  return <I18nProvider value={i18n}>{children}</I18nProvider>;
}

function makeBlastResult(
  overrides: Partial<CrossLayerBlastRadiusResult> = {},
): CrossLayerBlastRadiusResult {
  return {
    tier: "tier1_scip",
    freshness: {
      tier: "tier1_scip",
      baseCommitSha: "abc123",
      headCommitSha: "abc123",
      commitsBehind: 0,
      isStale: false,
      dirtyFileCount: 2,
      overlayApplied: true,
      overlayTruncated: false,
      indexedAtMs: 1_700_000_000_000,
    },
    targetSummary: "public.orders",
    nodes: [
      {
        id: "table:public.orders",
        kind: "table",
        label: "public.orders",
        tableKey: "public.orders",
        depth: 0,
      },
      {
        id: "sym:orderRepo.createOrder",
        kind: "symbol",
        label: "OrderRepo.createOrder",
        relPath: "src/orders/repo.ts",
        line: 42,
        language: "typescript",
        depth: 1,
      },
      {
        id: "sym:checkoutHandler",
        kind: "symbol",
        label: "checkoutHandler",
        relPath: "src/api/checkout.ts",
        line: 18,
        language: "typescript",
        depth: 2,
      },
    ],
    edges: [
      {
        from: "sym:orderRepo.createOrder",
        to: "table:public.orders",
        edgeKind: "touches_table",
        confidence: "declared",
      },
      {
        from: "sym:checkoutHandler",
        to: "sym:orderRepo.createOrder",
        edgeKind: "calls",
        confidence: "convention",
      },
    ],
    impactedTables: ["public.orders"],
    truncated: false,
    ...overrides,
  };
}

function makeCensusResult(
  overrides: Partial<ContextCensusResult> = {},
): ContextCensusResult {
  return {
    tier: "tier1_scip",
    freshness: {
      tier: "tier1_scip",
      baseCommitSha: "abc123",
      headCommitSha: "abc123",
      commitsBehind: 0,
      isStale: false,
      dirtyFileCount: 2,
      overlayApplied: true,
      overlayTruncated: false,
      indexedAtMs: 1_700_000_000_000,
    },
    languages: [{ language: "typescript", files: 24 }],
    scannableFiles: 32,
    skippedFiles: 3,
    scipIndexedFiles: 28,
    scipCoveragePercent: 87.5,
    symbolCount: 410,
    edgeCount: 920,
    linkedTableCount: 6,
    tier0LinkedTableCount: 4,
    scipLinkedTableCount: 6,
    dirtyFileCount: 2,
    ...overrides,
  };
}

function makeCodeGraphMock(options?: {
  blastResult?: CrossLayerBlastRadiusResult;
  censusResult?: ContextCensusResult;
  pickedPath?: string | null;
}) {
  const blastRadius = vi.fn<CodeGraphPlatform["blastRadius"]>().mockResolvedValue(
    options?.blastResult ?? makeBlastResult(),
  );
  const callers = vi.fn<CodeGraphPlatform["callers"]>();
  const census = vi.fn<CodeGraphPlatform["census"]>().mockResolvedValue(
    options?.censusResult ?? makeCensusResult(),
  );
  const importScip = vi.fn<CodeGraphPlatform["importScip"]>().mockResolvedValue({
    snapshotId: "snap-scip-1",
    repoKey: "repo-1",
    commitSha: "def456",
    scipSha256: "sha256-test",
    documentsIndexed: 28,
    documentsDropped: 0,
    symbolsIndexed: 410,
    symbolsDropped: 0,
    edgesIndexed: 920,
    tableLineageIndexed: 6,
    indexedAtMs: 1_700_000_005_000,
  } satisfies ScipImportReceipt);
  const pickScipFile = vi.fn<CodeGraphPlatform["pickScipFile"]>().mockResolvedValue(
    options?.pickedPath !== undefined ? options.pickedPath : "/repo/index.scip",
  );
  const codeGraph: CodeGraphPlatform = {
    blastRadius,
    callers,
    census,
    importScip,
    pickScipFile,
  };
  return { codeGraph, blastRadius, callers, census, importScip, pickScipFile };
}

describe("CodeBlastRadiusSection", () => {
  it("renders nothing when codeGraph is absent (Web mode)", () => {
    const { container } = render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={undefined}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.orders"
        />
      </Wrapper>,
    );
    expect(container.firstChild).toBeNull();
  });

  it("stays collapsed by default with zero eager RPCs, then loads blast radius and census on expand", async () => {
    const { codeGraph, blastRadius, census } = makeCodeGraphMock();
    const onOpenCodeLocation = vi.fn();

    render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          snapshotId="snap-1"
          targetKind="table"
          tableKey="public.orders"
          onOpenCodeLocation={onOpenCodeLocation}
        />
      </Wrapper>,
    );

    const toggle = screen.getByRole("button", { name: /Code impact/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(blastRadius).not.toHaveBeenCalled();
    expect(census).not.toHaveBeenCalled();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(blastRadius).toHaveBeenCalledWith({
        projectId: "proj-1",
        sourceId: "src-1",
        snapshotId: "snap-1",
        targetKind: "table",
        tableKey: "public.orders",
        column: null,
        symbol: null,
        relPath: null,
        maxDepth: 2,
      });
    });
    expect(census).toHaveBeenCalledWith({
      projectId: "proj-1",
      sourceId: "src-1",
      snapshotId: "snap-1",
    });

    // Tier, dirty overlay, confidence badges, entrypoints, callers, and census footer
    expect(await screen.findByText("SCIP")).toBeInTheDocument();
    expect(screen.getByText("+2 uncommitted")).toBeInTheDocument();
    expect(screen.getByText("Declared")).toBeInTheDocument();
    expect(screen.getByText("Convention")).toBeInTheDocument();
    expect(screen.getByText("src/orders/repo.ts:42")).toBeInTheDocument();
    expect(screen.getByText("src/api/checkout.ts:18")).toBeInTheDocument();
    expect(screen.getByText("32 files · 88% SCIP · 6 linked tables")).toBeInTheDocument();

    // Clicking entrypoint and upstream caller triggers exact jump-to-code payload
    fireEvent.click(screen.getByRole("button", { name: "Open src/orders/repo.ts at line 42" }));
    expect(onOpenCodeLocation).toHaveBeenCalledWith({
      projectId: "proj-1",
      path: "src/orders/repo.ts",
      line: 42,
    });

    fireEvent.click(screen.getByRole("button", { name: "Open src/api/checkout.ts at line 18" }));
    expect(onOpenCodeLocation).toHaveBeenCalledWith({
      projectId: "proj-1",
      path: "src/api/checkout.ts",
      line: 18,
    });
  });

  it("displays Stale SCIP and commits behind badges when SCIP snapshot is stale", async () => {
    const { codeGraph } = makeCodeGraphMock({
      blastResult: makeBlastResult({
        freshness: {
          tier: "tier1_scip",
          isStale: true,
          commitsBehind: 4,
          dirtyFileCount: 0,
          overlayApplied: false,
          overlayTruncated: false,
        },
      }),
    });

    render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.orders"
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Code impact/i }));
    expect(await screen.findByText("Stale SCIP")).toBeInTheDocument();
    expect(screen.getByText("4 commits behind")).toBeInTheDocument();
  });

  it("triggers pickScipFile -> importScip -> refresh when clicking Import .scip", async () => {
    const { codeGraph, blastRadius, census, pickScipFile, importScip } = makeCodeGraphMock();

    render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          snapshotId="snap-1"
          targetKind="table"
          tableKey="public.orders"
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Code impact/i }));
    await screen.findByText("src/orders/repo.ts:42");
    expect(blastRadius).toHaveBeenCalledTimes(1);
    expect(census).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Import .scip" }));

    await waitFor(() => {
      expect(pickScipFile).toHaveBeenCalledTimes(1);
      expect(importScip).toHaveBeenCalledWith({
        projectId: "proj-1",
        scipPath: "/repo/index.scip",
        sourceId: "src-1",
        snapshotId: "snap-1",
      });
    });

    expect(
      await screen.findByText("Imported SCIP index (410 symbols, 920 edges)."),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(blastRadius).toHaveBeenCalledTimes(2);
      expect(census).toHaveBeenCalledTimes(2);
    });
  });

  it("refreshes blast radius when tableKey changes while expanded", async () => {
    const { codeGraph, blastRadius } = makeCodeGraphMock();
    const { rerender } = render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.orders"
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Code impact/i }));
    await screen.findByText("src/orders/repo.ts:42");
    expect(blastRadius).toHaveBeenCalledTimes(1);

    rerender(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.invoices"
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(blastRadius).toHaveBeenLastCalledWith(
        expect.objectContaining({ tableKey: "public.invoices" }),
      );
    });
  });

  it("renders nothing and does not fire RPC when targetKind is column with empty column", () => {
    const { codeGraph, blastRadius, census } = makeCodeGraphMock();
    const first = render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="column"
          tableKey="public.orders"
          column=""
        />
      </Wrapper>,
    );
    expect(first.container.firstChild).toBeNull();
    expect(blastRadius).not.toHaveBeenCalled();
    expect(census).not.toHaveBeenCalled();

    const second = render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="column"
          tableKey="public.orders"
          column={null}
        />
      </Wrapper>,
    );
    expect(second.container.firstChild).toBeNull();
    expect(blastRadius).not.toHaveBeenCalled();
  });

  it("clears stale collapsed header badges and importNotice when switching tableKey or projectId", async () => {
    const { codeGraph } = makeCodeGraphMock();
    const { rerender } = render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.orders"
        />
      </Wrapper>,
    );

    const toggle = screen.getByRole("button", { name: /Code impact/i });
    fireEvent.click(toggle);
    expect(await screen.findByText("SCIP")).toBeInTheDocument();
    expect(screen.getByText("+2 uncommitted")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Import .scip" }));
    expect(
      await screen.findByText("Imported SCIP index (410 symbols, 920 edges)."),
    ).toBeInTheDocument();

    // Collapse, then switch tableKey -> collapsed header must not display Table A badges
    fireEvent.click(toggle);
    expect(screen.getByText("SCIP")).toBeInTheDocument();

    rerender(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.invoices"
        />
      </Wrapper>,
    );
    expect(screen.queryByText("SCIP")).not.toBeInTheDocument();
    expect(screen.queryByText("+2 uncommitted")).not.toBeInTheDocument();

    // Expand on proj-1, confirm notice still belongs to proj-1, then switch projectId -> notice clears
    fireEvent.click(screen.getByRole("button", { name: /Code impact/i }));
    expect(
      await screen.findByText("Imported SCIP index (410 symbols, 920 edges)."),
    ).toBeInTheDocument();

    rerender(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-2"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.invoices"
        />
      </Wrapper>,
    );
    expect(
      screen.queryByText("Imported SCIP index (410 symbols, 920 edges)."),
    ).not.toBeInTheDocument();
  });

  it("ignores stale pickScipFile/importScip completion after switching projectId", async () => {
    let resolvePick!: (value: string | null) => void;
    const pickPromise = new Promise<string | null>((resolve) => {
      resolvePick = resolve;
    });
    const { codeGraph, importScip } = makeCodeGraphMock();
    codeGraph.pickScipFile = vi.fn().mockReturnValue(pickPromise);

    const { rerender } = render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.orders"
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Code impact/i }));
    await screen.findByText("src/orders/repo.ts:42");

    fireEvent.click(screen.getByRole("button", { name: "Import .scip" }));

    // Switch project while picker is open
    rerender(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-2"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.orders"
        />
      </Wrapper>,
    );

    resolvePick("/repo/index.scip");
    await Promise.resolve();
    await Promise.resolve();

    expect(importScip).not.toHaveBeenCalled();
    expect(
      screen.queryByText("Imported SCIP index (410 symbols, 920 edges)."),
    ).not.toBeInTheDocument();
  });

  it("classifies FK-adjacent touches_table symbol at depth 2 under Direct references rather than Upstream callers", async () => {
    const { codeGraph } = makeCodeGraphMock({
      blastResult: makeBlastResult({
        nodes: [
          {
            id: "table:public.orders",
            kind: "table",
            label: "public.orders",
            tableKey: "public.orders",
            depth: 0,
          },
          {
            id: "table:public.line_items",
            kind: "table",
            label: "public.line_items",
            tableKey: "public.line_items",
            depth: 1,
          },
          {
            id: "sym:orderRepo.createOrder",
            kind: "symbol",
            label: "OrderRepo.createOrder",
            relPath: "src/orders/repo.ts",
            line: 42,
            language: "typescript",
            depth: 1,
          },
          {
            id: "sym:lineItemRepo.insertItem",
            kind: "symbol",
            label: "LineItemRepo.insertItem",
            relPath: "src/orders/line_items.ts",
            line: 19,
            language: "typescript",
            depth: 2,
          },
          {
            id: "sym:checkoutHandler",
            kind: "symbol",
            label: "checkoutHandler",
            relPath: "src/api/checkout.ts",
            line: 18,
            language: "typescript",
            depth: 2,
          },
        ],
        edges: [
          {
            from: "sym:orderRepo.createOrder",
            to: "table:public.orders",
            edgeKind: "touches_table",
            confidence: "declared",
          },
          {
            from: "sym:lineItemRepo.insertItem",
            to: "table:public.line_items",
            edgeKind: "touches_table",
            confidence: "declared",
          },
          {
            from: "sym:checkoutHandler",
            to: "sym:orderRepo.createOrder",
            edgeKind: "calls",
            confidence: "convention",
          },
        ],
        impactedTables: ["public.orders", "public.line_items"],
      }),
    });

    render(
      <Wrapper>
        <CodeBlastRadiusSection
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          targetKind="table"
          tableKey="public.orders"
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Code impact/i }));

    const directHeading = await screen.findByRole("heading", { name: "Direct references (2)" });
    const directGroup = directHeading.closest(".code-blast-group") as HTMLElement;
    expect(within(directGroup).getByText("OrderRepo.createOrder")).toBeInTheDocument();
    expect(within(directGroup).getByText("LineItemRepo.insertItem")).toBeInTheDocument();

    const callersHeading = screen.getByRole("heading", { name: "Upstream callers (1)" });
    const callersGroup = callersHeading.closest(".code-blast-group") as HTMLElement;
    expect(within(callersGroup).getByText("checkoutHandler")).toBeInTheDocument();
    expect(within(callersGroup).queryByText("LineItemRepo.insertItem")).not.toBeInTheDocument();
  });
});

describe("resolveReviewBlastTarget", () => {
  const snapshot = {
    id: "snap-1",
    sourceId: "src-1",
    capturedAt: "2026-12-01T00:00:00Z",
    fingerprint: "fp-1",
    database: { name: "app", databaseType: "postgres" },
    schemas: [
      {
        name: "public",
        tables: [
          {
            key: { kind: "table", schema: "public", name: "orders" },
            columns: [{ name: "id" }, { name: "status" }],
          },
          {
            key: { kind: "table", schema: "public", name: "orders.v2" },
            columns: [{ name: "status" }],
          },
        ],
        views: [],
        enums: [],
      },
    ],
  } as unknown as DatabaseSnapshot;

  it("resolves column ObjectKey with schema='<schema>.<table>' and existing column (addColumn/alterColumn)", () => {
    expect(
      resolveReviewBlastTarget(
        { kind: "column", schema: "public.orders", name: "status" },
        snapshot,
      ),
    ).toEqual({
      targetKind: "column",
      tableKey: "public.orders",
      column: "status",
    });
  });

  it("falls back to table-level blast radius when column is absent from current snapshot (dropColumn)", () => {
    expect(
      resolveReviewBlastTarget(
        { kind: "column", schema: "public.orders", name: "dropped_col" },
        snapshot,
      ),
    ).toEqual({
      targetKind: "table",
      tableKey: "public.orders",
      column: null,
    });
  });

  it("handles dotted table names in snapshot and falls back to dotted schema.table splitting without snapshot match", () => {
    expect(
      resolveReviewBlastTarget(
        { kind: "column", schema: "public.orders.v2", name: "status" },
        snapshot,
      ),
    ).toEqual({
      targetKind: "column",
      tableKey: 'public."orders.v2"',
      column: "status",
    });

    expect(
      resolveReviewBlastTarget(
        { kind: "column", schema: "billing.invoices", name: "total_cents" },
        undefined,
      ),
    ).toEqual({
      targetKind: "column",
      tableKey: "billing.invoices",
      column: "total_cents",
    });
  });
});

describe("CodeReviewCrossLayerImpact", () => {
  function makeDiffResult(overrides: Partial<CrossLayerBlastRadiusResult> = {}) {
    const blast = makeBlastResult();
    const changed = "sym:saveOrder";
    return makeBlastResult({
      targetSummary: "git_diff",
      nodes: [
        { id: changed, kind: "symbol", label: "saveOrder", relPath: "src/save.ts", depth: 0 },
        ...blast.nodes.map((node) => node.kind === "table" ? { ...node, depth: 1 } : node),
      ],
      edges: [
        { from: "sym:orderRepo.createOrder", to: changed, edgeKind: "calls", confidence: "inferred" },
        { from: changed, to: "table:public.orders", edgeKind: "touches_table", confidence: "inferred" },
        ...blast.edges.filter((edge) => edge.edgeKind === "calls"),
      ],
      ...overrides,
    });
  }

  it("refreshes an expanded local diff on new worktree evidence and warns instead of giving a false all-clear", async () => {
    const { codeGraph, blastRadius } = makeCodeGraphMock({
      blastResult: makeDiffResult({ nodes: [], edges: [], impactedTables: [], truncated: true }),
    });
    const impact = (revision: string) => (
      <Wrapper>
        <CodeReviewCrossLayerImpact codeGraph={codeGraph} projectId="p" sourceId="s" worktreeRevision={revision} />
      </Wrapper>
    );
    const { rerender } = render(impact("first"));
    fireEvent.click(screen.getByRole("button", { name: /Cross-layer impact/i }));
    expect(await screen.findByText(/Coverage is incomplete/)).toBeVisible();
    expect(screen.queryByText(/No database tables or upstream callers/)).toBeNull();
    rerender(impact("first"));
    expect(blastRadius).toHaveBeenCalledTimes(1);
    rerender(impact("second"));
    await waitFor(() => expect(blastRadius).toHaveBeenCalledTimes(2));
  });

  it("hides when sourceId or codeGraph is absent", () => {
    const { codeGraph } = makeCodeGraphMock();
    const first = render(
      <Wrapper>
        <CodeReviewCrossLayerImpact
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId={null}
        />
      </Wrapper>,
    );
    expect(first.container.firstChild).toBeNull();

    const second = render(
      <Wrapper>
        <CodeReviewCrossLayerImpact
          codeGraph={undefined}
          projectId="proj-1"
          sourceId="src-1"
        />
      </Wrapper>,
    );
    expect(second.container.firstChild).toBeNull();
  });

  it("renders compact git_diff summary, impacted tables, and clickable callers on expand", async () => {
    const { codeGraph, blastRadius } = makeCodeGraphMock({
      blastResult: makeDiffResult({
        tier: "tier0_heuristic",
        freshness: {
          tier: "tier0_heuristic",
          isStale: false,
          dirtyFileCount: 0,
          overlayApplied: false,
          overlayTruncated: false,
        },
        impactedTables: ["public.orders", "public.line_items"],
      }),
      censusResult: makeCensusResult({
        tier: "tier0_heuristic",
        freshness: {
          tier: "tier0_heuristic",
          isStale: false,
          dirtyFileCount: 0,
          overlayApplied: false,
          overlayTruncated: false,
        },
        scipCoveragePercent: 0,
      }),
    });
    const onOpenLocation = vi.fn();

    render(
      <Wrapper>
        <CodeReviewCrossLayerImpact
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          snapshotId="snap-9"
          onOpenLocation={onOpenLocation}
        />
      </Wrapper>,
    );

    const toggle = screen.getByRole("button", { name: /Cross-layer impact/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(blastRadius).not.toHaveBeenCalled();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(blastRadius).toHaveBeenCalledWith({
        projectId: "proj-1",
        sourceId: "src-1",
        snapshotId: "snap-9",
        targetKind: "git_diff",
        maxDepth: 2,
      });
    });

    expect(await screen.findByText("2 tables · 2 callers")).toBeInTheDocument();
    expect(screen.getByText("Tier 0")).toBeInTheDocument();
    expect(screen.getByText("public.orders")).toBeInTheDocument();
    expect(screen.getByText("public.line_items")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open src/api/checkout.ts at line 18" }));
    expect(onOpenLocation).toHaveBeenCalledWith("src/api/checkout.ts", 18);
  });

  it("follows calls back from changed symbols and keeps downstream tables without listing callees", async () => {
    const { codeGraph } = makeCodeGraphMock({
      blastResult: makeBlastResult({
        targetSummary: "git_diff",
        nodes: [
          {
            id: "file:src/orders/repo.ts",
            kind: "file",
            label: "src/orders/repo.ts",
            relPath: "src/orders/repo.ts",
            depth: 0,
          },
          {
            id: "sym:orderRepo.createOrder",
            kind: "symbol",
            label: "OrderRepo.createOrder",
            relPath: "src/orders/repo.ts",
            line: 42,
            language: "typescript",
            depth: 0,
          },
          {
            id: "table:public.orders",
            kind: "table",
            label: "public.orders",
            tableKey: "public.orders",
            depth: 1,
          },
          {
            id: "sym:checkoutHandler",
            kind: "symbol",
            label: "checkoutHandler",
            relPath: "src/api/checkout.ts",
            line: 18,
            language: "typescript",
            depth: 1,
          },
          { id: "sym:writeOrder", kind: "symbol", label: "writeOrder", relPath: "src/write.ts", depth: 1 },
          { id: "sym:consumer", kind: "symbol", label: "consumer", relPath: "src/use.ts", depth: 1 },
        ],
        edges: [
          { from: "sym:checkoutHandler", to: "sym:orderRepo.createOrder", edgeKind: "calls", confidence: "declared" },
          { from: "sym:orderRepo.createOrder", to: "sym:writeOrder", edgeKind: "calls", confidence: "declared" },
          { from: "sym:writeOrder", to: "table:public.orders", edgeKind: "touches_table", confidence: "declared" },
          { from: "sym:consumer", to: "sym:orderRepo.createOrder", edgeKind: "imports", confidence: "declared" },
        ],
        impactedTables: ["public.orders"],
      }),
    });

    render(
      <Wrapper>
        <CodeReviewCrossLayerImpact
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          snapshotId="snap-9"
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Cross-layer impact/i }));

    expect(await screen.findByText("1 tables · 1 callers")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Upstream callers (1)" })).toBeInTheDocument();
    expect(screen.getByText("checkoutHandler")).toBeInTheDocument();
    expect(screen.getByText("public.orders")).toBeInTheDocument();
    expect(screen.queryByText("writeOrder")).not.toBeInTheDocument();
    expect(screen.queryByText("consumer")).not.toBeInTheDocument();
    expect(screen.queryByText("OrderRepo.createOrder")).not.toBeInTheDocument();
    expect(screen.queryByText("src/orders/repo.ts")).not.toBeInTheDocument();
  });

  it("counts each transitive caller once when calls cycle back through the changed symbol", async () => {
    const blastResult = makeDiffResult();
    blastResult.edges.push(
      { from: "sym:saveOrder", to: "sym:orderRepo.createOrder", edgeKind: "calls", confidence: "declared" },
      { from: "sym:orderRepo.createOrder", to: "sym:checkoutHandler", edgeKind: "calls", confidence: "declared" },
    );
    const { codeGraph } = makeCodeGraphMock({ blastResult });
    render(
      <Wrapper>
        <CodeReviewCrossLayerImpact codeGraph={codeGraph} projectId="proj-1" sourceId="src-1" />
      </Wrapper>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Cross-layer impact/i }));
    expect(await screen.findByRole("heading", { name: "Upstream callers (2)" })).toBeInTheDocument();
    expect(screen.getByText("checkoutHandler")).toBeInTheDocument();
    expect(screen.getByText("OrderRepo.createOrder")).toBeInTheDocument();
    expect(screen.queryByText("saveOrder")).not.toBeInTheDocument();
  });

  it("clears stale collapsed header badges when switching projectId or sourceId", async () => {
    const { codeGraph } = makeCodeGraphMock({ blastResult: makeDiffResult() });
    const { rerender } = render(
      <Wrapper>
        <CodeReviewCrossLayerImpact
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-1"
          snapshotId="snap-1"
        />
      </Wrapper>,
    );

    const toggle = screen.getByRole("button", { name: /Cross-layer impact/i });
    fireEvent.click(toggle);
    expect(await screen.findByText("1 tables · 2 callers")).toBeInTheDocument();
    expect(screen.getByText("SCIP")).toBeInTheDocument();

    // Collapse and switch sourceId -> header badges from src-1 must clear
    fireEvent.click(toggle);
    expect(screen.getByText("1 tables · 2 callers")).toBeInTheDocument();

    rerender(
      <Wrapper>
        <CodeReviewCrossLayerImpact
          codeGraph={codeGraph}
          projectId="proj-1"
          sourceId="src-2"
          snapshotId="snap-2"
        />
      </Wrapper>,
    );

    expect(screen.queryByText("1 tables · 2 callers")).not.toBeInTheDocument();
    expect(screen.queryByText("SCIP")).not.toBeInTheDocument();
    expect(screen.queryByText("+2 uncommitted")).not.toBeInTheDocument();
  });
});
