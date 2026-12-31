/// <reference types="node" />
import { webcrypto } from "node:crypto";
import { checkoutStamp, evidenceTaskBinding } from "../../agents/task-evidence";
import type { AgentTaskRecord } from "../../code-view/agents/agent-types";
import { shareableModel, verifiedMigration } from "../publication-evidence";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangeReviewWorkspace } from "../../../platform/change-review-types";
import type { NodalStudioPlatform, SchemaChangeSet } from "../../../platform";
import { reportSnapshot as after } from "../../../test/schema-report-fixture";
import { prepareEvidence, unavailableReason } from "../migration-evidence";

const before = { ...after, id: "first", capturedAt: "2026-10-12T08:00:00Z" };
const zero = { high: 0, medium: 0, low: 0, informational: 0 };
const comparison: SchemaChangeSet = {
  beforeSnapshotId: before.id, afterSnapshotId: after.id, id: "diff", createdAt: after.capturedAt,
  operations: [], riskSummary: zero,
};
function round(completed: boolean): ChangeReviewWorkspace {
  return {
    sourceId: after.sourceId, initialized: true, identityChanged: false, roundId: "round", revision: "rev",
    coverage: "observedMetadataOnly", blockedCoverage: false, completed,
    baseline: completed ? after.id : before.id, baselineAt: completed ? after.capturedAt : before.capturedAt,
    target: after.id, targetAt: after.capturedAt, items: [], events: [], nextCursor: null,
    impactCount: 0, structureCount: 0, pendingCount: 0, total: 0, structureRiskSummary: zero,
    completedComparison: completed ? {
      beforeSnapshotId: before.id, afterSnapshotId: after.id, beforeAt: before.capturedAt,
      afterAt: after.capturedAt, structureRiskSummary: zero,
    } : null,
  };
}

// Finite model. Each bit injects one independent fault into an otherwise
// exportable draft or completed round. Only an all-clear mask may be eligible.
describe("review evidence eligibility", () => {
  it.each([false, true])("checks every combination of 14 faults (completed=%s)", completed => {
    const faults: ((r: ChangeReviewWorkspace) => void)[] = [
      r => { r.initialized = false; },
      r => { r.identityChanged = true; },
      r => { r.coverage = "captureFailed"; },
      r => { r.blockedCoverage = true; },
      r => { r.sourceId = "elsewhere"; },
      r => { r.target = "stale"; },
      r => { r.roundId = null; },
      r => { r.revision = ""; },
      r => { if (r.completedComparison) r.completedComparison.beforeSnapshotId = after.id; else r.baseline = after.id; },
      r => { if (r.completedComparison) r.completedComparison.afterSnapshotId = before.id; else r.baseline = null; },
      r => { if (r.completedComparison) r.completedComparison.structureRiskSummary = { ...zero, high: -1 }; else r.structureRiskSummary = undefined; },
      r => { if (r.completedComparison) r.pendingCount = 1; else r.structureCount = 1; },
      r => { if (r.completedComparison) r.baseline = before.id; else r.baselineAt = null; },
      r => { r.blockedCoverage = undefined; },
    ];
    const accepted: number[] = [];
    for (let mask = 0; mask < 1 << faults.length; mask++) {
      const data = round(completed);
      faults.forEach((apply, bit) => { if (mask & (1 << bit)) apply(data); });
      if (!unavailableReason({ kind: "review", data, snapshot: after,
        sourceId: after.sourceId, platform: {} as NodalStudioPlatform })) accepted.push(mask);
    }
    expect({ count: accepted.length, first: accepted.slice(0, 4) }).toEqual({ count: 1, first: [0] });
  });

  it.each([false, true])("checks retention and fresh coverage at each boundary (completed=%s)", async completed => {
    // Enumerate every stage where the source can fail. The initial case with
    // no mutation is the control. No clipboard or task writes are simulated.
    for (const change of ["none", "pruned", "captureFailed", "differentPair", "changedSource", "revision", "wrongTime"]) {
      for (const at of [0, 1, 2]) {
        let phase = 0;
        const data = round(completed);
        const mutated = (kind: string) => change === kind && phase >= at;
        const platform = {
          getChangeReview: () => Promise.resolve({
            ...data, ...(mutated("captureFailed") && { coverage: "captureFailed", blockedCoverage: true }),
            ...(mutated("revision") && { revision: "next" }),
          }),
          getSnapshot: (id: string) => {
            if (mutated("pruned") && id === before.id) return Promise.reject(new Error("removed"));
            return Promise.resolve({
              ...(id === before.id ? before : after), ...(mutated("changedSource") && { sourceId: "new" }),
              ...(mutated("wrongTime") && { capturedAt: "1999-01-01T00:00:00Z" }),
            });
          },
          compareSnapshots: () => {
            phase = Math.max(phase, 1);
            return Promise.resolve(mutated("differentPair") ? { ...comparison, beforeSnapshotId: after.id } : comparison);
          },
        } as unknown as NodalStudioPlatform;
        let canExport = false;
        try {
          const prepared = await prepareEvidence({ kind: "review", sourceId: after.sourceId, snapshot: after, data, platform });
          phase = 2;
          await prepared.validate();
          canExport = true;
        } catch { /* A blocked preview or write is the expected outcome. */ }
        expect(canExport, JSON.stringify({ change, at })).toBe(change === "none");
      }
    }
  });
});

