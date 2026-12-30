import { expect, it } from "vitest";
import { exceedsCodeToolLimit, maxCodeEditBytes } from "./code-text-limits";

it("uses raw bytes including BOM and CRLF at the tool boundary", () => {
  const text = "\uFEFF\r\n" + "界".repeat(Math.floor((maxCodeEditBytes - 5) / 3));
  const exact = text.padEnd(text.length + maxCodeEditBytes - new TextEncoder().encode(text).length, "x");
  expect(exceedsCodeToolLimit(exact)).toBe(false);
  expect(exceedsCodeToolLimit(exact + "x")).toBe(true);
  expect(exceedsCodeToolLimit("x".repeat(2 * 1024 * 1024))).toBe(true);
});
