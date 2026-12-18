// In-memory samples for the M1 Monaco lab. Nothing here is read from or
// written to disk.

import { columnSample, CONFIG_JSON, largeFile, longLine, MIXED_LAYOUT } from "../../benchmarks/editor-fixtures/samples";

export type MonacoLabSample = {
  id: string;
  label: string;
  language: "json" | "plaintext" | "typescript";
  text: () => string;
};

export function typescriptSample(): string {
  return [
    "type Config = Record<string, string | number>;",
    "",
    "export function readConfig(source: Config): Map<string, string> {",
    "  const result = new Map<string, string>();",
    "  for (const [key, value] of Object.entries(source)) {",
    "    if (key.startsWith(\"CONFIG_\")) {",
    "      result.set(key.slice(\"CONFIG_\".length), String(value));",
    "    }",
    "  }",
    "  return result;",
    "}",
    "",
  ].join("\n");
}

export const monacoLabSamples: readonly MonacoLabSample[] = [
  { id: "config-json", label: "CONFIG_ JSON (23 keys)", language: "json", text: () => CONFIG_JSON },
  { id: "mixed-layout", label: "Tabs / CJK", language: "plaintext", text: () => MIXED_LAYOUT },
  { id: "typescript", label: "TypeScript", language: "typescript", text: typescriptSample },
  { id: "large-text", label: "10k lines", language: "plaintext", text: largeFile },
  { id: "long-line", label: "100k characters", language: "plaintext", text: longLine },
  { id: "column-1000", label: "1,000 column rows", language: "plaintext", text: columnSample },
];
