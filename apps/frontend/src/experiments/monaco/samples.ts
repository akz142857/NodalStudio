// In-memory samples for the M1 Monaco lab. Nothing here is read from or
// written to disk.

export type MonacoLabSample = {
  id: string;
  label: string;
  language: "json" | "plaintext" | "typescript";
  text: () => string;
};

const configKeys = [
  "HOST", "PORT", "USER", "PASSWORD_FILE", "DATABASE", "POOL_SIZE", "TIMEOUT_MS", "RETRY",
  "LOG_LEVEL", "LOG_FORMAT", "CACHE_DIR", "CACHE_TTL", "TLS", "TLS_CA", "REGION", "ZONE",
  "FEATURE_A", "FEATURE_B", "MODE", "WORKERS", "QUEUE", "TRACE", "LOCALE",
];

/** 23 `CONFIG_` keys (some values also contain `CONFIG_`), then a lone `}` line. */
export function configJsonSample(): string {
  const lines = configKeys.map((key, index) => {
    const value = index % 3 === 0 ? `"CONFIG_${key}_DEFAULT"` : index % 3 === 1 ? String(index * 10) : `"value-${index}"`;
    const comma = index === configKeys.length - 1 ? "" : ",";
    return `  "CONFIG_${key}": ${value}${comma}`;
  });
  return ["{", ...lines, "}", ""].join("\n");
}

export function mixedLayoutSample(): string {
  return [
    "\tTab indented line",
    "\t\tTwo tabs 中文混排 mixed text",
    "短行",
    "",
    "a",
    "中文全角字符：，。；“引号”",
    `Long line for soft wrap and horizontal scroll: ${"lorem ipsum dolor sit amet ".repeat(12)}end`,
    "\tTab\tseparated\tcolumns\t中文",
    "emoji 😀 surrogate pairs 👍🏽 end",
    "",
  ].join("\n");
}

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

/** About 10k lines, generated on demand for scrolling/typing observation. */
export function largeTextSample(): string {
  const lines: string[] = [];
  for (let index = 0; index < 10_000; index += 1) {
    lines.push(`line ${String(index + 1).padStart(5, "0")}\tCONFIG_KEY_${index % 97} = value ${index * 7} 中文 ${"x".repeat(index % 40)}`);
  }
  lines.push("");
  return lines.join("\n");
}

export const monacoLabSamples: readonly MonacoLabSample[] = [
  { id: "config-json", label: "CONFIG_ JSON (23 keys)", language: "json", text: configJsonSample },
  { id: "mixed-layout", label: "Tabs / CJK / long line", language: "plaintext", text: mixedLayoutSample },
  { id: "typescript", label: "TypeScript", language: "typescript", text: typescriptSample },
  { id: "large-text", label: "10k lines", language: "plaintext", text: largeTextSample },
];
