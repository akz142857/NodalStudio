import { describe, expect, it } from "vitest";
import { branchScopeKey, prReviewKey } from "./code-review-scope";
import { relocateLineComment, unknownReviewSource } from "./code-review-line-comments";

describe("review identity", () => {
  it("separates checkouts, branch names, targets, detached commits and PR versions", () => {
    const pr = { host: "GitHub.com", owner: "Acme", repo: "App", number: 9, baseSha: "b", headSha: "h" };
    const key = prReviewKey("project", pr);
    expect(prReviewKey("project", { ...pr, host: "github.com", owner: "acme", repo: "app" })).toBe(key);
    for (const patch of [{ host: "other" }, { owner: "other" }, { repo: "other" }, { number: 10 },
      { baseSha: "b2" }, { headSha: "h2" }]) expect(prReviewKey("project", { ...pr, ...patch })).not.toBe(key);
    const branch = (name: string | null, head = "abc", target = "main", project = "project") =>
      branchScopeKey(project, target, name, head);
    expect(branch("a")).toBe(branch("a", "def"));
    expect(new Set([branch("a"), branch("b"), branch("a", "abc", "prod"), branch(null),
      branch(null, "def"), branch("a", "abc", "main", "other"), key, "project"]).size).toBe(8);
  });

  it("only relocates to a unique matching line, including near the old line", () => {
    const anchor = { line: 2, lineText: "doWork()" };
    expect(relocateLineComment(anchor, ["before", "", "doWork()"]).line).toBe(3);
    expect(relocateLineComment(anchor, ["doWork()", "", "", "doWork()"]).status).toBe("stale");
    expect(relocateLineComment(anchor, ["", "doWork()", "", "doWork()"]).status).toBe("stale");
    expect(relocateLineComment({ line: 2 }, ["a", "b"]).status).toBe("stale");
  });

  it("flags the shared local/PR namespace in older readers", () => {
    expect(unknownReviewSource({})).toBe(true);
    expect(unknownReviewSource({ scope: "worktree" })).toBe(true);
    expect(unknownReviewSource({ scope: "worktree", scopeVersion: 2 })).toBe(false);
    expect(unknownReviewSource({ scope: "file_bookmark" })).toBe(false);
  });
});
