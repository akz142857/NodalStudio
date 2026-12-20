import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocTransfer } from "./DocTransfer";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import { docs } from "../../platform/docs";
import { NewPipelineTaskSheet } from "../agents/NewPipelineTaskSheet";
import { useDocSuggestions } from "../agents/use-doc-suggestions";
import * as storage from "../code-view/agents/agent-storage";
import { checkDocs, matchesTaskSource, DocsContext, snapshotDoc, useDocLinks } from "./handoff";
import { Session } from "./session";

const repo = "shop";
async function fixture() {
  const session = new Session();
  const client = new QueryClient();
  session.root = { id: "one", key: "vault", path: "/private", git: null, name: null, watching: true };
  const bridge = {
    project: "Shop",
    repo,
    session,
    canTask: true,
    register: vi.fn(),
    openCode: vi.fn(),
    openDocs: vi.fn(),
    located: vi.fn(),
    clear: vi.fn(),
    forward: vi.fn(),
  };
  const disk = {
    version: "1",
    text: "# Refunds\n30 days\n## Acceptance criteria\n- Day 31 rejected\n## Appendix\nPRIVATE-APPENDIX",
  };
  vi.spyOn(docs, "read").mockResolvedValue(disk);
  const links = vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: [] });
  const save = vi.spyOn(storage, "saveAgentTask").mockImplementation(task => Promise.resolve(task));
  const source = await snapshotDoc(session, repo, "private-name.md");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <DocsContext.Provider value={bridge}>{children}</DocsContext.Provider>
    </QueryClientProvider>
  );
  return { session, wrapper, source, save, links, bridge, client };
}
afterEach(() => vi.restoreAllMocks());
describe("Docs handoff", () => {
  it.each([false, true])(
    "relinks only the reviewed task and UTF-16 selection (revision changed: %s)",
    async (changed) => {
      const { session, wrapper, save, links, bridge } = await fixture();
      const previous = { repo, folder: "vault", task: "t1", revision: 1, path: "old.md", version: "0" };
      links.mockResolvedValue({ projects: [], sources: [previous] });
      const task = {
        id: "t1",
        repoKey: repo,
        title: "Refunds",
        goal: "Original approved goal",
        acceptanceCriteria: "Check day 31",
        stage: "plan" as const,
        revision: 2,
        deviceWorktreePath: null,
        baseCommit: null,
        targetCommit: null,
        isWorktreeSnapshot: false,
        diffFingerprint: null,
        contextPaths: [],
        createdAt: "",
        updatedAt: "",
      };
      vi.spyOn(storage, "listAgentTasks")
        .mockResolvedValueOnce([task])
        .mockResolvedValue([{ ...task, revision: changed ? 3 : 2 }]);
      const range = { from: 10, to: 17 };
      const source = await snapshotDoc(session, repo, "new.md", "30 days", 2, range);
      const close = vi.fn();
      render(<DocTransfer source={source} close={close} />, { wrapper });
      fireEvent.click(screen.getByRole("button", { name: "Link to an existing task…" }));
      const select = await screen.findByRole("combobox");
      const confirm = screen.getByRole("button", { name: "Link source" });
      expect(confirm).toBeDisabled();
      fireEvent.change(select, { target: { value: "t1" } });
      expect(screen.getByText("Original approved goal")).toBeVisible();
      expect(screen.getByText("Check day 31")).toBeVisible();
      expect(screen.getByText("30 days")).toBeVisible();
      expect(screen.queryByText(/PRIVATE-APPENDIX/)).toBeNull();
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      if (changed) {
        await screen.findByRole("alert");
        expect(close).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        expect(links).toHaveBeenCalledWith({
          kind: "bind",
          id: "one",
          previous,
          source: { ...previous, path: "new.md", version: "1", revision: 2, line: 2, range },
        });
      }
      expect(links.mock.calls.filter(([change]) => change?.kind === "bind")).toHaveLength(changed ? 0 : 1);
      expect(JSON.stringify(links.mock.calls)).not.toMatch(/30 days|PRIVATE-APPENDIX|Original approved goal/);
      expect(save).not.toHaveBeenCalled();
      expect(bridge.forward).not.toHaveBeenCalled();
    },
  );
  it("checks the exact range on return and still opens legacy links", async () => {
    const { session } = await fixture();
    const disk = { version: "1", text: "🍎\nabc\nunused" };
    const old = { repo, folder: "vault", task: "t1", revision: 1, path: "new.md", version: "1", line: 2 };
    const source = {
      ...old,
      range: { from: 3, to: 6 },
      excerptDigest: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    };
    expect(await matchesTaskSource(old, disk)).toBe(true);
    expect(await matchesTaskSource(source, disk)).toBe(true);
    expect(await matchesTaskSource({ ...source, version: "2" }, disk)).toBe(false);
    expect(await matchesTaskSource({ ...source, range: { from: 3, to: 7 } }, disk)).toBe(false);
    vi.mocked(docs.read).mockResolvedValue(disk);
    await session.open(source.path, 2, false, undefined, source);
    expect(session.active?.jump?.range).toEqual(source.range);
    session.edit(session.active!, "draft");
    await expect(session.open(source.path, 2, false, undefined, source)).rejects.toThrow("sourceUnavailable");
  });
  it("restores only the explicitly linked project without forwarding the excerpt", async () => {
    const { session, links, source, bridge, client } = await fixture();
    const open = vi.fn().mockResolvedValue({ id: "restored", key: repo, name: "Shop", git: "ready" });
    client.setQueryData(codeReviewKeys.current, null);
    const library = {
      list: () =>
        Promise.resolve({
          groups: [],
          projects: [
            { id: "other", name: "Shop", reviewKey: "other", path: "/other", pinned: false },
            { id: "right", name: "Shop", reviewKey: repo, path: "/right", pinned: false },
          ],
        }),
      open,
    };
    links.mockResolvedValue({ projects: [[source.folder, repo]], sources: [] });
    const input = await snapshotDoc(session, "", source.path, "30 days");
    const close = vi.fn();
    const view = (current?: string) => (
      <QueryClientProvider client={client}>
        <DocsContext.Provider value={{ ...bridge, library, repo: current, project: current }}>
          <DocTransfer source={input} close={close} />
        </DocsContext.Provider>
      </QueryClientProvider>
    );
    const { rerender } = render(view());
    const restore = await screen.findByRole("button", { name: "Open Shop" });
    links.mockResolvedValueOnce({
      projects: [
        [source.folder, repo],
        [source.folder, "billing"],
      ],
      sources: [],
    });
    fireEvent.click(restore);
    await screen.findByRole("alert");
    expect(open).not.toHaveBeenCalled();
    expect(bridge.forward).not.toHaveBeenCalled();

    fireEvent.click(restore);
    await waitFor(() => expect(open).toHaveBeenCalledWith("right"));
    expect(bridge.forward).not.toHaveBeenCalled();
    rerender(view(repo));
    const button = await screen.findByRole("button", { name: "New Task" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() =>
      expect(bridge.forward).toHaveBeenCalledWith({
        kind: "task",
        source: { ...source, id: expect.any(String) as string, text: "30 days", selection: true },
      }),
    );
  });

  it("drops the handoff if the active project changes during the disk check", async () => {
    const { client, bridge, source } = await fixture();
    const close = vi.fn();
    const view = (current: string) => (
      <QueryClientProvider client={client}>
        <DocsContext.Provider value={{ ...bridge, repo: current }}>
          <DocTransfer source={source} close={close} />
        </DocsContext.Provider>
      </QueryClientProvider>
    );
    const { rerender } = render(view(repo));
    fireEvent.click(screen.getByRole("button", { name: "New Task" }));
    rerender(view("other"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled());
    expect(bridge.forward).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
  it("preserves edits, defaults to saving and retries only the failed local link", async () => {
    const { wrapper, source, save, links } = await fixture();
    let attempt = 0;
    links.mockImplementation((change) => {
      if (change?.kind === "bind" && !attempt++) return Promise.reject(new Error("access"));
      return Promise.resolve({ projects: [], sources: [] });
    });
    const created = vi.fn();
    render(
      <NewPipelineTaskSheet
        repoKey={repo}
        canPlan
        documentSource={source}
        onDismiss={vi.fn()}
        onCreate={created}
      />,
      { wrapper },
    );
    const goal = screen.getByDisplayValue("30 days");
    fireEvent.change(goal, { target: { value: "Reviewed goal" } });
    const form = goal.closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await screen.findByText(/Task saved/);
    expect(created).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(created).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledTimes(1);
    const task = save.mock.calls[0][0];
    expect(created).toHaveBeenCalledWith(task, false);
    expect(task).toMatchObject({
      title: "Refunds",
      goal: "Reviewed goal",
      acceptanceCriteria: "Day 31 rejected",
      contextPaths: [],
    });
    expect(JSON.stringify(task)).not.toMatch(/PRIVATE-APPENDIX|private-name|vault/);
    expect(links.mock.calls.filter(([change]) => change?.kind === "bind")).toHaveLength(2);
    expect(JSON.stringify(links.mock.calls)).not.toMatch(/PRIVATE-APPENDIX|Reviewed goal|30 days/);
  });

  it("cancels the task without creating a task or link", async () => {
    const { wrapper, source, save, links } = await fixture();
    const dismiss = vi.fn();
    render(
      <NewPipelineTaskSheet
        repoKey={repo}
        canPlan={false}
        documentSource={source}
        onDismiss={dismiss}
        onCreate={vi.fn()}
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(dismiss).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(links.mock.calls.some(([change]) => !!change)).toBe(false);
  });

  it("restricts suggestions to opt-in, cancels prior searches and revokes captured sources on unlink", async () => {
    const { wrapper, source, session } = await fixture();
    const search = vi
      .spyOn(docs, "search")
      .mockResolvedValue({ hits: [{ path: source.path }], partial: false });
    const view = renderHook(
      ({ q }) => ({ suggestions: useDocSuggestions(true, repo, q), links: useDocLinks() }),
      {
        initialProps: { q: "" },
        wrapper,
      },
    );
    expect(view.result.current.suggestions.groups).toHaveLength(0);
    expect(search).not.toHaveBeenCalled();
    view.rerender({ q: "docs/Refunds" });
    await waitFor(() =>
      expect(view.result.current.suggestions.groups[0]?.items[0].docPath).toBe(source.path),
    );
    const section = view.result.current.suggestions.groups[0].items[0].section;
    expect(section).toMatchObject({ line: 1, endLine: 2, text: "# Refunds\n30 days" });
    const attached = await snapshotDoc(session, repo, source.path, section);
    expect(attached.text).not.toContain("PRIVATE-APPENDIX");
    await expect(checkDocs(session, repo, [attached])).resolves.toBeUndefined();
    search.mockImplementation((_root, _request, term) =>
      term === null ? Promise.resolve(null) : new Promise(() => {}),
    );
    view.rerender({ q: "docs/退款" });
    await waitFor(() => expect(search.mock.calls.some((call) => call[2] === "退款")).toBe(true));
    const request = search.mock.calls.find((call) => call[2] === "退款" && call[3])![1];
    view.rerender({ q: "" });
    expect(search).toHaveBeenCalledWith(session.root, request, null, true);
    await act(() => view.result.current.links.update({ kind: "unlink", folder: source.folder, repo }));
    await expect(checkDocs(session, repo, [source])).rejects.toThrow("changed");
  });
});
