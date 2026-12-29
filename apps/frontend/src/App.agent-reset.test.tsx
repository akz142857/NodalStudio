import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { codeReviewKeys } from "./components/code-view/code-review-query-keys";
import { DocsContext } from "./components/docs/handoff";
import { getPlatform } from "./platform";
import * as sessions from "./platform/local-agent-sessions";
import { selectWorkspaceGeneration } from "./platform/workspace-storage";

// Hold the request open, as when the lazy workspace has not consumed it yet.
vi.mock("./components/agents/AgentsWorkspace", () => ({
  AgentsWorkspace: ({ openConversationRequest, visible }: {
    openConversationRequest?: { session: sessions.LocalAgentSession } | null;
    visible: boolean;
  }) => visible ? <DocsContext.Consumer>{bridge => <>
    <output data-testid="pending-conversation">{openConversationRequest?.session.title ?? "none"}</output>
    <output data-testid="pending-doc">{bridge?.offer?.draft?.conversation?.title ?? "none"}</output>
    <button onClick={() => bridge?.forward({
      kind: "chat", draft: { message: "Draft", conversation: openConversationRequest?.session },
      source: { id: "attachment", repo: "folder", folder: "folder", path: "file.md", text: "text",
        rootId: "root", version: "v1", revision: 1, epoch: 0 },
    })}>Prepare document handoff</button>
  </>}</DocsContext.Consumer> : null,
}));

afterEach(() => {
  vi.restoreAllMocks();
  selectWorkspaceGeneration(null);
  localStorage.clear();
});

it("preserves cached and pending conversations on rollback and retires them when reset commits", async () => {
  const platform = getPlatform();
  const path = "/projects/folder";
  const project = { id: "folder", key: "folder", savedProjectId: "saved", name: "Folder", git: "folder" };
  const saved = { projects: [{ id: "saved", name: "Folder", path, pinned: false }], groups: [] };
  const old: sessions.LocalAgentSession = {
    localSessionId: "old", repositoryId: "folder", engine: "codex", profile: "fixture", source: "nodal",
    title: "Before reset", cwd: path, worktreePath: path, updatedAt: 1, providerSessionId: "old-provider",
    branch: null, roleId: null, taskId: null, compareRunId: null,
  };
  const paletteKey = ["command-palette-agent-sessions", path];
  const docsKey = ["docs-conversations", project.key, path, null];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const list = vi.spyOn(sessions, "listLocalAgentSessions").mockResolvedValue([old]);
  vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: "desktop", distribution: "community", label: "Desktop", version: "test" });
  vi.spyOn(platform, "loadSharedBundle").mockResolvedValue(null);
  vi.spyOn(platform, "factoryReset")
    .mockRejectedValueOnce(new Error("Reset rolled back"))
    .mockResolvedValueOnce({ affected: 1, workspaceResetGeneration: "next", pendingCredentialCleanup: false,
      pendingGithubCleanup: false, pendingMcpCleanup: false, cacheCleanupFailed: false });
  vi.spyOn(window, "prompt").mockReturnValue("DELETE LOCAL DATA");
  const original = Object.getOwnPropertyDescriptor(platform, "codeReview");
  Object.defineProperty(platform, "codeReview", {
    configurable: true,
    value: { current: vi.fn().mockResolvedValue(project), projects: { list: vi.fn().mockResolvedValue(saved) } },
  });
  try {
    render(<QueryClientProvider client={client}><App /></QueryClientProvider>);
    await screen.findByText("Desktop");
    const palette = () => fireEvent.keyDown(document.body, { key: "P", ctrlKey: true, shiftKey: true });
    palette();
    fireEvent.click(await screen.findByRole("option", { name: /Before reset/ }));
    expect(await screen.findByTestId("pending-conversation")).toHaveTextContent(old.title);
    fireEvent.click(screen.getByRole("button", { name: "Prepare document handoff" }));
    expect(screen.getByTestId("pending-doc")).toHaveTextContent(old.title);
    client.setQueryData(docsKey, [old]);
    let release!: () => void;
    const delayed = new Promise<sessions.LocalAgentSession[]>(resolve => { release = () => resolve([old]); });
    const refetch = client.fetchQuery({ queryKey: docsKey, queryFn: () => delayed }).catch(() => undefined);

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Advanced" }, { timeout: 5_000 }));
    const reset = screen.getByRole("button", { name: "Factory reset…" });
    fireEvent.click(reset);
    expect(await screen.findByText("Reset rolled back")).toBeVisible();
    expect(screen.getByTestId("pending-conversation")).toHaveTextContent(old.title);
    expect(screen.getByTestId("pending-doc")).toHaveTextContent(old.title);
    for (const key of [paletteKey, docsKey]) expect(client.getQueryData(key)).toEqual([old]);

    fireEvent.click(reset);
    await waitFor(() => expect(reset).not.toBeInTheDocument());
    await act(async () => { release(); await refetch; });
    for (const key of [paletteKey, docsKey]) expect(client.getQueryData(key)).toBeUndefined();
    const navigation = within(screen.getByRole("group", { name: "View mode" }));
    fireEvent.click(navigation.getByRole("button", { name: "Agents" }));
    expect(await screen.findByTestId("pending-conversation")).toHaveTextContent("none");
    expect(screen.getByTestId("pending-doc")).toHaveTextContent("none");
    list.mockResolvedValue([{ ...old, localSessionId: "new", title: "After reset", providerSessionId: "new-provider" }]);
    act(() => { client.setQueryData(codeReviewKeys.current, project); });
    palette();
    expect(await screen.findByRole("option", { name: /After reset/ })).toBeVisible();
    expect(screen.queryByRole("option", { name: /Before reset/ })).toBeNull();
  } finally {
    if (original) Object.defineProperty(platform, "codeReview", original);
    else Reflect.deleteProperty(platform, "codeReview");
  }
});
