import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodalStudioPlatform, SchemaChangeSet } from "../../../platform";
import type { ChangeReviewWorkspace as ChangeReviewData } from "../../../platform/change-review-types";
import { reportSnapshot } from "../../../test/schema-report-fixture";
import { ChangeReviewWorkspace } from "../../change-review/ChangeReviewWorkspace";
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
  baselineAt: "2026-12-05T00:00:00Z",
  targetAt: "2026-12-06T00:00:00Z",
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
  coverage: "full",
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

  it("ChangeReviewWorkspace includes real compareSnapshots changeSet + preflightReport and reports attach failures", async () => {
    const getChangeReview = vi.fn().mockResolvedValue(sampleReviewData);
    const compareSnapshots = vi.fn().mockResolvedValue(sampleChangeSet);
    const platform = {
      getChangeReview,
      compareSnapshots,
    } as unknown as NodalStudioPlatform;

    render(
      <ActiveTaskProvider repoKey="repo-ev">
        <ChangeReviewWorkspace
          platform={platform}
          sourceId={reportSnapshot.sourceId}
          revision="rev-1"
          snapshot={reportSnapshot}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onLocate={vi.fn()}
          onRefresh={vi.fn()}
        />
      </ActiveTaskProvider>,
    );

    const attachBtn = await screen.findByRole("button", { name: "Attach Migration Evidence to #55" });
    await waitFor(() => expect(getChangeReview).toHaveBeenCalled());

    fireEvent.click(attachBtn);

    expect(await screen.findByText("Database migration evidence attached to task #55.")).toBeInTheDocument();
    expect(compareSnapshots).toHaveBeenCalledWith("snap-base", reportSnapshot.id);
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("1 schema change(s), 1 high-risk");
    expect(copied).toContain("Preflight Review");
    expect(copied).toContain("dropColumn");

    // Simulate saveAgentTask failure -> clipboard still copied, error notice shown instead of Attached.
    vi.spyOn(agentStorage, "saveAgentTask").mockRejectedValueOnce(new Error("disk full"));
    fireEvent.click(attachBtn);
    expect(
      await screen.findByText("Copied to clipboard, but attaching to the active task failed."),
    ).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it("SchemaChangesPanel includes preflightReport and surfaces attach failures", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const platform = {
      getSnapshot: vi.fn().mockImplementation((id: string) => Promise.resolve({ ...reportSnapshot, id, fingerprint: id === sampleChangeSet.beforeSnapshotId ? "before-fingerprint" : reportSnapshot.fingerprint })),
    } as unknown as NodalStudioPlatform;

    render(
      <QueryClientProvider client={queryClient}>
        <ActiveTaskProvider repoKey="repo-ev">
          <SchemaChangesPanel
            changeSet={sampleChangeSet}
            currentSnapshot={reportSnapshot}
            platform={platform}
            runtimeKind="desktop"
          />
        </ActiveTaskProvider>
      </QueryClientProvider>,
    );

    const attachBtn = await screen.findByRole("button", { name: "Attach Migration Evidence to #55" });
    await waitFor(() => expect(attachBtn).toBeEnabled());
    fireEvent.click(attachBtn);

    expect(await screen.findByText("Database migration evidence attached to task #55.")).toBeInTheDocument();
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("Preflight Review");
    expect(copied).toContain("dropColumn");

    vi.spyOn(agentStorage, "saveAgentTask").mockRejectedValueOnce(new Error("write failed"));
    fireEvent.click(attachBtn);
    expect(
      await screen.findByText("Copied to clipboard, but attaching to the active task failed."),
    ).toBeInTheDocument();
  });

  it("SchemaPreflightPanel awaits attachModelEvidence and shows failure notice on error", async () => {
    render(
      <ActiveTaskProvider repoKey="repo-ev">
        <SchemaPreflightPanel
          snapshot={reportSnapshot}
          onClose={vi.fn()}
          onLocate={vi.fn()}
        />
      </ActiveTaskProvider>,
    );

    const attachBtn = await screen.findByRole("button", { name: "Attach Migration Evidence to #55" });
    await waitFor(() => expect(attachBtn).toBeEnabled());

    vi.spyOn(agentStorage, "saveAgentTask").mockRejectedValueOnce(new Error("sqlite busy"));
    fireEvent.click(attachBtn);

    expect(
      await screen.findByText("Copied to clipboard, but attaching to the active task failed."),
    ).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledTimes(1);
  });
});
