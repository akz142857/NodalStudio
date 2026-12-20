import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import type { Language } from "../../platform/settings-types";
import {
  confirmProjectMemory,
  getProjectBrief,
  getProjectSharingPolicy,
  revokeProjectMemory,
  saveProjectBrief,
  saveProjectMemory,
  saveProjectSharingPolicy,
  tryResolveProjectContext,
  type ProjectMemoryEntry,
} from "../../platform/project-memory";
import { ProjectMemoryDialog } from "./ProjectMemoryDialog";

vi.mock("../../platform/project-memory", async () => {
  const actual = await vi.importActual<typeof import("../../platform/project-memory")>("../../platform/project-memory");
  return {
    ...actual,
    confirmProjectMemory: vi.fn(),
    revokeProjectMemory: vi.fn(),
    saveProjectMemory: vi.fn(),
    getProjectBrief: vi.fn(),
    saveProjectBrief: vi.fn(),
    getProjectSharingPolicy: vi.fn(),
    saveProjectSharingPolicy: vi.fn(),
    tryResolveProjectContext: vi.fn(),
  };
});

function LocaleWrapper({ locale, children }: { locale: Extract<Language, "en" | "zhCn">; children: ReactNode }) {
  const i18n = useI18n(locale);
  return <I18nProvider value={i18n}>{children}</I18nProvider>;
}

const sampleEntries: ProjectMemoryEntry[] = [
  {
    id: "dec-active",
    kind: "decision",
    text: "Preserve existing table filters",
    scopePath: "src/table",
    tags: "ui",
    sourceSessionId: "",
    sourceAvailable: true,
    status: "active",
    supersedesId: null,
    confirmedAt: 100,
    sourceKind: "document",
    sourceRef: "docs/FILTERS.md",
    sourceDigest: "abcdef1234567890",
    sourceLocator: "L12",
    originKind: "user_decision",
    verificationStatus: "verified",
    revision: 2,
    updatedAt: 100,
  },
  {
    id: "dec-candidate",
    kind: "convention",
    text: "Use strict TypeScript checks",
    scopePath: "",
    tags: "",
    sourceSessionId: "",
    sourceAvailable: true,
    status: "active",
    supersedesId: null,
    confirmedAt: 101,
    sourceKind: "discussion",
    sourceRef: "topic-ts",
    originKind: "model_suggestion",
    verificationStatus: "verified",
    revision: 1,
    updatedAt: 101,
  },
  {
    id: "dec-drift",
    kind: "constraint",
    text: "Keep CSV export column order",
    scopePath: "src/export",
    tags: "export",
    sourceSessionId: "",
    sourceAvailable: true,
    status: "active",
    supersedesId: null,
    confirmedAt: 102,
    sourceKind: "document",
    sourceRef: "docs/EXPORT.md",
    originKind: "user_decision",
    verificationStatus: "needs_review",
    verificationNote: "source_digest_changed",
    revision: 1,
    updatedAt: 102,
  },
];

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getProjectBrief).mockResolvedValue({
    repoKey: "repo-1",
    goal: "Keep table UX rock solid",
    principles: "Zero silent truncation",
    scopeSummary: "Desktop client",
    exclusions: "No auto publish",
    revision: 3,
    updatedAt: 100,
  });
  vi.mocked(saveProjectBrief).mockResolvedValue({
    repoKey: "repo-1",
    goal: "Updated goal",
    principles: "Zero silent truncation",
    scopeSummary: "Desktop client",
    exclusions: "No auto publish",
    revision: 4,
    updatedAt: 200,
  });
  vi.mocked(getProjectSharingPolicy).mockResolvedValue({
    repoKey: "repo-1",
    allowedEngines: ["codex"],
    redactionLevel: "strict",
    allowRawLogs: false,
    allowRawScreenshots: false,
    allowAbsolutePaths: false,
    allowProjectDocs: false,
    revision: 1,
    updatedAt: 100,
  });
  vi.mocked(saveProjectSharingPolicy).mockResolvedValue({
    repoKey: "repo-1",
    allowedEngines: ["codex", "claude_code"],
    redactionLevel: "strict",
    allowRawLogs: false,
    allowRawScreenshots: false,
    allowAbsolutePaths: false,
    allowProjectDocs: false,
    revision: 2,
    updatedAt: 200,
  });
  vi.mocked(tryResolveProjectContext).mockResolvedValue({
    repositoryId: "repo-id-1",
    repoKey: "repo-1",
    purpose: "discussion",
    engine: "codex",
    contextDigest: "digest-1",
    policyRevision: 1,
    brief: null,
    decisions: [sampleEntries[0]],
    needsReview: [sampleEntries[2]],
    candidates: [sampleEntries[1]],
    documents: [],
    includedSources: [
      { id: "dec-active", kind: "decision", scopePath: "src/table", sourceRef: "docs/FILTERS.md" },
    ],
    missingSources: [],
    staleSources: [],
    restrictedSources: [],
    gaps: [
      {
        code: "decision_needs_review",
        severity: "critical",
        sourceRef: "docs/EXPORT.md",
        message: "Source document docs/EXPORT.md changed since confirmation.",
      },
    ],
    hasCriticalGaps: true,
    estimatedBytes: 512,
    budgetBytes: 12288,
    sessionReusable: true,
    renderedPromptBlock: "",
    cacheHit: false,
  });
  vi.mocked(confirmProjectMemory).mockResolvedValue(sampleEntries[1]);
  vi.mocked(saveProjectMemory).mockResolvedValue(sampleEntries[0]);
  vi.mocked(revokeProjectMemory).mockResolvedValue(undefined);
});