function task(): AgentTaskRecord {
  return {
    id: "work", repoKey: "checkout", title: "Review", goal: "Review", acceptanceCriteria: "", stage: "test", revision: 1,
    deviceWorktreePath: "/tmp/device/worktree", targetCommit: "head", baseCommit: "base",
    isWorktreeSnapshot: true, diffFingerprint: "local-diff", contextPaths: [], createdAt: before.capturedAt, updatedAt: after.capturedAt,
    externalRef: { provider: "github", kind: "pr", host: "github.test", owner: "org", repo: "project", repoId: "org/project",
      number: 5, url: "https://github.test/org/project/pull/5", baseSha: "base", headSha: "head" },
  };
}

describe("task evidence provenance", () => {
  beforeEach(() => vi.stubGlobal("crypto", webcrypto));
  afterEach(() => vi.unstubAllGlobals());

  it("allows just the original task and PR for all 2^16 identity masks", () => {
    const original = task();
    const binding = evidenceTaskBinding(original);
    expect(binding).not.toContain(original.deviceWorktreePath);
    const changes: ((t: AgentTaskRecord) => void)[] = [
      t => { t.id += "2"; }, t => { t.repoKey += "2"; }, t => { t.revision++; },
      t => { t.baseCommit = "other"; }, t => { t.targetCommit = "other"; },
      t => { t.externalRef!.host += "2"; }, t => { t.externalRef!.repoId += "2"; },
      t => { t.externalRef!.owner += "2"; }, t => { t.externalRef!.repo += "2"; },
      t => { t.externalRef!.kind = "issue"; }, t => { t.externalRef!.number++; },
      t => { t.externalRef!.url += "2"; }, t => { t.externalRef!.baseSha = "next"; },
      t => { t.externalRef!.headSha = "next"; }, t => { t.externalRef!.linkedPrNumber = 7; },
      t => { t.externalRef!.linkedPrUrl = "https://github.test/org/project/pull/7"; },
    ];
    const accepted: number[] = [];
    for (let mask = 0; mask < 1 << changes.length; mask++) {
      const candidate = task();
      changes.forEach((apply, bit) => { if (mask & (1 << bit)) apply(candidate); });
      candidate.attachedEvidence = { modelPreflightBinding: binding, modelPreflightMarkdown: "original" };
      if (shareableModel(candidate, true)) accepted.push(mask);
    }
    expect(accepted).toEqual([0]);
  });

  it.each([false, true])("requires live review provenance after attachment (completed=%s)", async completed => {
    const original = task();
    let data = round(completed);
    let diff = comparison;
    let pruneDuringComparison = false;
    let retained = true;
    const platform = {
      getSnapshot: (id: string) => retained ? Promise.resolve(id === before.id ? before : after) : Promise.reject(new Error("pruned")),
      getChangeReview: () => Promise.resolve(data),
      compareSnapshots: () => {
        if (pruneDuringComparison) retained = false;
        return Promise.resolve(diff);
      },
    } as unknown as NodalStudioPlatform;
    const prepared = await prepareEvidence({ kind: "review", data, snapshot: after, sourceId: after.sourceId, platform });
    const checkout = { headCommit: "head", fingerprint: "local-diff", dirtyFiles: [] };
    const pair = {
      ...prepared.comparison!, headCommit: checkout.headCommit, diffFingerprint: checkout.fingerprint,
      taskBinding: evidenceTaskBinding(original), checkoutStamp: await checkoutStamp(original),
    };
    original.attachedEvidence = { schemaComparison: pair, modelMigrationMarkdown: prepared.markdown };
    const verify = (t = original) => verifiedMigration(platform, t, checkout, before, after);
    expect(await verify()).toBe(true);
    expect(await verify({ ...original, deviceWorktreePath: "/tmp/other" })).toBe(false);
    expect(await verify({ ...original, id: "another" })).toBe(false);
    expect(await verify({ ...original, revision: 2 })).toBe(false);
    expect(await verify({ ...original, attachedEvidence: { ...original.attachedEvidence, modelMigrationMarkdown: "altered" } })).toBe(false);
    for (const delta of [{ origin: undefined }, { checkoutStamp: undefined }, { taskBinding: undefined }, { selectionChanged: true },
      { beforeId: pair.afterId }, { beforeFingerprint: "changed" }]) {
      expect(await verify({ ...original, attachedEvidence: { ...original.attachedEvidence, schemaComparison: { ...pair, ...delta } } })).toBe(false);
    }
    for (const delta of [{ blockedCoverage: true }, { coverage: "captureFailed" }, { coverage: "legacyCoverageUnknown" },
      { revision: "next" }, { roundId: "next" }, { identityChanged: true }, { sourceId: "different" },
      completed ? { completedComparison: null } : { baseline: after.id }]) {
      data = { ...round(completed), ...delta };
      expect(await verify()).toBe(false);
    }
    data = round(completed);
    diff = { ...comparison, riskSummary: { ...zero, high: 1 } };
    expect(await verify()).toBe(false);
    diff = { ...comparison, afterSnapshotId: before.id };
    expect(await verify()).toBe(false);
    expect(await verifiedMigration(platform, original, checkout, undefined, after)).toBe(false);
    diff = comparison;
    pruneDuringComparison = true;
    expect(await verify()).toBe(false);
  });
});
