import { expect, it } from "vitest";
import { createHandoffInbox, matchesReviewWorktree, matchWorktree, mergeAttachments, recoverAttachments } from "./agent-handoff";
import type { AgentDraftAttachment } from "./agent-draft-attachments";

it("refuses a seventeenth handoff without evicting, and ignores old acknowledgements across resets", () => {
  const inbox = createHandoffInbox();
  const enqueue = () => inbox.enqueue({ source: "query-sql", prompt: "draft" });
  for (let i = 1; i <= 16; i++) expect(enqueue()).toMatchObject({ accepted: true, id: i, head: { id: 1 } });
  expect(enqueue()).toMatchObject({ accepted: false, id: 17, head: { id: 1 } });
  expect(inbox.isLatest(1)).toBe(false);
  expect(inbox.isLatest(17)).toBe(true);
  expect(inbox.consume(4)?.id).toBe(1);
  for (let i = 1; i < 16; i++) expect(inbox.consume(i)?.id).toBe(i + 1);
  inbox.reset();
  expect(inbox.isLatest(17)).toBe(false);
  expect(enqueue().head?.id).toBe(18);
  expect(inbox.consume(16)?.id).toBe(18);
  const direct = inbox.beginDispatch();
  expect(inbox.isLatest(direct)).toBe(true);
  expect(inbox.isLatest(18)).toBe(false);
  expect(inbox.consume(18)).toBeUndefined();
});

it("admits updates at capacity but rejects an overflowing attachment batch atomically", () => {
  const items: AgentDraftAttachment[] = Array.from({ length: 8 }, (_, i) => ({
    id: String(i), title: "item", kind: "browser_evidence", excerpt: "original",
    truncated: false, redactedCount: 0, meta: { capturedAt: "now" },
  }));
  const changed = { ...items[0], excerpt: "updated" };
  expect(mergeAttachments(items, [changed])).toEqual([changed, ...items.slice(1)]);
  expect(mergeAttachments(items, [changed, { ...changed, id: "extra" }])).toBeUndefined();
  expect(recoverAttachments(items, [changed, { ...changed, id: "extra" }])).toEqual([changed, ...items.slice(1), { ...changed, id: "extra" }]);
  expect(items[0].excerpt).toBe("original");
});

it("routes a nested source to the longest whole worktree path", () => {
  const trees = [{ path: "/tmp/project/nested" }, { path: "/tmp/project" }];
  expect(matchWorktree("/private/tmp/project/nested/src", trees)).toBe(trees[0].path);
  expect(matchWorktree("/tmp/project/nested2/src", trees)).toBe(trees[1].path);
  expect(matchWorktree("/tmp/project2/src", trees)).toBeNull();
});

it("accepts native session subdirectories without trusting a foreign or nested checkout", () => {
  const path = "/tmp/project";
  const trees = [{ path: "/tmp/project/fix" }];
  expect(matchesReviewWorktree("/private/tmp/project/src", path, trees)).toBe(true);
  expect(matchesReviewWorktree("/tmp/project/fix/src", path, trees)).toBe(false);
  expect(matchesReviewWorktree("/tmp/project/../other", path, trees)).toBe(false);
  expect(matchesReviewWorktree("/tmp/project2", path, trees)).toBe(false);
});