it("supports confirm, supersede with CAS revision, revoke, brief/gaps inspection, and safe sharing policy in English", async () => {
  const onChange = vi.fn().mockResolvedValue(undefined);
  render(
    <LocaleWrapper locale="en">
      <ProjectMemoryDialog
        projectRoot="/repo"
        sourceSessionId="sess-1"
        paths={["src/table/index.tsx"]}
        entries={sampleEntries}
        repoKey="repo-1"
        onChange={onChange}
        onDismiss={vi.fn()}
      />
    </LocaleWrapper>,
  );

  // Summary counts & provenance details.
  expect(screen.getByText("1 confirmed · 1 needs review · 1 suggested")).toBeVisible();
  expect(screen.getByText("docs/FILTERS.md")).toBeInTheDocument();
  expect(screen.getByText(/source_digest_changed/)).toBeInTheDocument();
  // Manual form must NOT offer client self-reported verified_result spoofing.
  expect(screen.queryByRole("option", { name: "Verified result" })).not.toBeInTheDocument();

  // Promote candidate suggestion via explicit confirmation.
  fireEvent.click(screen.getByRole("button", { name: "Confirm candidate" }));
  await waitFor(() => {
    expect(confirmProjectMemory).toHaveBeenCalledWith("/repo", "dec-candidate", 1);
  });

  // Re-verify drifted needs_review decision.
  fireEvent.click(screen.getByRole("button", { name: "Re-verify" }));
  await waitFor(() => {
    expect(confirmProjectMemory).toHaveBeenCalledWith("/repo", "dec-drift", 1);
  });

  // Supersede active decision with CAS expectedRevision=2.
  fireEvent.click(screen.getAllByRole("button", { name: "Revise" })[0]);
  expect(screen.getByText("Superseding decision dec-active (v2)")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox", { name: "Confirmed project knowledge" }), {
    target: { value: "Preserve existing table filters and sort order" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm revision" }));
  await waitFor(() => {
    expect(saveProjectMemory).toHaveBeenCalledWith(expect.objectContaining({
      projectRoot: "/repo",
      supersedesId: "dec-active",
      expectedRevision: 2,
      originKind: "user_decision",
      text: "Preserve existing table filters and sort order",
    }));
  });

  // Revoke decision.
  fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[0]);
  await waitFor(() => {
    expect(revokeProjectMemory).toHaveBeenCalledWith("/repo", "dec-active");
  });

  // Inspect Brief & resolved context gaps tab and save Project Brief with CAS revision=3.
  fireEvent.click(screen.getByRole("tab", { name: "Brief & context" }));
  expect(await screen.findByText(/Source document docs\/EXPORT\.md changed/)).toBeVisible();
  expect(screen.getByText("Budget · 512 / 12,288 bytes")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox", { name: "Project goal" }), {
    target: { value: "Updated goal" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save brief" }));
  await waitFor(() => {
    expect(saveProjectBrief).toHaveBeenCalledWith(expect.objectContaining({
      projectRoot: "/repo",
      goal: "Updated goal",
      expectedRevision: 3,
    }));
  });

  // Update Cross-engine sharing policy with CAS revision=1; raw logs/screenshots options must be absent
  // and strict redaction disables absolute paths.
  fireEvent.click(screen.getByRole("tab", { name: "Sharing policy" }));
  expect(screen.queryByRole("checkbox", { name: /raw command logs/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("checkbox", { name: /raw screenshots/i })).not.toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: /bounded project documents/i })).not.toBeChecked();
  expect(screen.getByRole("checkbox", { name: /absolute local paths/i })).toBeDisabled();
  expect(screen.getByRole("checkbox", { name: /absolute local paths/i })).not.toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", { name: "Claude Code" }));
  fireEvent.click(screen.getByRole("button", { name: "Save policy" }));
  await waitFor(() => {
    expect(saveProjectSharingPolicy).toHaveBeenCalledWith(expect.objectContaining({
      projectRoot: "/repo",
      allowedEngines: ["codex", "claude_code"],
      allowAbsolutePaths: false,
      allowProjectDocs: false,
      expectedRevision: 1,
    }));
  });
});

it("renders bilingual Chinese (zhCn) controls for decisions, brief/gaps, and sharing policy", async () => {
  render(
    <LocaleWrapper locale="zhCn">
      <ProjectMemoryDialog
        projectRoot="/repo"
        paths={["src/table/index.tsx"]}
        entries={sampleEntries}
        onChange={vi.fn().mockResolvedValue(undefined)}
        onDismiss={vi.fn()}
      />
    </LocaleWrapper>,
  );

  expect(screen.getByRole("tab", { name: "决策与记忆" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "简介与上下文" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "共享策略" })).toBeVisible();
  expect(screen.getByRole("button", { name: "确认采纳" })).toBeVisible();
  expect(screen.getByRole("button", { name: "重新核对" })).toBeVisible();

  fireEvent.click(screen.getByRole("tab", { name: "简介与上下文" }));
  expect(await screen.findByText("当前解析上下文与缺口")).toBeVisible();
  expect(screen.getByRole("button", { name: "保存简介" })).toBeVisible();

  fireEvent.click(screen.getByRole("tab", { name: "共享策略" }));
  expect(screen.getByRole("heading", { name: /跨引擎共享策略/ })).toBeVisible();
  expect(screen.getByRole("button", { name: "保存策略" })).toBeVisible();
});

it("surfaces load errors with retry, blocks overwrite before load, and isolates project switches", async () => {
  vi.mocked(getProjectBrief).mockRejectedValueOnce(new Error("brief read failed"));
  vi.mocked(getProjectSharingPolicy).mockRejectedValueOnce(new Error("policy read failed"));
  vi.mocked(tryResolveProjectContext).mockRejectedValueOnce(new Error("resolver unavailable"));

  const { rerender } = render(
    <LocaleWrapper locale="en">
      <ProjectMemoryDialog
        projectRoot="/repo-a"
        engine="claude_code"
        repoKey="repo-a"
        paths={["src/a.ts"]}
        entries={sampleEntries}
        onChange={vi.fn().mockResolvedValue(undefined)}
        onDismiss={vi.fn()}
      />
    </LocaleWrapper>,
  );

  // Brief & Preview load errors are surfaced explicitly and block saving stale defaults.
  fireEvent.click(screen.getByRole("tab", { name: "Brief & context" }));
  expect(await screen.findByText(/Failed to load project brief: brief read failed/)).toBeVisible();
  expect(screen.getByText(/Failed to load context preview: resolver unavailable/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Save brief" })).toBeDisabled();
  expect(saveProjectBrief).not.toHaveBeenCalled();

  // Sharing policy load error blocks save instead of presenting fake unconfigured defaults.
  fireEvent.click(screen.getByRole("tab", { name: "Sharing policy" }));
  expect(await screen.findByText(/Failed to load sharing policy: policy read failed/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Save policy" })).toBeDisabled();
  expect(saveProjectSharingPolicy).not.toHaveBeenCalled();

  // Retry succeeds and loads real data for /repo-a using the passed engine and repoKey.
  vi.mocked(getProjectBrief).mockResolvedValueOnce({
    repoKey: "repo-a",
    goal: "Repo A goal",
    principles: "Repo A principles",
    scopeSummary: "Repo A scope",
    exclusions: "",
    revision: 2,
    updatedAt: 100,
  });
  vi.mocked(getProjectSharingPolicy).mockResolvedValueOnce({
    repoKey: "repo-a",
    allowedEngines: ["claude_code"],
    redactionLevel: "standard",
    allowRawLogs: false,
    allowRawScreenshots: false,
    allowAbsolutePaths: true,
    allowProjectDocs: true,
    revision: 2,
    updatedAt: 100,
  });
  vi.mocked(tryResolveProjectContext).mockResolvedValueOnce({
    repositoryId: "repo-id-a",
    repoKey: "repo-a",
    purpose: "discussion",
    engine: "claude_code",
    contextDigest: "digest-a",
    policyRevision: 2,
    brief: null,
    decisions: [],
    needsReview: [],
    candidates: [],
    documents: [],
    includedSources: [],
    missingSources: [],
    staleSources: [],
    restrictedSources: [],
    gaps: [],
    hasCriticalGaps: false,
    estimatedBytes: 128,
    budgetBytes: 12288,
    sessionReusable: true,
    renderedPromptBlock: "",
    cacheHit: false,
  });

  fireEvent.click(screen.getByRole("button", { name: "Retry loading" }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Save policy" })).not.toBeDisabled();
  });
  expect(tryResolveProjectContext).toHaveBeenLastCalledWith(expect.objectContaining({
    projectRoot: "/repo-a",
    repoKey: "repo-a",
    engine: "claude_code",
  }));
  // Standard mode allows toggling absolute paths; switching back to strict forces it off & disabled.
  expect(screen.getByRole("checkbox", { name: /absolute local paths/i })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: /absolute local paths/i })).not.toBeDisabled();
  fireEvent.change(screen.getByRole("combobox", { name: "Redaction level" }), {
    target: { value: "strict" },
  });
  expect(screen.getByRole("checkbox", { name: /absolute local paths/i })).toBeDisabled();
  expect(screen.getByRole("checkbox", { name: /absolute local paths/i })).not.toBeChecked();

  // Switch to /repo-b while its policy request is still pending: old /repo-a data must NOT show or save!
  let resolveRepoBPolicy!: (value: Awaited<ReturnType<typeof getProjectSharingPolicy>>) => void;
  vi.mocked(getProjectBrief).mockResolvedValueOnce(null);
  vi.mocked(getProjectSharingPolicy).mockReturnValueOnce(new Promise(resolve => {
    resolveRepoBPolicy = resolve;
  }));
  vi.mocked(tryResolveProjectContext).mockResolvedValueOnce(null);

  rerender(
    <LocaleWrapper locale="en">
      <ProjectMemoryDialog
        projectRoot="/repo-b"
        engine="codex"
        repoKey="repo-b"
        paths={[]}
        entries={[]}
        onChange={vi.fn().mockResolvedValue(undefined)}
        onDismiss={vi.fn()}
      />
    </LocaleWrapper>,
  );
  expect(screen.getByText("Loading project knowledge…")).toBeVisible();
  expect(screen.getByRole("button", { name: "Save policy" })).toBeDisabled();
  expect(screen.queryByRole("checkbox", { name: "Claude Code" })).not.toBeInTheDocument();

  resolveRepoBPolicy({
    repoKey: "repo-b",
    allowedEngines: ["codex"],
    redactionLevel: "strict",
    allowRawLogs: false,
    allowRawScreenshots: false,
    allowAbsolutePaths: false,
    allowProjectDocs: false,
    revision: 1,
    updatedAt: 200,
  });
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Save policy" })).not.toBeDisabled();
  });
  expect(screen.getByRole("checkbox", { name: "Codex" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Claude Code" })).not.toBeChecked();
});
