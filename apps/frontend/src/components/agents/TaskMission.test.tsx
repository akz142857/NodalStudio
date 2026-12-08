import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ActiveTaskProvider } from "../github/ActiveTaskContext";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { TaskMission } from "./TaskMission";

const { fingerprint } = vi.hoisted(() => ({
  fingerprint: vi.fn((path: string) => Promise.resolve({
    headCommit: path === "/tree/B" ? "B-commit" : "main-commit", fingerprint: "B-diff", dirtyFiles: ["migration.sql"],
  })),
}));
vi.mock("../../platform/agent-cli-driver", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/agent-cli-driver")>(), computeWorkspaceDiffFingerprint: fingerprint,
}));

vi.mock("../../platform/local-agent-sessions", async (getOriginal) => ({
  ...await getOriginal<typeof import("../../platform/local-agent-sessions")>(),
  listTaskLocalSessions: () => Promise.resolve([]),
}));

it("creates the task and opens its diff on B while main remains current", async () => {
  const repo = "mission-checkout-scope";
  const start = vi.fn<(task: AgentTaskRecord) => Promise<void>>().mockResolvedValue(undefined);
  const openChanges = vi.fn();
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ActiveTaskProvider repoKey={repo}>
      <TaskMission repoKey={repo} projectId="p" projectRoot="/tree/main" runs={[]} worktrees={[
        { name: "main", branch: "main", path: "/tree/main", head: "main-commit", primary: true, current: true },
        { name: "B", branch: "B", path: "/tree/B", head: "B-commit", primary: false, current: false },
      ]} onStart={start} onOpenSession={vi.fn()} onOpenChanges={openChanges} />
    </ActiveTaskProvider>
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "New task" }));
  fireEvent.change(screen.getByLabelText("Goal"), { target: { value: "Migrate ledger" } });
  fireEvent.change(screen.getByLabelText("Acceptance criteria"), { target: { value: "Review the captured schema" } });
  fireEvent.change(screen.getByLabelText("Task worktree"), { target: { value: "/tree/B" } });
  fireEvent.click(screen.getByRole("button", { name: "Open task conversation" }));
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  const [saved] = await listAgentTasks(repo);
  expect(saved).toMatchObject({ deviceWorktreePath: "/tree/B", targetCommit: "B-commit", diffFingerprint: "B-diff" });
  expect(await screen.findByText("Database verification pending")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  expect(openChanges).toHaveBeenCalledWith("/tree/B", "local");
  expect(fingerprint).not.toHaveBeenCalledWith("/tree/main");
});
