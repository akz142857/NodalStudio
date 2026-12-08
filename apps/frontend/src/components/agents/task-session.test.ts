import { beforeEach, expect, it, vi } from "vitest";
import type { AgentRunRecord, AgentTaskRecord } from "../code-view/agents/agent-types";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import { listLocalSessionRuns } from "../../platform/local-agent-sessions";
import { findSessionTask } from "./task-session";

vi.mock("../code-view/agents/agent-storage", () => ({ listAgentTasks: vi.fn() }));
vi.mock("../../platform/local-agent-sessions", () => ({ listLocalSessionRuns: vi.fn() }));

const original = { id: "migration", repoKey: "main-project", title: "Migrate", goal: "Update B",
  acceptanceCriteria: "Verify schema B", deviceWorktreePath: "/B" } as AgentTaskRecord;
const run = (taskId: string, repoKey: string) => ({ id: "run", taskId, repoKey }) as AgentRunRecord;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(listAgentTasks).mockImplementation(scope => Promise.resolve(scope === original.repoKey ? [original] : []));
});

it("recovers a task opened through a linked checkout from its original run on a later history page", async () => {
  vi.mocked(listLocalSessionRuns).mockResolvedValueOnce(Array.from({ length: 50 }, () => run("different", "other-project")))
    .mockResolvedValueOnce([run(original.id, original.repoKey)]);
  expect(await findSessionTask("/B", "linked-project", original.id, "chat")).toEqual(original);
  expect(listAgentTasks).not.toHaveBeenCalledWith("other-project");
  expect(listLocalSessionRuns).toHaveBeenLastCalledWith("/B", "chat", 50);
});

it("leaves the task unresolved when its chat links only unrelated runs", async () => {
  vi.mocked(listLocalSessionRuns).mockResolvedValue([run("different", original.repoKey)]);
  expect(await findSessionTask("/B", "linked-project", original.id, "chat")).toBeNull();
  expect(listAgentTasks).not.toHaveBeenCalledWith(original.repoKey);
  expect(await findSessionTask("/B", original.repoKey, original.id)).toEqual(original);
});
