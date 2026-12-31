import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodalStudioPlatform, SchemaChangeSet } from "../../../platform";
import type { ChangeReviewWorkspace as ChangeReviewData } from "../../../platform/change-review-types";
import { reportSnapshot } from "../../../test/schema-report-fixture";
import { ChangeReviewWorkspace } from "../../change-review/ChangeReviewWorkspace";
import { ReviewMigrationEvidence } from "../../change-review/ReviewMigrationEvidence";
import * as agentStorage from "../../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../../code-view/agents/agent-types";
import { SchemaChangesPanel } from "../../SchemaChangesPanel";
import { SchemaPreflightPanel } from "../../SchemaPreflightPanel";
import { ActiveTaskProvider } from "../ActiveTaskContext";

const sampleChangeSet: SchemaChangeSet = {
  id: "cs-1",
  beforeSnapshotId: "snap-base",
  afterSnapshotId: reportSnapshot.id,
  createdAt: "2026-12-06T00:00:00Z",
  operations: [
    {
      operationType: "dropColumn",
      object: { kind: "column", schema: "public", name: "orders.legacy_code" },
      risk: "high",
      before: "text",
      after: null,
    },
  ],
  riskSummary: { high: 1, medium: 0, low: 0, informational: 0 },
};

const linkedTask: AgentTaskRecord = {
  id: "task-ev-1",
  repoKey: "repo-ev",
  title: "Migrate orders table",
  goal: "Drop legacy column safely",
  acceptanceCriteria: "Migration verified",
  stage: "develop",
  revision: 1,
  deviceWorktreePath: "/tmp/wt-ev",
  baseCommit: "abc",
  targetCommit: "def",
  isWorktreeSnapshot: false,
  diffFingerprint: null,
  contextPaths: [],
  externalRef: {
    provider: "github",
    host: "github.com",
    repoId: "acme/nodal",
    owner: "acme",
    repo: "nodal",
    kind: "issue",
    number: 55,
    url: "https://github.com/acme/nodal/issues/55",
  },
  interactionMode: "develop",
  attachedEvidence: null,
  createdAt: "2026-12-06T00:00:00Z",
  updatedAt: "2026-12-06T00:00:00Z",
};

const sampleReviewData: ChangeReviewData = {
  sourceId: reportSnapshot.sourceId,
  roundId: "round-1",
  baseline: "snap-base",
  target: reportSnapshot.id,
  baselineAt: "2026-10-12T08:00:00Z",
  targetAt: reportSnapshot.capturedAt,
  revision: "rev-1",
  initialized: true,
  pendingCount: 0,
  impactCount: 0,
  structureCount: 1,
  total: 1,
  nextCursor: null,
  completed: false,
  identityChanged: false,
  items: [],
  events: [],
  coverage: "observedMetadataOnly",
  blockedCoverage: false,
  structureRiskSummary: sampleChangeSet.riskSummary,
};

