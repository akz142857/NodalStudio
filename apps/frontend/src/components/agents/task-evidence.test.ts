import { describe, expect, it } from "vitest";
import { reportSnapshot } from "../../test/schema-report-fixture";
import { capturedComparison, schemaEvidenceStatus, taskGoalPrompt } from "./task-evidence";

const before = { ...reportSnapshot, id: "before", fingerprint: "fp-1" };
const after = { ...reportSnapshot, id: "after", fingerprint: "fp-2" };
const change = { beforeSnapshotId: before.id, afterSnapshotId: after.id };
const checkout = { headCommit: "b-head", fingerprint: "b-diff", dirtyFiles: ["migration.sql"] };

it("keeps a distinct task title but omits a title derived from the first line of the goal", () => {
  const task = { title: "Check ledger", goal: "Check ledger\nCompare the latest schema", acceptanceCriteria: "No drift" };
  expect(taskGoalPrompt(task)).toBe("Check ledger\nCompare the latest schema\n\nAcceptance criteria:\nNo drift");
  expect(taskGoalPrompt({ ...task, title: "Ledger migration" })).toContain("Ledger migration\n\nCheck ledger");
});

describe("task schema evidence", () => {
  it("requires two identifiable captures from the same source and database", () => {
    expect(capturedComparison(change, before, undefined)).toBeNull();
    expect(capturedComparison(change, before, before)).toBeNull();
    expect(capturedComparison(change, { ...before, capturedAt: "2100-01-01" }, after)).toBeNull();
    expect(capturedComparison(change, before, { ...after, sourceId: "unrelated" })).toBeNull();
    expect(capturedComparison(change, before, { ...after, database: { ...after.database, name: "renamed" } })).toBeNull();
    expect(capturedComparison(change, before, after)?.afterId).toBe(after.id);
    expect(schemaEvidenceStatus(null, checkout, before, after)).toBe("pending");
  });

  it("invalidates the attached pair on checkout drift, snapshot deletion, replacement, or a new selection", () => {
    const comparison = { ...capturedComparison(change, before, after)!, headCommit: checkout.headCommit, diffFingerprint: checkout.fingerprint };
    expect(schemaEvidenceStatus(comparison, checkout, before, after)).toBe("attached");
    expect(schemaEvidenceStatus({ ...comparison, beforeId: after.id, beforeFingerprint: after.fingerprint }, checkout, after, after))
      .toBe("review");
    expect(schemaEvidenceStatus(comparison, checkout, before, { ...after, database: { ...after.database, name: "other" } }))
      .toBe("review");
    expect(schemaEvidenceStatus(comparison, { ...checkout, fingerprint: "different" }, before, after)).toBe("review");
    expect(schemaEvidenceStatus(comparison, { ...checkout, headCommit: "main" }, before, after)).toBe("review");
    expect(schemaEvidenceStatus(comparison, checkout, undefined, after)).toBe("review");
    expect(schemaEvidenceStatus(comparison, checkout, before, { ...after, fingerprint: "replacement" })).toBe("review");
    expect(schemaEvidenceStatus({ ...comparison, selectionChanged: true }, checkout, before, after)).toBe("review");
  });
});
