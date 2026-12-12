import { expect, it } from "vitest";
import { disambiguateTabLabels } from "../components/code-view/code-review-tabs";
import { comparisonTables } from "../graph/schema-comparison";
import { buildSchemaGraph } from "../graph/schema-graph";
import { diagramAfter, diagramChangeSet, diagramColumn, diagramTable } from "../test/diagram-comparison-fixture";

// Opt-in, no wall-clock assertions in CI. Keep fixture generation outside the samples.
it.runIf(import.meta.env.VITE_WORKSPACE_BENCH === "1")("measures workspace projections", () => {
  function measure(label: string, project: () => number, expected: number) {
    const samples: number[] = [];
    for (let i = 0; i < 7; i++) {
      const start = performance.now();
      const count = project();
      const elapsed = performance.now() - start;
      expect(count).toBe(expected);
      if (i >= 2) samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    process.stdout.write(`${label} ms ${samples.map((ms) => ms.toFixed(3)).join(" ")}\n`);
  }
  for (const n of [50, 1500]) {
    const entries = Array.from({ length: n }, (_, i) => ({ key: String(i), displayPath: `packages/p${i}/src/index.ts` }));
    measure(`labels ${n}`, () => disambiguateTabLabels(entries).size, n);
  }
  for (const n of [100, 5000]) {
    const tables = Array.from({ length: n }, (_, i) => diagramTable(`t${i}`,
      Array.from({ length: 5 }, (_, j) => diagramColumn(j ? `c${j}` : "id", j + 1))));
    const after = { ...diagramAfter, schemas: [{ ...diagramAfter.schemas[0], tables }] };
    const changes = { ...diagramChangeSet, operations: tables.flatMap(({ key, columns }) => columns.map(({ name }) => ({
      ...diagramChangeSet.operations[4], object: { kind: "column" as const, schema: `public.${key.name}`, name },
    }))) };
    measure(`compare ${n}`, () => comparisonTables(after, undefined, changes).length, n);
    measure(`graph ${n}`, () => buildSchemaGraph(after, { changeSet: changes }).nodes.length, n);
  }
}, 240_000);
