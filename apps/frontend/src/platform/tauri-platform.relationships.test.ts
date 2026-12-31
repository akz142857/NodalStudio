import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { TauriPlatform } from "./tauri-platform";
import type { SaveLogicalRelationshipInput } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(true) }));

it("binds every relationship write to the source and snapshot displayed by the editor", async () => {
  const platform = new TauriPlatform();
  const sourceId = "orders-source", snapshotId = "reviewed-snapshot";
  const link: SaveLogicalRelationshipInput = {
    sourceId, name: "buyer", cardinality: "manyToOne",
    source: { schema: "public", table: "orders", columns: ["buyer_id"] },
    target: { schema: "public", table: "customers", columns: ["id"] },
  };
  await platform.createLogicalRelationship(link, snapshotId);
  await platform.updateLogicalRelationship({ ...link, id: "link", expectedVersion: 5 }, snapshotId);
  await platform.deleteLogicalRelationship(sourceId, "link", snapshotId, 6);
  await platform.ignoreRelationshipInference(sourceId, "candidate", snapshotId);
  await platform.restoreRelationshipInference(sourceId, "candidate", snapshotId);
  await platform.undoRelationshipBatch(sourceId, "batch", snapshotId);
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["create_logical_relationship", { input: { ...link, snapshotId } }],
    ["update_logical_relationship", { input: { ...link, id: "link", expectedVersion: 5, snapshotId } }],
    ["delete_logical_relationship", { input: { sourceId, relationshipId: "link", snapshotId, expectedVersion: 6 } }],
    ["ignore_relationship_inference", { input: { sourceId, relationshipKey: "candidate", snapshotId } }],
    ["restore_relationship_inference", { input: { sourceId, relationshipKey: "candidate", snapshotId } }],
    ["undo_relationship_batch", { input: { sourceId, batchId: "batch", snapshotId } }],
  ]);
});
