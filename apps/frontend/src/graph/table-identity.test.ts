import { expect, it } from "vitest";
import { diagramAfter, diagramChangeSet, diagramTable, diagramForeignKey } from "../test/diagram-comparison-fixture";
import { buildSchemaGraph, tableNodeId } from "./schema-graph";
import { applyStoredPositions, serializeCanvasLayout } from "./elk-layout";

const first = diagramTable("a.b");
const second = diagramTable("b");
second.key.schema = "public.a";
first.foreignKeys = [{ ...diagramForeignKey("ref", "id", "b"), referencedSchema: "public.a" }];
const snapshot = { ...diagramAfter, schemas: [
  { ...diagramAfter.schemas[0], tables: [first] },
  { ...diagramAfter.schemas[0], name: "public.a", tables: [second] },
] };
const previous = { "public.a.b": { x: 9, y: 18, pinned: true } };

it("keeps colliding dotted tables separate in links, focus, filtering and persisted positions", () => {
  const ids = [tableNodeId("public", "a.b"), tableNodeId("public.a", "b")];
  const { nodes, edges } = buildSchemaGraph(snapshot, { selectedNodeId: ids[1] });
  expect(new Set(ids).size).toBe(2);
  expect(nodes.map((node) => node.selected)).toEqual([false, true]);
  expect(edges[0]).toMatchObject({ source: ids[0], target: ids[1] });
  for (const node of nodes) expect(applyStoredPositions([node], previous)).toBeNull();
  const filtered = buildSchemaGraph(snapshot, { rootNodeIds: [ids[0]], relationshipDepth: 0 });
  expect(applyStoredPositions(filtered.nodes, previous)).toBeNull();
  const saved = serializeCanvasLayout(nodes, previous);
  expect(saved["public.a.b"]).toEqual(previous["public.a.b"]);
  expect(applyStoredPositions(nodes, saved)?.map((node) => node.position)).toEqual(nodes.map((node) => node.position));
});

it("migrates only a unique legacy alias and prefers a subsequently edited v2 position", () => {
  const { nodes } = buildSchemaGraph({ ...snapshot, schemas: [snapshot.schemas[0]] });
  const restored = applyStoredPositions(nodes, previous)!;
  expect(restored[0].position).toEqual({ x: 9, y: 18 });
  expect(restored[0].data.layoutPinned).toBe(true);
  const saved = serializeCanvasLayout([{ ...restored[0], position: { x: 32, y: 64 } }], previous);
  expect(applyStoredPositions(nodes, saved)?.[0].position).toEqual({ x: 32, y: 64 });
  expect(tableNodeId("public", "orders")).toBe("public.orders");
});

it("counts ambiguous child changes once without marking both tables", () => {
  const changeSet = { ...diagramChangeSet, afterSnapshotId: snapshot.id, operations: [
    { ...diagramChangeSet.operations[2], object: { ...diagramChangeSet.operations[2].object, schema: "public.a.b" } },
  ] };
  const graph = buildSchemaGraph(snapshot, { changeSet });
  expect(graph.ambiguousChangeCount).toBe(1);
  expect(graph.nodes.every(node => !node.data.changeStatus)).toBe(true);
  expect(new Set(["a.b", 'a."b"', "a%2Eb", "a.b.c"].map(name => tableNodeId("public", name))).size).toBe(4);
});
