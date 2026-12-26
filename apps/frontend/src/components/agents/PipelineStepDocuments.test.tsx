import { useRef, type ComponentProps, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import {
  readPipelineResult,
  type PipelineHandoff,
  type PipelineRun,
} from "../../platform/agent-pipeline";
import type { Language } from "../../platform/settings-types";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { LeadExecution, type Project } from "./lead-execution-context";
import { TopicExecution } from "./LeadExecution";
import { PipelineDocumentHost } from "./pipeline-document-host";
import { PipelineStepDocuments } from "./PipelineStepDocuments";
import { TaskAcceptance } from "./TaskAcceptance";

const { getAgentPipelineHandoffMock } = vi.hoisted(() => ({
  getAgentPipelineHandoffMock: vi.fn<() => Promise<PipelineHandoff | null>>(),
}));

vi.mock("../../platform/agent-pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../platform/agent-pipeline")>();
  return {
    ...actual,
    getAgentPipelineHandoff: (...args: unknown[]) => getAgentPipelineHandoffMock(...(args as [])),
  };
});

const baseRun: PipelineRun = {
  id: "run-1",
  planId: "plan-1",
  planVersion: 2,
  stepId: "review",
  engine: "claude_code",
  writes: false,
  attempt: 1,
  state: "completed",
  decisionId: null,
  cancelRequested: false,
  updatedAtMs: 1_700_000_000_000,
  recoveredAtMs: null,
  resultJson: null,
};

function DocumentHostShell({
  language = "en",
  children,
}: {
  language?: Language;
  children: ReactNode;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const i18n = useI18n(language);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={queryClient}>
      <I18nProvider value={i18n}>
        <div ref={hostRef}>
          <PipelineDocumentHost.Provider value={hostRef}>
            {children}
          </PipelineDocumentHost.Provider>
        </div>
      </I18nProvider>
    </QueryClientProvider>
  );
}

function Harness({
  language = "en",
  ...props
}: ComponentProps<typeof PipelineStepDocuments> & { language?: Language }) {
  return (
    <DocumentHostShell language={language}>
      <PipelineStepDocuments {...props} />
    </DocumentHostShell>
  );
}

