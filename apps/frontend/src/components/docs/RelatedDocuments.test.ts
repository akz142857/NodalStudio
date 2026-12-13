import { cases, files } from "../../../../../Scripts/docs_qa_probe.mjs";
import { afterEach, expect, it, vi } from "vitest";
import { docs, type TaskSource } from "../../platform/docs";
import { Session } from "./session";
import { dismissSuggestion, relatedDocuments } from "./related";

const root = { id: "1", key: "docs", path: "/documents", name: null, git: null, watching: true };
const source: TaskSource = {
  repo: "Shop",
  folder: root.key,
  task: "1",
  revision: 1,
  path: "plans/approved.md",
  version: "old",
  line: 3,
};
const evidence = {
  repo: "Shop",
  task: "1",
  revision: 1,
  fingerprint: "hash",
  summary: "check",
  check: () => Promise.resolve(),
};
const search = (override: Partial<typeof evidence> = {}) =>
  relatedDocuments(
    Object.assign(new Session(), { root }),
    root,
    { ...evidence, ...override },
    "refund",
    new AbortController().signal,
  );
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it("prefers the exact task source, keeps one match per path and remembers only version-specific dismissals", async () => {
  vi.spyOn(docs, "links").mockResolvedValue({ projects: [[root.key, "Shop"]], sources: [source] });
  const path = "refund.md";
  vi.spyOn(docs, "search").mockResolvedValue({ hits: [{ path }, { path }], partial: false });
  let version = "one";
  vi.spyOn(docs, "read").mockImplementation((_, name) =>
    Promise.resolve(
      name === path
        ? { text: "# Refund\nDetails\n# Refund\nMore", version }
        : { text: "# Private\nhistory\n# Approved\nterm", version: source.version },
    ),
  );
  const first = await search();
  expect(first.items.map((item) => item.match.path)).toEqual([source.path, path]);
  expect(first.items[0].match.text).toBe("# Approved\nterm");
  expect(first.items[0].linked).toBe(true);
  dismissSuggestion(first.items[1].id);
  expect((await search()).items.map((item) => item.match.path)).toEqual([source.path]);
  expect(localStorage.getItem("nodalstudio:docs-dismissed-updates")).not.toMatch(/refund|Shop|hash/);
  expect((await search({ revision: 2 })).items.map((item) => item.match.path)).toEqual([path]);
  expect((await search({ fingerprint: "changed" })).items).toHaveLength(2);
  version = "two";
  expect((await search()).items).toHaveLength(2);
});
it("blocks another project's folder and outdated evidence before retrieval", async () => {
  vi.spyOn(docs, "links").mockResolvedValue({ projects: [[root.key, "Other"]], sources: [] });
  const lookup = vi.spyOn(docs, "search").mockResolvedValue(null);
  await expect(search()).rejects.toThrow("otherProject");
  await expect(search({ check: () => Promise.reject(new Error("changedEvidence")) })).rejects.toThrow(
    "changedEvidence",
  );
  expect(lookup).not.toHaveBeenCalled();
});

it("keeps a linked selection inside its reviewed range, even within one paragraph", async () => {
  const linked = {
    ...source,
    range: { from: 2, to: 5 },
    excerptDigest: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  };
  vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: [linked] });
  vi.spyOn(docs, "search").mockResolvedValue({ hits: [], partial: false });
  const read = vi.spyOn(docs, "read").mockResolvedValue({ version: source.version, text: "🍎abc PRIVATE" });
  expect((await search()).items[0].match.text).toBe("abc");
  read.mockResolvedValue({ version: source.version, text: "🍎xyz PRIVATE" });
  expect((await search()).items).toHaveLength(0);
});

it("ranks related documents on the bilingual QA fixture without leaking adjacent notes", async () => {
  vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: [] });
  vi.spyOn(docs, "search").mockImplementation((_, _id, term, byName) =>
    Promise.resolve({
      hits: Object.entries(files)
        .filter(([path, text]) => term && (byName ? path : text).toLowerCase().includes(term))
        .map(([path]) => ({ path })),
      partial: false,
    }),
  );
  vi.spyOn(docs, "read").mockImplementation((_, path) =>
    Promise.resolve({ version: "v", text: files[path] }),
  );
  const session = Object.assign(new Session(), { root });
  expect(cases).toHaveLength(50);
  for (const { question, paths } of cases) {
    const { items } = await relatedDocuments(session, root, evidence, question, new AbortController().signal);
    const top = items.slice(0, 5).map((item) => item.match.path);
    if (!paths.length) expect(top, question).toEqual([]);
    else expect(top, question).toEqual(expect.arrayContaining(paths));
    for (const item of items) expect(item.match.text, question).not.toContain("PRIVATE-EXCLUDED");
  }
});
