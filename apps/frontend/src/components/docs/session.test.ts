import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { docs, type Root, type DocumentText } from "../../platform/docs";
import { togglePinTab, createTabGroup, toggleGroupCollapsed, visualTabOrder } from "../code-view/code-review-tabs";
import { snapshotDoc, checkDocs, taskFields } from "./handoff";
import { loadDocsExpanded, saveDocsExpanded, Session, topLevelPaths } from "./session";
import { capture, prepareMessages } from "./sources";
import { citations, localPath, relativeLink, wikiLinks, matchesWiki } from "./links";

function deferred() {
  let resolve!: (value: DocumentText) => void;
  const promise = new Promise<DocumentText>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const root: Root = { key: "local", path: "/local", id: "one", git: null, watching: true, name: null };
let disk: DocumentText;
let session: Session;
beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("nodalstudio:docs-last", root.key);
  disk = { text: "初稿", version: "1" };
  vi.spyOn(docs, "folders").mockResolvedValue([root]);
  vi.spyOn(docs, "open").mockResolvedValue(root);
  vi.spyOn(docs, "revision").mockResolvedValue(1);
  vi.spyOn(docs, "drafts").mockResolvedValue([]);
  vi.spyOn(docs, "backup").mockResolvedValue();
  vi.spyOn(docs, "read").mockImplementation(() => Promise.resolve({ ...disk }));
  vi.spyOn(docs, "save").mockImplementation((_root, _path, text, version) => {
    if (disk.version !== version) return Promise.reject(new Error("conflict"));
    disk = { text, version: String(Number(version) + 1) };
    return Promise.resolve(disk);
  });
  session = new Session();
  await session.init();
  await session.open("PRD.md");
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});
describe("Docs lifecycle", () => {
  it("rejects invalid preview paths and ignores them when restoring expanded folders", async () => {
    const invalid = [
      "../secret.ts", ".git/config", "/tmp/file", "folder//file", "folder/NUL.txt",
      ".notes/./test.md", ".notes/.GiT/config", ".nodal-doc-copy-tmp/x.md", "a/.NODAL-DOC-tmp.md",
    ];
    for (const path of invalid) await expect(session.open(path)).rejects.toThrow("invalid");
    expect(session.active?.path).toBe("PRD.md");
    localStorage.setItem("nodalstudio:docs:local:expanded", JSON.stringify(["资料", ...invalid]));
    expect(loadDocsExpanded("local")).toEqual(["资料"]);
    localStorage.setItem(session.key, JSON.stringify({ tabs: invalid.map((path) => ({ path })) }));
    vi.mocked(docs.drafts).mockResolvedValue(invalid.map((path) => ({ path, ...disk })));
    const restored = new Session();
    await restored.init();
    expect(restored.tabs).toEqual([]);
  });

  it("reads, saves and restores hidden tabs and expanded folders, including a nested draft", async () => {
    const path = ".notes/.drafts/readme.md";
    await session.open(".hidden.md");
    const tab = (await session.open(path))!;
    expect(tab.text).toBe(disk.text);
    session.edit(tab, "revised");
    await session.save(tab);
    expect(docs.save).toHaveBeenCalledWith(root, path, "revised", "1");
    saveDocsExpanded(root.key, [".notes", ".notes/.drafts"]);
    expect(loadDocsExpanded(root.key)).toEqual([".notes", ".notes/.drafts"]);
    vi.mocked(docs.read).mockClear();
    vi.mocked(docs.drafts).mockResolvedValue([{ path, text: "unsaved draft", version: "2" }]);
    const restored = new Session();
    await restored.init();
    expect(docs.read).toHaveBeenCalledWith(root, ".hidden.md");
    expect(docs.read).toHaveBeenCalledWith(root, path);
    expect(restored.active).toMatchObject({ path, dirty: true, text: "unsaved draft", conflict: disk });
  });

  it("removes only descendants of selected folders even if they occur on earlier pages", () => {
    const siblings = Array.from({ length: 150 }, (_, index) => String(index).padStart(3, "0") + ".md");
    expect(topLevelPaths(["abc/guide.md", ...siblings, "abc", "abc2/guide.md", "abc"])).toEqual([
      "abc", ...siblings, "abc2/guide.md",
    ]);
  });

  it("loads the actual content and version when renaming a read-only preview into a document", async () => {
    vi.spyOn(docs, "move").mockResolvedValue();
    const tab = (await session.open("notes.ts"))!;
    session.edit(tab, "ignored");
    expect(tab.dirty).toBe(false);
    expect(docs.backup).not.toHaveBeenCalled();
    disk = { text: "original", version: "7" };
    await session.manage("notes.ts", "notes.md");
    expect(session.active).toMatchObject({ path: "notes.md", preview: true, ...disk });
    session.edit(tab, "updated");
    await session.save(tab);
    expect(disk).toEqual({ text: "updated", version: "8" });
  });

  it("never offers an empty editor after a binary file is renamed to markdown", async () => {
    vi.spyOn(docs, "move").mockResolvedValue();
    await session.open("notes.bin");
    vi.mocked(docs.read).mockRejectedValueOnce("encoding");
    await session.manage("notes.bin", "notes.md");
    expect(session.tabs.map((tab) => tab.path)).toEqual(["PRD.md"]);
    expect(session.tabState.tabs).toEqual(["PRD.md"]);
    expect(session.error).toBe("encoding");
    expect(docs.save).not.toHaveBeenCalled();
  });

  it("previews saved documents on open and restore, keeping manual edits in the current tab", async () => {
    const tab = session.active!;
    expect(tab.preview).toBe(true);
    session.togglePreview(tab);
    expect((await session.open("notes.txt", undefined, true))?.preview).toBe(true);
    expect((await session.open("PRD.md"))?.preview).toBe(false);
    const next = new Session();
    await next.init();
    expect(next.active).toMatchObject({ path: "PRD.md", preview: true });
    vi.mocked(docs.read).mockResolvedValueOnce({ text: "", version: "new" });
    expect((await next.open("empty.md"))?.preview).toBe(false);
  });

  it("expands the next tab's collapsed group after closing the active file", async () => {
    const grouped = await session.open("grouped.md");
    session.updateTabs((state) => createTabGroup(state, "资料", "blue", ["grouped.md"]).nextState);
    const active = await session.open("active.md");
    session.updateTabs((state) => toggleGroupCollapsed(state, state.groups[0].id));
    expect(session.tabState.groups[0].collapsed).toBe(true);
    await session.close(active!);
    expect(session.active).toBe(grouped);
    expect(session.tabState.groups[0].collapsed).toBe(false);
  });
  it("restores pins and groups by path after renaming a directory and prunes closed tabs", async () => {
    vi.spyOn(docs, "move").mockResolvedValue();
    await session.open("a/pinned.md", undefined, true);
    session.updateTabs((state) => togglePinTab(state, "a/pinned.md"));
    await session.open("a/member.md", undefined, true);
    session.updateTabs((state) => createTabGroup(state, "资料", "blue", ["a/member.md"]).nextState);
    await session.manage("a", "b");
    const other = new Session();
    await other.init();
    expect(other.tabState.pinned).toEqual(["b/pinned.md"]);
    expect(visualTabOrder(other.tabState)[0]).toBe("b/pinned.md");
    expect(other.tabState.groups[0].name).toBe("资料");
    expect(other.tabState.tabGroupByPath["b/member.md"]).toBe(other.tabState.groups[0].id);
    await other.closeTabs([...other.tabs]);
    expect(other.tabState.groups).toEqual([]);
    expect(other.tabState.pinned).toEqual([]);
  });
  it("reuses only a clean temporary tab and keeps it as soon as it is edited", async () => {
    const first = await session.open("first.md", undefined, true);
    const next = await session.open("second.md", undefined, true);
    expect(session.tabs).not.toContain(first);
    expect(session.temporary).toBe(next);
    session.edit(next!, "draft");
    expect(session.temporary).toBeUndefined();
    const third = await session.open("third.md", undefined, true);
    session.keep(third!);
    await session.open("fourth.md", undefined, true);
    expect(session.tabs.map((item) => item.path)).toEqual(["PRD.md", "second.md", "third.md", "fourth.md"]);
    await session.flush();
  });

  it("does not close any tab when one save conflicts, and never discards the draft", async () => {
    const first = session.active!;
    const dirty = (await session.open("draft.md"))!;
    session.edit(dirty, "local");
    vi.mocked(docs.save).mockRejectedValue("conflict");
    const last = (await session.open("last.md"))!;
    await expect(session.closeTabs(session.tabs)).rejects.toThrow("pending");
    expect(session.tabs).toEqual([first, dirty, last]);
    expect(session.active).toBe(dirty);
    expect(dirty.text).toBe("local");
    expect(dirty.conflict).toBeDefined();
    expect(docs.backup).not.toHaveBeenCalledWith(root, dirty.path, null, expect.anything());
  });

  it("keeps an edit made to a different tab while a batch save is pending", async () => {
    const first = session.active!;
    const second = (await session.open("second.md"))!;
    const pending = deferred();
    vi.mocked(docs.save).mockReturnValueOnce(pending.promise);
    session.edit(second, "draft");
    const closing = session.closeTabs([first, second]);
    await vi.waitFor(() => expect(docs.save).toHaveBeenCalled());
    session.edit(first, "later input");
    pending.resolve({ text: "draft", version: "2" });
    await expect(closing).rejects.toThrow("pending");
    expect(session.tabs).toEqual([first, second]);
    expect(first.dirty).toBe(true);
    await session.flush();
  });

  it("restores tabs, explicit width and preview position independently for each project", async () => {
    const first = session.active!;
    first.previewScroll = 271;
    session.setContentWidth(first, 900);
    expect(first.preview).toBe(true);
    const other = { ...root, id: "other", key: "other", path: "/other" };
    vi.mocked(docs.open).mockResolvedValueOnce(other).mockResolvedValueOnce(root);
    await session.switchRoot(other.key);
    expect(session.tabs).toHaveLength(0);
    await session.open("PRD.md");
    expect(session.active?.contentWidth).toBeUndefined();
    await session.switchRoot(root.key);
    expect(session.active).toMatchObject({ path: "PRD.md", preview: true, previewScroll: 271, contentWidth: 900 });
    expect(session.folders.map((f) => f.key)).toEqual(["local", "other"]);
    session.projects.edit({ kind: "create", name: "产品" });
    const groupId = session.projects.groups[0].id;
    session.projects.edit({ kind: "move", projectId: other.key, groupId });
    session.projects.update(other.key, { pinned: true });
    const next = new Session();
    expect(next.projects.list([other])[0]).toMatchObject({ pinned: true, groupId });
    await session.removeProject(other.key);
    expect(new Session().projects.visible(other.key)).toBe(false);
    expect(session.root).toBe(root);
  });
  it("makes the folder available without activating each restored tab", async () => {
    await session.open("second.md");
    await session.open("PRD.md");
    const next = new Session();
    const states: (string | undefined)[] = [];
    next.subscribe(() => {
      if (next.root) states.push(next.active?.path);
    });
    const restored = next.init();
    expect(next.init()).toBe(restored);
    await restored;
    expect(states).toEqual([undefined, "PRD.md"]);
    expect(next.tabs.map((t) => t.path)).toEqual(["PRD.md", "second.md"]);
  });

  it("keeps the search selection made while an earlier tab is restoring", async () => {
    await session.open("chosen.md");
    const pending = deferred();
    vi.mocked(docs.read).mockReturnValueOnce(pending.promise);
    const next = new Session();
    const restoring = next.init();
    await vi.waitFor(() => expect(docs.read).toHaveBeenCalledTimes(3));
    await next.open("chosen.md", 7);
    pending.resolve(disk);
    await restoring;
    expect(next.active).toMatchObject({ path: "chosen.md", jump: { line: 7 }, preview: false });
    const firstJump = next.active?.jump;
    await next.open("chosen.md", 7);
    expect(next.active?.jump).not.toBe(firstJump);
    next.togglePreview(next.active!);
    expect(next.active?.jump).toBeUndefined();
  });

  it("keeps newer input dirty across a slow save, then writes against the new version", async () => {
    const tab = session.active!;
    const first = deferred();
    vi.mocked(docs.save).mockReturnValueOnce(first.promise);
    session.edit(tab, "first");
    const pending = session.save(tab);
    await vi.waitFor(() => expect(docs.save).toHaveBeenCalledTimes(1));
    session.edit(tab, "second");
    disk = { text: "first", version: "2" };
    first.resolve(disk);
    await pending;
    expect(tab.dirty).toBe(true);
    expect(await session.flush()).toBe(true);
    expect(docs.save).toHaveBeenLastCalledWith(root, "PRD.md", "second", "2");
    expect(disk.text).toBe("second");
    expect(docs.backup).toHaveBeenLastCalledWith(root, "PRD.md", null, "3");
  });
  it("keeps the local draft and refuses folder changes after external edits", async () => {
    const tab = session.active!;
    session.edit(tab, "local");
    disk = { text: "external", version: "other" };
    await session.poll(true);
    expect(tab.conflict).toEqual(disk);
    await expect(session.switchRoot("other")).rejects.toThrow("pending");
    expect(docs.open).toHaveBeenCalledTimes(1);
    expect(docs.save).not.toHaveBeenCalled();
    expect(tab.text).toBe("local");
    await session.resolve(tab, false);
    expect(tab.text).toBe("external");
  });
  it("does not silently restore a file deleted on disk", async () => {
    const tab = session.active!;
    session.edit(tab, "recover me");
    vi.mocked(docs.read).mockRejectedValue("missing");
    vi.mocked(docs.save).mockRejectedValue("conflict");
    await session.poll(true);
    expect(tab.error).toBe("missing");
    await expect(session.close(tab)).rejects.toThrow("pending");
    expect(session.active?.text).toBe("recover me");
    await session.close(tab, true);
    expect(session.tabs).toHaveLength(0);
  });
  it("resumes a pending autosave after a transient read without a second watcher event", async () => {
    vi.useFakeTimers();
    try {
      const tab = session.active!;
      vi.mocked(docs.read).mockRejectedValueOnce("access");
      await session.poll(true);
      expect(tab.error).toBe("access");
      session.edit(tab, "kept");
      await vi.advanceTimersByTimeAsync(800);
      expect(docs.save).not.toHaveBeenCalled();
      await session.poll();
      expect(tab.error).toBeUndefined();
      await vi.advanceTimersByTimeAsync(650);
      expect(docs.save).toHaveBeenCalledExactlyOnceWith(root, "PRD.md", "kept", "1");
      expect(tab.dirty).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("does not automatically write after a read error if the file changed", async () => {
    const tab = session.active!;
    vi.mocked(docs.read).mockRejectedValueOnce("encoding");
    await session.poll(true);
    session.edit(tab, "kept");
    disk = { text: "new disk", version: "2" };
    await session.poll();
    expect(tab).toMatchObject({ dirty: true, error: "conflict", conflict: disk, text: "kept" });
    expect(await session.flush()).toBe(false);
    expect(docs.save).not.toHaveBeenCalled();
  });

  it("records completed moves and persists the layout even when a later move fails", async () => {
    const paths = ["PRD.md", "b.md", "c.md"];
    const move = vi.spyOn(docs, "move").mockResolvedValueOnce().mockRejectedValueOnce("exists");
    const before = session.refresh;
    await expect(session.manageBatch(paths.map(path => ({ path, target: "out/" + path })))).rejects.toMatchObject({
      completed: ["PRD.md"], failed: "b.md", pending: ["c.md"], message: "exists",
    });
    expect(session.refresh).toBeGreaterThan(before);
    expect(move).toHaveBeenCalledTimes(2);
    expect((JSON.parse(localStorage.getItem(session.key)!) as { active: string }).active).toBe("out/PRD.md");
    expect(session.busy).toBe(false);
  });

  it("reports unfinished copies and trash without replaying previous successes", async () => {
    const paths = ["a.md", "b.md", "c.md"];
    const partial = { completed: ["a.md"], failed: "b.md", pending: ["c.md"] };
    const copy = vi.spyOn(docs, "copyEntry").mockResolvedValueOnce("out/a.md").mockRejectedValueOnce("access");
    await expect(session.copyEntries(paths, "out")).rejects.toMatchObject(partial);
    expect(copy).toHaveBeenCalledTimes(2);
    const trash = vi.spyOn(docs, "trash").mockResolvedValueOnce().mockRejectedValueOnce("trash");
    await expect(session.manageBatch(paths.map(path => ({ path })))).rejects.toMatchObject(partial);
    expect(trash).toHaveBeenCalledTimes(2);
  });

  it("retains recovery instructions across a stale watcher read and later disk changes", async () => {
    const tab = session.active!;
    const delayed = deferred();
    vi.mocked(docs.read).mockClear().mockReturnValueOnce(delayed.promise);
    const pending = session.poll(true);
    await vi.waitFor(() => expect(docs.read).toHaveBeenCalledTimes(1));
    session.edit(tab, "local");
    disk = { text: "local", version: "installed" };
    vi.mocked(docs.save).mockRejectedValueOnce("displaced");
    await session.save(tab);
    delayed.resolve({ text: "old", version: "stale" });
    await pending;
    expect(tab).toMatchObject({ error: "displaced", dirty: true, conflict: disk });
    vi.mocked(docs.read).mockRejectedValueOnce("missing");
    await session.poll(true);
    expect(tab.error).toBe("displaced");
    expect(tab.conflict).toBeUndefined();
    disk = { text: "third writer", version: "newer" };
    await session.poll(true);
    expect(tab).toMatchObject({ error: "displaced", text: "local", dirty: true, conflict: disk });
    expect(await session.flush()).toBe(false);
    await session.resolve(tab, false);
    expect(tab).toMatchObject({ dirty: false, ...disk });
    expect(tab.error).toBeUndefined();
    expect(docs.save).toHaveBeenCalledTimes(1);
  });
  it("offers recovered text for review without auto-writing it", async () => {
    vi.mocked(docs.drafts).mockResolvedValue([{ path: "PRD.md", version: "1", text: "unsaved" }]);
    const next = new Session();
    await next.init();
    expect(next.active).toMatchObject({ dirty: true, error: "recover", text: "unsaved", conflict: disk });
    expect(await next.flush()).toBe(false);
    expect(docs.save).not.toHaveBeenCalled();
  });
  it("keeps a width override across close and rename, then drops it on reset", async () => {
    vi.spyOn(docs, "move").mockResolvedValue();
    const file = session.active!;
    session.setContentWidth(file, 700);
    await session.close(file);
    await session.manage("PRD.md", "renamed.md");
    const restored = await session.open("renamed.md");
    expect(restored?.contentWidth).toBe(700);
    session.setContentWidth(restored!);
    await session.close(restored!);
    expect((await session.open("renamed.md"))?.contentWidth).toBeUndefined();
  });
  it("renames open descendants but leaves same-prefix siblings alone", async () => {
    vi.spyOn(docs, "move").mockResolvedValue();
    await session.open("abc/demo.md");
    await session.open("a/demo.md");
    await session.manage("a", "z");
    expect(session.tabs.map((t) => t.path)).toEqual(["PRD.md", "abc/demo.md", "z/demo.md"]);
  });
  it("does not keep stale temporary tabs after rapid single clicks", async () => {
    const read = deferred();
    vi.mocked(docs.read).mockReturnValueOnce(read.promise);
    const slow = session.open("slow.md", undefined, true);
    const latest = await session.open("latest.md", undefined, true);
    read.resolve(disk);
    await slow;
    expect(session.tabs.map((t) => t.path)).toEqual(["PRD.md", "latest.md"]);
    expect(session.temporary).toBe(latest);
  });
  it("never steals selection back when an older read resolves last", async () => {
    const read = deferred();
    vi.mocked(docs.read).mockReturnValueOnce(read.promise);
    const slow = session.open("first.md");
    await session.open("second.md");
    read.resolve(disk);
    await slow;
    expect(session.active?.path).toBe("second.md");
  });
  it("does not apply a late file read to another folder", async () => {
    const late = deferred();
    vi.mocked(docs.read).mockReturnValueOnce(late.promise);
    const pending = session.open("slow.md");
    vi.mocked(docs.open).mockResolvedValueOnce({ ...root, id: "two", key: "two" });
    await session.switchRoot("two");
    late.resolve(disk);
    await pending;
    expect(session.tabs).toHaveLength(0);
  });
});
describe("Docs references and Agent scope", () => {
  it("preserves fenced syntax and resolves relative Unicode links without escaping the root", () => {
    const code = "~~~\n[[ignore]]\n~~~";
    expect(wikiLinks(code + "\n[[订单#退款|说明]]")).toBe(
      code + "\n[说明](wiki:" + encodeURIComponent("订单#退款") + ")",
    );
    expect(matchesWiki("资料/渠道.md", "渠道")).toBe(true);
    const relative = relativeLink("需求/PRD.md", "资料/费用 (旧).md");
    expect(localPath("需求/PRD.md", relative)).toBe("资料/费用 (旧).md");
    for (const unsafe of ["../x", "%2e%2e/x", "/x", "file:///x", "https://test", "%ZZ"])
      expect(localPath("a.md", unsafe)).toBeUndefined();
    expect(citations("[S1] [S2]", ["a.md"], "out/f.md")).toBe("[a.md](../a.md) [S2]");
  });
  it("only includes the exact selection and never adds the root or another open document", async () => {
    await session.open("private.md");
    const sources = await capture(session, ["PRD.md"], "selected");
    const messages = prepareMessages("ask", "Compare", sources);
    expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(messages[1].content).toContain("selected");
    expect(messages[1].content).not.toMatch(/初稿|private|\/local/);
    await expect(capture(session, Array<string>(9).fill("a.md"))).rejects.toThrow("limit");
  });
});

describe("Docs handoff", () => {
  it("never widens a blank selection or follows a namesake in another project", async () => {
    await expect(snapshotDoc(session, "shop", "PRD.md", " ")).rejects.toThrow("invalid");
    await expect(snapshotDoc(session, "shop", "PRD.pdf")).rejects.toThrow("invalid");
    const source = await snapshotDoc(session, "shop", "PRD.md", "稿", 1);
    expect(source.text).toBe("稿");
    await expect(checkDocs(session, "store", [source])).rejects.toThrow("changed");
    session.root = { ...root, id: "two", key: "other" };
    await expect(checkDocs(session, "shop", [source])).rejects.toThrow("changed");
  });

  it("rechecks in-memory revisions and directory identity across an asynchronous read", async () => {
    const source = await snapshotDoc(session, "shop", "PRD.md");
    const pending = deferred();
    vi.mocked(docs.read).mockReturnValueOnce(pending.promise);
    const check = checkDocs(session, "shop", [source]);
    session.active!.revision++;
    pending.resolve(disk);
    await expect(check).rejects.toThrow("changed");
    const next = await snapshotDoc(session, "shop", "PRD.md");
    disk.version = "external";
    await expect(checkDocs(session, "shop", [next])).rejects.toThrow("changed");
  });

  it("extracts explicit acceptance criteria without importing checklists or appendices", () => {
    expect(
      taskFields({
        text: "# 会员退款\n30 天\n## 验收标准\n- [ ] 第 30 天允许\n- 第 31 天拒绝\n## 附录\n内部资料\n- [ ] 私人备注",
      }),
    ).toEqual({ title: "会员退款", goal: "30 天", criteria: "第 30 天允许\n第 31 天拒绝" });
    expect(
      taskFields({
        text: "## Appendix: PRIVATE\n### Details\nSECRET\n### Acceptance criteria\n- PRIVATE\n## Goal\nPublic\n## 验收条件\n- OK",
      }),
    ).toEqual({ title: "Goal", goal: "Public", criteria: "OK" });
    expect(taskFields({ text: "# Title\n## Appendix\nConfidential" }).goal).toBe("");
    expect(taskFields({ text: "# Title\n" + "x".repeat(301) })).toEqual({ title: "Title", goal: "", criteria: "" });
  });
});

it("keeps a reading position per folder after the last tab closes and follows moves", async () => {
  session.active!.previewScroll = 124;
  await session.close(session.active!);
  const restored = new Session();
  await restored.init();
  expect(restored.active).toBeUndefined();
  expect(restored.recent?.path).toBe("PRD.md");
  vi.spyOn(docs, "move").mockResolvedValue();
  await restored.manage("PRD.md", "new.md");
  expect(restored.recent?.path).toBe("new.md");
  expect(await restored.open("new.md")).toMatchObject({ previewScroll: 124 });
  vi.spyOn(docs, "trash").mockResolvedValue();
  await restored.manage("new.md");
  expect(restored.recent).toBeUndefined();
});