describe("PipelineStepDocuments", () => {
  afterEach(() => {
    getAgentPipelineHandoffMock.mockReset();
  });
  it("renders DB graph MCP tools and covered table count even when sources is empty and resumed is null", () => {
    const run: PipelineRun = {
      ...baseRun,
      resultJson: JSON.stringify({
        context: {
          resumed: null,
          sources: [],
          dbGraph: {
            tools: [
              { name: "nodal_db_schema_diff_impact", calls: 1 },
              { name: "nodal_db_table_code_refs", calls: 3 },
            ],
            tableCount: 4,
          },
        },
      }),
    };
    const result = readPipelineResult(run);
    render(<Harness run={run} title="Review changes" context={result?.context} />);

    fireEvent.click(screen.getByRole("button", { name: "Context sources" }));
    const drawer = within(screen.getByRole("dialog", { name: /Context sources.*Review changes/ }));

    expect(drawer.getByText("No previous pipeline session requested.")).toBeVisible();
    expect(drawer.getByRole("heading", { name: "Database graph tools (nodal_db)" })).toBeVisible();
    expect(drawer.getByText("4 tables covered")).toBeVisible();

    const items = drawer.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("nodal_db_schema_diff_impact×1");
    expect(items[1]).toHaveTextContent("nodal_db_table_code_refs×3");
    expect(drawer.getByText("nodal_db_schema_diff_impact").tagName).toBe("CODE");
  });

  it("renders localized labels and singular table count when dbGraph has 1 table", () => {
    const context = {
      resumed: null,
      sources: [],
      dbGraph: {
        tools: [{ name: "nodal_db_context_hints", calls: 2 }],
        tableCount: 1,
      },
    };
    const { unmount } = render(<Harness run={baseRun} title="Plan" context={context} language="en" />);
    fireEvent.click(screen.getByRole("button", { name: "Context sources" }));
    expect(screen.getByText("1 table covered")).toBeVisible();
    unmount();

    render(<Harness run={baseRun} title="Plan" context={context} language="zhCn" />);
    fireEvent.click(screen.getByRole("button", { name: "上下文来源" }));
    const drawer = within(screen.getByRole("dialog", { name: /上下文来源.*Plan/ }));
    expect(drawer.getByRole("heading", { name: "数据库图谱工具（nodal_db）" })).toBeVisible();
    expect(drawer.getByText("覆盖 1 张表")).toBeVisible();
    expect(drawer.getByText("nodal_db_context_hints")).toBeVisible();
    expect(drawer.getByText("×2")).toBeVisible();
  });

  it("renders DB graph summary alongside session sources and copies full context summary", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const source = {
      stepId: "spec",
      engine: "codex" as const,
      planVersion: 2,
      attempt: 1,
      runId: "run-0",
      brief: "handoff" as const,
    };
    render(
      <Harness
        run={baseRun}
        title="Review changes"
        context={{
          resumed: source,
          sources: [source],
          dbGraph: {
            tools: [{ name: "nodal_db_find_tables", calls: 1 }],
            tableCount: 2,
          },
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Context sources" }));
    const drawer = within(screen.getByRole("dialog", { name: /Context sources.*Review changes/ }));
    expect(drawer.getByText("Session requested from spec · Codex · v2 · attempt 1")).toBeVisible();
    expect(drawer.getByText("2 tables covered")).toBeVisible();
    expect(drawer.getByText("nodal_db_find_tables")).toBeVisible();

    fireEvent.click(drawer.getByRole("button", { name: "Copy text" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0]?.[0]).toContain("Database graph tools (nodal_db)");
    expect(writeText.mock.calls[0]?.[0]).toContain("2 tables covered");
    expect(writeText.mock.calls[0]?.[0]).toContain("`nodal_db_find_tables` ×1");
  });

  it("remains backwards-compatible and renders nothing extra when dbGraph is absent or empty", () => {
    const { rerender } = render(
      <Harness
        run={baseRun}
        title="Implement task"
        context={{ resumed: null, sources: [] }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Context sources" }));
    const drawer = within(screen.getByRole("dialog", { name: /Context sources.*Implement task/ }));
    expect(drawer.getByText("No previous pipeline session requested.")).toBeVisible();
    expect(drawer.queryByRole("heading", { name: "Database graph tools (nodal_db)" })).toBeNull();
    expect(drawer.queryByText(/table covered|tables covered/)).toBeNull();

    rerender(
      <Harness
        run={baseRun}
        title="Implement task"
        context={{ resumed: null, sources: [], dbGraph: { tools: [], tableCount: 0 } }}
      />,
    );
    expect(drawer.queryByRole("heading", { name: "Database graph tools (nodal_db)" })).toBeNull();
    expect(drawer.queryByText(/table covered|tables covered/)).toBeNull();
  });

  it("renders DB graph summary even when only tableCount is positive", () => {
    render(
      <Harness
        run={baseRun}
        title="Inspect schema"
        context={{ resumed: null, sources: [], dbGraph: { tools: [], tableCount: 3 } }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Context sources" }));
    const drawer = within(screen.getByRole("dialog", { name: /Context sources.*Inspect schema/ }));
    expect(drawer.getByRole("heading", { name: "Database graph tools (nodal_db)" })).toBeVisible();
    expect(drawer.getByText("3 tables covered")).toBeVisible();
    expect(drawer.queryByRole("list")).toBeNull();
  });

  it("ignores dbGraph tools with zero or negative calls so ×0 never renders", () => {
    const { rerender } = render(
      <Harness
        run={baseRun}
        title="Review changes"
        context={{
          resumed: null,
          sources: [],
          dbGraph: {
            tools: [
              { name: "nodal_db_find_tables", calls: 0 },
              { name: "nodal_db_inspect_table", calls: -1 },
              { name: "nodal_db_table_code_refs", calls: 2 },
            ],
            tableCount: 2,
          },
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Context sources" }));
    const drawer = within(screen.getByRole("dialog", { name: /Context sources.*Review changes/ }));
    const items = drawer.getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("nodal_db_table_code_refs×2");
    expect(drawer.queryByText("nodal_db_find_tables")).toBeNull();
    expect(drawer.queryByText("nodal_db_inspect_table")).toBeNull();
    expect(drawer.queryByText("×0")).toBeNull();

    rerender(
      <Harness
        run={baseRun}
        title="Review changes"
        context={{
          resumed: null,
          sources: [],
          dbGraph: {
            tools: [{ name: "nodal_db_find_tables", calls: 0 }],
            tableCount: 0,
          },
        }}
      />,
    );
    expect(drawer.queryByRole("heading", { name: "Database graph tools (nodal_db)" })).toBeNull();
    expect(drawer.queryByText("×0")).toBeNull();
  });

  it("wires reviewer context and dbGraph summary through TaskAcceptance", () => {
    const reviewerRun: PipelineRun = {
      ...baseRun,
      id: "run-review-ta",
      planId: "plan-ta",
      planVersion: 1,
      stepId: "review",
      writes: false,
      resultJson: JSON.stringify({
        artifactId: "artifact-ta",
        context: {
          resumed: null,
          sources: [],
          dbGraph: {
            tools: [{ name: "nodal_db_schema_diff_impact", calls: 1 }],
            tableCount: 3,
          },
        },
      }),
    };
    const task: AgentTaskRecord = {
      id: "task-ta",
      repoKey: "repo-1",
      title: "Migrate billing table",
      goal: "Add foreign key safely",
      acceptanceCriteria: "Schema diff is reviewed",
      revision: 1,
      stage: "review",
      deviceWorktreePath: "/workspace/wt-ta",
      baseCommit: null,
      targetCommit: null,
      isWorktreeSnapshot: false,
      diffFingerprint: null,
      contextPaths: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    };
    const evidence: PipelineHandoff = {
      repoKey: "repo-1",
      taskId: "task-ta",
      taskRevision: 1,
      taskGoal: "Add foreign key safely",
      worktreePath: "/workspace/wt-ta",
      planId: "plan-ta",
      planVersion: 1,
      phase: "verified",
      goalVerified: true,
      checkout: {
        headCommit: "a".repeat(40),
        fingerprint: "fp-ta",
        dirtyFiles: [],
      },
      branch: "feat/billing",
      headSha: "a".repeat(40),
      criteria: ["Schema diff is reviewed"],
      localTestRequired: false,
      steps: [
        {
          runId: reviewerRun.id,
          stepId: "review",
          title: "Review billing migration",
          state: "completed",
          artifactId: "artifact-ta",
          exitCode: 0,
          verdict: "APPROVE",
          detail: null,
          review: {
            headCommit: "a".repeat(40),
            fingerprint: "fp-ta",
            passed: [1],
            failed: [],
          },
        },
      ],
    };

    render(
      <DocumentHostShell>
        <TaskAcceptance task={task} evidence={evidence} runs={[reviewerRun]} />
      </DocumentHostShell>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Context sources" }));
    const drawer = within(screen.getByRole("dialog", { name: /Context sources.*Review billing migration/ }));
    expect(drawer.getByRole("heading", { name: "Database graph tools (nodal_db)" })).toBeVisible();
    expect(drawer.getByText("3 tables covered")).toBeVisible();
    expect(drawer.getByText("nodal_db_schema_diff_impact")).toBeVisible();
  });

  it("wires reviewer context and dbGraph summary through LeadExecution TopicExecution", async () => {
    const reviewerRun: PipelineRun = {
      ...baseRun,
      id: "run-review-lead",
      planId: "plan-lead",
      planVersion: 1,
      stepId: "review",
      writes: false,
      resultJson: JSON.stringify({
        artifactId: "artifact-lead",
        context: {
          resumed: null,
          sources: [],
          dbGraph: {
            tools: [{ name: "nodal_db_context_hints", calls: 2 }],
            tableCount: 5,
          },
        },
      }),
    };
    const task: AgentTaskRecord = {
      id: "task-lead",
      repoKey: "repo-1",
      title: "Update order query",
      goal: "Verify join paths",
      acceptanceCriteria: "Join paths verified",
      revision: 1,
      stage: "review",
      deviceWorktreePath: "/workspace/wt-lead",
      baseCommit: null,
      targetCommit: null,
      isWorktreeSnapshot: false,
      diffFingerprint: null,
      contextPaths: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    };
    getAgentPipelineHandoffMock.mockResolvedValue({
      repoKey: "repo-1",
      taskId: "task-lead",
      taskRevision: 1,
      taskGoal: "Verify join paths",
      worktreePath: "/workspace/wt-lead",
      planId: "plan-lead",
      planVersion: 1,
      phase: "verified",
      goalVerified: true,
      checkout: {
        headCommit: "b".repeat(40),
        fingerprint: "fp-lead",
        dirtyFiles: [],
      },
      branch: "feat/orders",
      headSha: "b".repeat(40),
      criteria: ["Join paths verified"],
      localTestRequired: false,
      steps: [
        {
          runId: reviewerRun.id,
          stepId: "review",
          title: "Review order query",
          state: "completed",
          artifactId: "artifact-lead",
          exitCode: 0,
          verdict: "APPROVE",
          detail: null,
        },
      ],
    });

    const project: Project = {
      root: "/workspace",
      repo: "repo-1",
      level: "L2",
      pipeline: {
        limits: { project: 4, claude_code: 2, codex: 2, antigravity: 2 },
        plans: [
          {
            planId: "plan-lead",
            planVersion: 1,
            repoKey: "repo-1",
            taskId: "task-lead",
            worktreePath: "/workspace/wt-lead",
            paused: false,
          },
        ],
        runs: [reviewerRun],
        events: [],
        leadRequests: [
          {
            topic: "topic-lead",
            proposal: "prop-lead",
            revision: 1,
            taskId: "task-lead",
            taskRevision: 1,
            state: "queued",
            plan: "plan-lead",
            version: 1,
          },
        ],
      },
      tasks: new Map([[task.id, task]]),
      approvals: new Set(),
      errors: {},
      current: () => true,
      refresh: vi.fn(),
      open: vi.fn(),
      retry: vi.fn(),
    };

    render(
      <DocumentHostShell>
        <LeadExecution.Provider value={project}>
          <TopicExecution topic="topic-lead" visible />
        </LeadExecution.Provider>
      </DocumentHostShell>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Verify worktree" }));
    const contextButton = await screen.findByRole("button", { name: "Context sources" });
    fireEvent.click(contextButton);

    const drawer = within(screen.getByRole("dialog", { name: /Context sources.*Review order query/ }));
    expect(drawer.getByRole("heading", { name: "Database graph tools (nodal_db)" })).toBeVisible();
    expect(drawer.getByText("5 tables covered")).toBeVisible();
    expect(drawer.getByText("nodal_db_context_hints")).toBeVisible();
    expect(drawer.getByText("×2")).toBeVisible();
  });
});