describe("Model migration evidence completeness and error handling", () => {
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    agentStorage.resetInMemoryAgentStoreForTests();
    localStorage.clear();
    await agentStorage.saveAgentTask(linkedTask);
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function source() {
    return {
      getChangeReview: vi.fn().mockResolvedValue(sampleReviewData),
      compareSnapshots: vi.fn().mockResolvedValue(sampleChangeSet),
      getSnapshot: vi.fn().mockImplementation((id: string) => Promise.resolve(id === reportSnapshot.id ? reportSnapshot
        : { ...reportSnapshot, id, capturedAt: sampleReviewData.baselineAt!, fingerprint: "before-fingerprint" })),
    };
  }
  function review(platform = source(), data = sampleReviewData) {
    return <ReviewMigrationEvidence platform={platform as unknown as NodalStudioPlatform}
      data={data} sourceId={data.sourceId} snapshot={reportSnapshot} disabled={false} />;
  }
  async function preview() {
    await act(() => Promise.resolve());
    const button = () => screen.getByRole("button", { name: "Preview PR evidence" });
    await waitFor(() => expect(button()).toBeEnabled());
    fireEvent.click(button());
    return screen.findByRole("dialog", { name: "Preview PR evidence" });
  }
  const attach = () => screen.findByRole("button", { name: "Attach Migration Evidence to #55" });
  const copy = () => screen.findByRole("button", { name: "Copy PR Migration Evidence" });

  it("previews a draft, then independently copies and attaches a verifiable comparison", async () => {
    const platform = source();
    render(<ActiveTaskProvider repoKey="repo-ev">
      <ChangeReviewWorkspace platform={platform as unknown as NodalStudioPlatform} sourceId={reportSnapshot.sourceId}
        snapshot={reportSnapshot} revision={sampleReviewData.revision} onChanged={vi.fn()} onRefresh={vi.fn()} onLocate={vi.fn()} />
    </ActiveTaskProvider>);
    await preview();
    const attachBtn = await attach();
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.click(await copy());
    expect(await screen.findByText("PR migration evidence copied to clipboard.")).toBeVisible();
    expect(platform.compareSnapshots).toHaveBeenCalledWith("snap-base", reportSnapshot.id);
    const copied = String(writeText.mock.calls[0][0]);
    expect(copied).toContain("1 schema change(s), 1 high-risk");
    expect(copied).toContain("Preflight Review");
    expect(copied).toContain("dropColumn");
    expect(copied).toContain("Draft");
    expect(copied).toContain("before-fingerprint");
    expect(copied).toContain(reportSnapshot.fingerprint);
    fireEvent.click(attachBtn);
    expect(await screen.findByText("Database migration evidence attached to task #55.")).toBeVisible();
    const [task] = await agentStorage.listAgentTasks(linkedTask.repoKey);
    expect(task.attachedEvidence?.schemaComparison).toMatchObject({ beforeId: "snap-base", afterId: reportSnapshot.id });
    expect(task.attachedEvidence?.modelMigrationMarkdown).toBe(copied);
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it.each([
    { initialized: false }, { identityChanged: true }, { coverage: "legacyCoverageUnknown" },
    { blockedCoverage: true }, { blockedCoverage: undefined }, { baseline: null },
    { baseline: reportSnapshot.id }, { completed: true, completedComparison: null },
    { target: "another" },
  ])("blocks exports when evidence is incomplete: %o", patch => {
    const platform = source();
    render(review(platform, { ...sampleReviewData, ...patch }));
    expect(screen.getByRole("button", { name: "Preview PR evidence" })).toBeDisabled();
    expect(platform.compareSnapshots).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("only reports zero with a valid empty comparison and explicit coverage", async () => {
    const platform = source();
    const summary = { high: 0, medium: 0, low: 0, informational: 0 };
    const data = { ...sampleReviewData, structureCount: 0, structureRiskSummary: summary, total: 0 };
    platform.compareSnapshots.mockResolvedValue({ ...sampleChangeSet, operations: [], riskSummary: summary });
    platform.getChangeReview.mockResolvedValue(data);
    render(review(platform, data));
    const modal = await preview();
    await copy();
    expect(modal).toHaveTextContent("0 schema change(s)");
    expect(modal).toHaveTextContent("captured metadata only");
  });

  it("rejects a stale cached comparison if a fresh diff yields additional operations", async () => {
    const platform = source();
    const stored = { ...sampleChangeSet, operations: [], riskSummary: { high: 0, medium: 0, low: 0, informational: 0 } };
    render(<QueryClientProvider client={new QueryClient()}>
      <SchemaChangesPanel changeSet={stored} currentSnapshot={reportSnapshot}
        platform={platform as unknown as NodalStudioPlatform} runtimeKind="desktop" />
    </QueryClientProvider>);
    const modal = await preview();
    expect(await screen.findByRole("alert")).toHaveTextContent("changed");
    expect(modal).not.toHaveTextContent("0 schema change(s)");
    expect(writeText).not.toHaveBeenCalled();
  });

  it("uses the original completed pair after the baseline advances", async () => {
    const data = { ...sampleReviewData, baseline: reportSnapshot.id, baselineAt: reportSnapshot.capturedAt, completed: true, completedComparison: {
      beforeSnapshotId: sampleChangeSet.beforeSnapshotId, afterSnapshotId: sampleChangeSet.afterSnapshotId,
      beforeAt: sampleReviewData.baselineAt!, afterAt: sampleReviewData.targetAt, structureRiskSummary: sampleChangeSet.riskSummary,
    } };
    const platform = source();
    platform.getChangeReview.mockResolvedValue(data);
    render(review(platform, data));
    const modal = await preview();
    await copy();
    expect(platform.compareSnapshots).toHaveBeenCalledWith("snap-base", reportSnapshot.id);
    expect(modal).toHaveTextContent("Completed");
    expect(modal).toHaveTextContent("1 schema change(s), 1 high-risk");
  });

  it.each(["failed", "changed", "other-pair", "wrong-source", "inconsistent-summary"])("refuses %s comparison", async reason => {
    const platform = source();
    if (reason === "failed") platform.compareSnapshots.mockRejectedValue(new Error("offline"));
    if (reason === "changed") platform.getChangeReview.mockResolvedValueOnce(sampleReviewData)
      .mockResolvedValue({ ...sampleReviewData, revision: "changed" });
    if (reason === "other-pair") platform.compareSnapshots.mockResolvedValue({ ...sampleChangeSet, beforeSnapshotId: "other" });
    if (reason === "wrong-source") platform.getSnapshot.mockResolvedValue({ ...reportSnapshot, sourceId: "other" });
    if (reason === "inconsistent-summary") platform.compareSnapshots.mockResolvedValue({ ...sampleChangeSet, operations: [],
      riskSummary: { high: 0, medium: 0, low: 0, informational: 0 } });
    render(review(platform));
    const modal = await preview();
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(modal).not.toHaveTextContent("0 schema change(s)");
    expect(screen.queryByRole("button", { name: "Copy PR Migration Evidence" })).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("discards late comparisons and never attaches a stale preview", async () => {
    const platform = source();
    let resolve!: (result: SchemaChangeSet) => void;
    platform.compareSnapshots.mockReturnValue(new Promise<SchemaChangeSet>(done => { resolve = done; }));
    const { rerender } = render(review(platform));
    await preview();
    await waitFor(() => expect(platform.compareSnapshots).toHaveBeenCalled());
    rerender(review(platform, { ...sampleReviewData, revision: "later" }));
    await act(() => { resolve(sampleChangeSet); return Promise.resolve(); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("revalidates before writing and supports retrying rejected clipboard writes", async () => {
    const platform = source();
    render(review(platform));
    await preview();
    writeText.mockRejectedValueOnce(new Error("unavailable"));
    fireEvent.click(await copy());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not copy");
    fireEvent.click(await copy());
    expect(await screen.findByText("PR migration evidence copied to clipboard.")).toBeVisible();
    platform.getChangeReview.mockResolvedValue({ ...sampleReviewData, revision: "stale" });
    fireEvent.click(await copy());
    expect(await screen.findByRole("alert")).toHaveTextContent("changed");
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it("reloads the review after a stale preview without copying or silently changing the preview", async () => {
    const platform = source();
    render(<ChangeReviewWorkspace platform={platform as unknown as NodalStudioPlatform}
      sourceId={reportSnapshot.sourceId} snapshot={reportSnapshot}
      revision={sampleReviewData.revision} onChanged={vi.fn()} onLocate={vi.fn()} />);
    const modal = await preview();
    const copyButton = await copy();
    platform.getChangeReview.mockResolvedValue({ ...sampleReviewData, revision: "updated", pendingCount: 1 });
    fireEvent.click(copyButton);
    expect(await within(modal).findByRole("alert")).toHaveTextContent("changed");
    expect(within(modal).queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.click(within(modal).getByRole("button", { name: "Reload review" }));
    expect(await screen.findByText("1 remaining")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
    const fresh = await preview();
    await copy();
    expect(fresh).toHaveTextContent("Draft (1 pending)");
  });

  it("keeps the comparison, its checkout and text after appending single-snapshot preflight", async () => {
    const platform = source();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={queryClient}><ActiveTaskProvider repoKey="repo-ev">
        <SchemaChangesPanel changeSet={sampleChangeSet} currentSnapshot={reportSnapshot}
          platform={platform as unknown as NodalStudioPlatform} runtimeKind="desktop" />
      </ActiveTaskProvider></QueryClientProvider>,
    );
    await preview();
    fireEvent.click(await attach());
    expect(await screen.findByText("Database migration evidence attached to task #55.")).toBeVisible();
    const [task] = await agentStorage.listAgentTasks(linkedTask.repoKey);
    expect(task.attachedEvidence?.schemaComparison).toMatchObject({ beforeId: "snap-base", afterId: reportSnapshot.id });
    expect(task.attachedEvidence?.modelMigrationMarkdown).toContain("dropColumn");
    unmount();
    render(<ActiveTaskProvider repoKey="repo-ev">
      <SchemaPreflightPanel snapshot={reportSnapshot} onClose={vi.fn()} onLocate={vi.fn()} />
    </ActiveTaskProvider>);
    const modal = await preview();
    const button = await screen.findByRole("button", { name: "Attach preflight to #55" });
    expect(modal).toHaveTextContent("No schema comparison performed");
    expect(modal).not.toHaveTextContent("0 high-risk");
    vi.spyOn(agentStorage, "saveAgentTask").mockRejectedValueOnce(new Error("sqlite busy"));
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not attach");
    fireEvent.click(button);
    expect(await screen.findByText("Preflight attached.")).toBeVisible();
    const [updated] = await agentStorage.listAgentTasks(linkedTask.repoKey);
    expect(updated.attachedEvidence?.schemaComparison).toEqual(task.attachedEvidence?.schemaComparison);
    expect(updated.attachedEvidence?.modelMigrationMarkdown).toBe(task.attachedEvidence?.modelMigrationMarkdown);
    expect(updated.attachedEvidence?.modelPreflightMarkdown).toContain("No schema comparison performed");
    expect(writeText).not.toHaveBeenCalled();
  });
});
