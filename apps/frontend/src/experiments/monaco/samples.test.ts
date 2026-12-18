import { expect, it } from "vitest";
import {
  columnSample, CONFIG_JSON, EDIT_SIZE_LIMIT_BYTES, largeFile, longLine, MIXED_LAYOUT, utf8Bytes,
} from "../../benchmarks/editor-fixtures/samples";
import { monacoLabSamples } from "./samples";

it.each([
  ["config-json", () => CONFIG_JSON],
  ["mixed-layout", () => MIXED_LAYOUT],
  ["large-text", largeFile],
  ["long-line", longLine],
  ["column-1000", columnSample],
] as const)("uses the exact Files baseline text for %s", (id, baseline) => {
  const sample = monacoLabSamples.find((item) => item.id === id);
  expect(sample).toBeDefined();
  const text = sample!.text();
  expect(utf8Bytes(text)).toBeLessThanOrEqual(EDIT_SIZE_LIMIT_BYTES);
  expect(text).toBe(baseline());
});
