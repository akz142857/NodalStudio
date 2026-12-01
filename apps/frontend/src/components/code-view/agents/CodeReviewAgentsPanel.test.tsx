import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodeReviewPlatform } from "../../../platform/code-review";
import { loadLineComments } from "../code-review-line-comments";
import { CodeReviewAgentsPanel } from "./CodeReviewAgentsPanel";
import { resetInMemoryAgentStoreForTests, saveAgentConnection } from "./agent-storage";

function mockCodeApi(): CodeReviewPlatform {
  return {
    current: () => Promise.resolve(null),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: (_projectId, path) => Promise.resolve({
      before: null,
      after: { state: "text", text: `// contents of ${path}\nexport const ready = true;\n` },
      evidence: null,
      indexOnly: false,
    }),
  };
}

describe("CodeReviewAgentsPanel (Phase A)", () => {
  afterEach(() => {
    resetInMemoryAgentStoreForTests();
  });

  it("supports multiple provider connections, per-role defaults, single-run override, and context preview", async () => {
    await saveAgentConnection({
      id: "conn_openai",
      name: "OpenAI Personal",
      provider: "openai",
      endpoint: "https://api.openai.com/v1",
      confirmedHost: "api.openai.com",
      defaultModel: "gpt-4.1",
      availableModels: ["gpt-4.1", "gpt-4.1-mini"],
      credentialRef: "nodalstudio.agent.connection.conn_openai",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await saveAgentConnection({
      id: "conn_claude",
      name: "Claude Team",
      provider: "anthropic",
      endpoint: "https://api.anthropic.com",
      confirmedHost: "api.anthropic.com",
      defaultModel: "claude-sonnet-4-20250514",
      availableModels: ["claude-sonnet-4-20250514"],
      credentialRef: "nodalstudio.agent.connection.conn_claude",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    render(
      <CodeReviewAgentsPanel
        projectId="proj-1"
        repoKey="repo-alpha"
        activePath="src/service.ts"
        changedPaths={["src/service.ts", "src/index.ts"]}
        baseCommit="aaa1111111"
        targetCommit="bbb2222222"
        api={mockCodeApi()}
        onCopy={vi.fn()}
      />,
    );

    // Wait for connections to load and select OpenAI Personal as default for Lead Agent
    const connSelect = await screen.findByLabelText("Connection");
    fireEvent.change(connSelect, { target: { value: "conn_openai" } });
    fireEvent.click(screen.getByRole("button", { name: "Save as role default" }));
    expect(await screen.findByText("Saved default connection and model for Lead Agent.")).toBeVisible();

    // Switch connection for this run only -> shows One-time override without mutating default
    fireEvent.change(connSelect, { target: { value: "conn_claude" } });
    expect(await screen.findByText("One-time override")).toBeVisible();

    // Enter a prompt and open Context Preview
    fireEvent.change(screen.getByPlaceholderText("Ask the Lead Agent role about this project…"), {
      target: { value: "Review the service architecture" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview & Send" }));

    // Context Preview shows destination host, model, active file, and changed files
    expect(await screen.findByText("Preview Request Context")).toBeVisible();
    expect(screen.getByText(/Claude Team \(anthropic · api\.anthropic\.com\)/)).toBeVisible();
    expect(screen.getByText("claude-sonnet-4-20250514")).toBeVisible();
    expect(screen.getByText("src/service.ts")).toBeVisible();

    // Cancel preview -> prompt draft is preserved
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Preview Request Context")).not.toBeInTheDocument());
    expect(screen.getByPlaceholderText("Ask the Lead Agent role about this project…")).toHaveValue("Review the service architecture");
  });

  it("supports Phase B task handoff Markdown, review/test evidence, importing to Code comments, and outdated version badges", async () => {
    window.localStorage.removeItem("nodalstudio:code-review:line-comments:v1");
    const onCopy = vi.fn();

    const { rerender } = render(
      <CodeReviewAgentsPanel
        projectId="proj-1"
        projectName="NodalStudio"
        repoKey="repo-handoff"
        worktreePath="/tmp/worktree-a"
        activePath="src/auth.ts"
        changedPaths={["src/auth.ts"]}
        baseCommit="1111111111"
        targetCommit="2222222222"
        api={mockCodeApi()}
        onCopy={onCopy}
      />,
    );

    // Switch to Tasks & Handoff tab
    fireEvent.click(screen.getByRole("tab", { name: "Tasks & Handoff" }));

    // Create a task and copy its Handoff Markdown
    fireEvent.click(await screen.findByRole("button", { name: "New Task" }));
    fireEvent.change(screen.getByPlaceholderText("Task title (e.g. Implement OAuth refresh)"), {
      target: { value: "Harden OAuth Refresh" },
    });
    fireEvent.change(screen.getByPlaceholderText("Goal and implementation constraints…"), {
      target: { value: "Rotate refresh tokens safely" },
    });
    fireEvent.change(screen.getByPlaceholderText("Acceptance criteria…"), {
      target: { value: "All auth tests pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Task" }));

    expect(await screen.findByText("Harden OAuth Refresh")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Copy Handoff Markdown" }));
    expect(onCopy).toHaveBeenCalledWith(
      expect.stringContaining("# Handoff: Harden OAuth Refresh (rev 1)"),
      "Copied handoff Markdown to clipboard.",
    );

    // Record a review finding and import it into Code's unified line comments
    fireEvent.click(screen.getByRole("button", { name: "Record Review" }));
    fireEvent.change(screen.getByPlaceholderText("Line number (optional)"), { target: { value: "18" } });
    fireEvent.change(screen.getByPlaceholderText("Review finding or requested change…"), {
      target: { value: "Verify token expiry skew" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Result" }));

    const importBtn = await screen.findByRole("button", { name: "Import to Code Comments" });
    fireEvent.click(importBtn);
    expect(await screen.findByText("Imported to Code Comments")).toBeVisible();
    const comments = loadLineComments("repo-handoff", "src/auth.ts");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.line).toBe(18);
    expect(comments[0]?.text).toContain("Verify token expiry skew");

    // Record a test result
    fireEvent.click(screen.getByRole("button", { name: "Record Test" }));
    fireEvent.change(screen.getByPlaceholderText("Test command (e.g. pnpm test)"), {
      target: { value: "pnpm test auth" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Result" }));
    expect(await screen.findByText("pnpm test auth")).toBeVisible();

    // Advance HEAD commit -> task & previous evidence show "Based on older version"
    rerender(
      <CodeReviewAgentsPanel
        projectId="proj-1"
        projectName="NodalStudio"
        repoKey="repo-handoff"
        worktreePath="/tmp/worktree-a"
        activePath="src/auth.ts"
        changedPaths={[]}
        baseCommit="1111111111"
        targetCommit="3333333333"
        api={mockCodeApi()}
        onCopy={onCopy}
      />,
    );
    expect((await screen.findAllByText("Based on older version")).length).toBeGreaterThanOrEqual(2);
    window.localStorage.removeItem("nodalstudio:code-review:line-comments:v1");
  });
});
