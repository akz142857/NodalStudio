import { afterEach, expect, it, vi } from "vitest";
import { docs } from "../../platform/docs";
import { Session } from "./session";
import { checkSources, replaceTarget, prepareMessages } from "./sources";
import { retrieve, fitSources, sections, searchTerms } from "./retrieve";

const root = { id: "one", key: "private", path: "/private", git: null, name: null, watching: true };
const session = () => Object.assign(new Session(), { root });
const controller = () => new AbortController();
const source = {
  path: "notes.md",
  version: "v",
  revision: 0,
  text: "# 标题\n备注\n## 退款\n30天\n例外：过期不退\n## 退款\n7天",
};
afterEach(() => vi.restoreAllMocks());

it("keeps complete sections, duplicate headings, fences and UTF-16 offsets", () => {
  const original = { ...source, text: "📝\n" + source.text + "\n\x60\x60\x60md\n# not a heading\n\x60\x60\x60" };
  const rows = sections(original, ["退款"]);
  expect(rows.map((s) => s.line)).toEqual([4, 7]);
  expect(rows[0].text).toContain("例外");
  expect(rows[1].text).toContain("# not a heading");
  for (const row of rows) expect(original.text.slice(row.range.from, row.range.to)).toEqual(row.text);
  expect(searchTerms("查找 “退款” 或 “逾期”")).toEqual(["退款", "逾期"]);
  expect(searchTerms("退款期限是多少？")[0]).toBe("退款期限");
});

it("ranks both sides of a conflict ahead of secondary hits and merges filename and body matches", async () => {
  const s = session();
  vi.spyOn(docs, "search").mockResolvedValue({
    partial: false,
    hits: [{ path: "a/退款.md" }, { path: "b/退款.md" }, { path: "a/退款.md" }],
  });
  const reads = vi.spyOn(docs, "read").mockResolvedValue(source);
  const result = await retrieve(s, root, "退款", controller().signal);
  expect(result.matches.slice(0, 2).map((m) => m.path)).toEqual(["a/退款.md", "b/退款.md"]);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(result.partial).toBe(false);
  const changed = { ...result.matches[0], text: "altered" };
  await expect(checkSources(s, root, [changed])).rejects.toThrow("changed");
});

it("enforces eight reads, reports unavailable files and does not truncate omitted sources", async () => {
  vi.spyOn(docs, "search").mockResolvedValue({
    partial: false,
    hits: Array.from({ length: 20 }, (_, i) => ({ path: i + ".md" })),
  });
  const reads = vi.spyOn(docs, "read").mockRejectedValueOnce(new Error("missing")).mockResolvedValue(source);
  const results = await retrieve(session(), root, "退款", controller().signal);
  expect(reads).toHaveBeenCalledTimes(8);
  expect(results.missing).toEqual(["0.md"]);
  expect(results.partial).toBe(true);
  const big = { ...results.matches[0], text: '"'.repeat(15000) };
  const fit = fitSources("compose", "", [source], [big, ...results.matches]);
  expect(fit.included).toHaveLength(8);
  expect(fit.included[0]).toBe(source);
  expect(fit.skipped).toContain(big);
});

it("ignores responses after cancellation or directory change, even with identical names", async () => {
  const s = session();
  const search = vi.spyOn(docs, "search").mockResolvedValue({ partial: false, hits: [{ path: "README.md" }] });
  const reads = vi.spyOn(docs, "read");
  const abort = controller();
  const pending = retrieve(s, root, "policy", abort.signal);
  abort.abort();
  await expect(pending).rejects.toThrow("searchChanged");
  expect(search).toHaveBeenCalledWith(root, search.mock.calls[0][1], null, true);
  const moved = retrieve(s, root, "policy", controller().signal);
  s.root = { ...root, id: "two" };
  await expect(moved).rejects.toThrow("searchChanged");
  expect(reads).not.toHaveBeenCalled();
});

it("distinguishes no evidence from an incomplete scan", async () => {
  const mock = vi.spyOn(docs, "search").mockResolvedValue({ partial: false, hits: [] });
  expect(await retrieve(session(), root, "absent", controller().signal)).toMatchObject({ matches: [], partial: false });
  mock.mockResolvedValue({ partial: true, hits: [] });
  expect(await retrieve(session(), root, "absent", controller().signal)).toMatchObject({ matches: [], partial: true });
});

it("only sends and replaces the selected UTF-16 range", () => {
  const original = "📝private\nold\nsecret",
    from = original.indexOf("old");
  const target = { ...source, text: "old", selection: true, range: { from, to: from + 3 } };
  const payload = prepareMessages("update", "shorten", [], target)[1].content;
  expect(payload).not.toMatch(/private|secret/);
  expect(replaceTarget(original, target, "new")).toBe("📝private\nnew\nsecret");
  expect(() => replaceTarget(original.replace("old", "new"), target, "x")).toThrow("changed");
});
