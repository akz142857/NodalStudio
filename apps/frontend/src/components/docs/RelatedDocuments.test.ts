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
