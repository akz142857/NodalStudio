import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodeReviewPlatform } from "../../../platform/code-review";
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

    // Wait for connections to load and select OpenAI Personal as default for Plan
    const connSelect = await screen.findByLabelText("Connection");
    fireEvent.change(connSelect, { target: { value: "conn_openai" } });
    fireEvent.click(screen.getByRole("button", { name: "Save as role default" }));
    expect(await screen.findByText("Saved default connection and model for Plan.")).toBeVisible();

    // Switch connection for this run only -> shows One-time override without mutating default
    fireEvent.change(connSelect, { target: { value: "conn_claude" } });
    expect(await screen.findByText("One-time override")).toBeVisible();

    // Enter a prompt and open Context Preview
    fireEvent.change(screen.getByPlaceholderText("Ask the Plan role about this project…"), {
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
    expect(screen.getByPlaceholderText("Ask the Plan role about this project…")).toHaveValue("Review the service architecture");
  });
});
