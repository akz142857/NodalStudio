import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COLUMN_SAMPLE_LINES, CONFIG_COLUMN_COPY, CONFIG_JSON, CONFIG_JSON_RENAMED, CONFIG_KEY_COLUMNS, CONFIG_KEY_ROWS,
  EDIT_SIZE_LIMIT_BYTES, LARGE_FILE_LINES, LONG_LINE_LENGTH, MIXED_LAYOUT, MIXED_LAYOUT_CELLS, MIXED_LAYOUT_TYPED,
  columnSample, columnSampleTyped, largeFile, longLine, utf8Bytes,
} from "./samples";
import { EDITOR_SCENARIOS, type AutoScenario, type SelectionsSpec } from "./scenarios";

// Engine-agnostic checks: the samples and expected results are internally
// consistent, so a failing engine run is about the engine, not the fixture.

describe("editor fixtures", () => {
  it("builds the 23-row CONFIG sample with a lone closing brace", () => {
    const lines = CONFIG_JSON.split("\n");
    expect(lines).toHaveLength(25);
    expect(lines[0]).toBe("{");
    expect(lines.at(-1)).toBe("}");
    const keyRows = lines.slice(CONFIG_KEY_ROWS.first, CONFIG_KEY_ROWS.last + 1);
    expect(keyRows).toHaveLength(CONFIG_KEY_ROWS.count);
    for (const line of keyRows) expect(line.slice(CONFIG_KEY_COLUMNS.from, CONFIG_KEY_COLUMNS.to)).toBe("CONFIG");
    expect(() => JSON.parse(CONFIG_JSON) as unknown).not.toThrow();
    // Values also contain the prefix, so a plain text search over-matches.
    expect(CONFIG_JSON.match(/CONFIG_/g)).toHaveLength(23 + 8);
    expect(keyRows.filter((line) => line.indexOf("CONFIG_", CONFIG_KEY_COLUMNS.to) >= 0)).toHaveLength(7);
    expect(CONFIG_COLUMN_COPY.split("\n")).toHaveLength(23);
  });

  it("renames only the key prefix", () => {
    const before = CONFIG_JSON.split("\n");
    const after = CONFIG_JSON_RENAMED.split("\n");
    expect(after).toHaveLength(before.length);
    after.forEach((line, n) => {
      const isKey = n >= CONFIG_KEY_ROWS.first && n <= CONFIG_KEY_ROWS.last;
      expect(line).toBe(isKey ? before[n].slice(0, 3) + "HOST" + before[n].slice(9) : before[n]);
    });
    expect(CONFIG_JSON_RENAMED.match(/CONFIG_/g)).toHaveLength(8);
  });

  it("describes the mixed layout cells consistently", () => {
    const before = MIXED_LAYOUT.split("\n");
    const after = MIXED_LAYOUT_TYPED.split("\n");
    expect(before.some((line) => line.includes("\t"))).toBe(true);
    expect(before.some((line) => /\p{Script=Han}/u.test(line))).toBe(true);
    MIXED_LAYOUT_CELLS.forEach((cell, n) => {
      if (!cell) return expect(after[n]).toBe(before[n]);
      expect(after[n]).toBe(before[n].slice(0, cell[0]) + "Z" + before[n].slice(cell[1]));
    });
  });

  it("keeps the large samples deterministic and inside the limits", () => {
    const large = largeFile();
    expect(large).toBe(largeFile());
    expect(large.split("\n")).toHaveLength(LARGE_FILE_LINES);
    expect(utf8Bytes(large)).toBeLessThan(EDIT_SIZE_LIMIT_BYTES);
    expect(utf8Bytes(large)).toBeGreaterThan(EDIT_SIZE_LIMIT_BYTES * 0.8);
    const long = longLine();
    expect(long).toHaveLength(LONG_LINE_LENGTH);
    expect(long).not.toContain("\n");
    expect(columnSample().split("\n")).toHaveLength(COLUMN_SAMPLE_LINES);
    expect(columnSampleTyped().split("\n").every((line) => line.startsWith("  K_"))).toBe(true);
  });

  it("uses unique ids and in-bounds selections", () => {
    const ids = EDITOR_SCENARIOS.map((scenario) => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
    const check = (text: string, selections: SelectionsSpec | undefined, where: string) => {
      if (!selections) return;
      const lines = text.split("\n");
      if (selections.main !== undefined) expect(selections.main, where).toBeLessThan(selections.ranges.length);
      for (const { anchor, head } of selections.ranges) {
        for (const point of [anchor, head]) {
          expect(point.line, where).toBeLessThan(lines.length);
          expect(point.column, where).toBeLessThanOrEqual(lines[point.line].length);
        }
      }
    };
    for (const scenario of EDITOR_SCENARIOS.filter((s): s is AutoScenario => s.mode === "auto")) {
      check(scenario.text, scenario.initial, scenario.id);
      let text = scenario.text;
      scenario.steps.forEach((step, index) => {
        text = step.expect?.text ?? text;
        // Only steps that state their text can be bounds-checked without an engine.
        if (step.expect?.text !== undefined || index === 0) check(text, step.expect?.selections, `${scenario.id}#${index}`);
      });
    }
  });
});

// Opt-in: write the samples as files for the manual WebView script
// (docs/CODE_FILES_EDITOR_BASELINE.md). LF endings, UTF-8 without BOM.
const out = import.meta.env.VITE_EDITOR_FIXTURES_OUT as string | undefined;
it.runIf(Boolean(out))("writes the samples for manual testing", () => {
  const dir = out!;
  mkdirSync(dir, { recursive: true });
  const files: Record<string, string> = {
    "config-23.json": CONFIG_JSON,
    "mixed-layout.txt": MIXED_LAYOUT,
    "large-10k.txt": largeFile(),
    "long-line-100k.txt": longLine(),
    "column-1000.txt": columnSample(),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, "utf8");
  process.stdout.write(`[fixtures] wrote ${Object.keys(files).length} samples to ${dir}\n`);
});
