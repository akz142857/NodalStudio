import { expect, it } from "vitest";
import { extractFocusPathsFromTexts, memoryApplies, type ProjectMemoryEntry } from "./project-memory";

const entry: ProjectMemoryEntry = {
  id: "m", sourceAvailable: true, scopePath: "src", status: "active", kind: "decision",
  text: "Test", tags: "", sourceSessionId: "s", supersedesId: null, confirmedAt: 0,
};

it("matches the desktop's project memory scope rules", () => {
  expect(memoryApplies({ ...entry, scopePath: "" }, [])).toBe(true);
  expect(memoryApplies(entry, ["src"])).toBe(true);
  expect(memoryApplies(entry, ["src/模块/file.rs"])).toBe(true);
  for (const path of ["src2/lib", "src/../other", "src//lib", "src/./lib", "src/a\\b", "/src"]) {
    expect(memoryApplies(entry, [path])).toBe(false);
  }
  expect(memoryApplies({ ...entry, sourceAvailable: false }, ["src"])).toBe(false);
  expect(memoryApplies({ ...entry, status: "revoked" }, ["src"])).toBe(false);
});

it("excludes unconfirmed suggestions and needs_review entries while accepting verified non-session decisions", () => {
  expect(memoryApplies({ ...entry, originKind: "model_suggestion" }, ["src"])).toBe(false);
  expect(memoryApplies({ ...entry, verificationStatus: "needs_review" }, ["src"])).toBe(false);
  expect(memoryApplies({ ...entry, verificationStatus: "missing" }, ["src"])).toBe(false);
  expect(memoryApplies({
    ...entry,
    sourceSessionId: "",
    sourceKind: "document",
    sourceRef: "docs/ARCHITECTURE.md",
    originKind: "user_decision",
    verificationStatus: "verified",
    sourceAvailable: true,
  }, ["src/index.ts"])).toBe(true);
});

it("extracts safe project-relative focus paths while ignoring traversal and absolute paths", () => {
  expect(extractFocusPathsFromTexts([
    "Check packages/billing/invoice.ts and src/table.tsx",
    "Ignore ../outside/secret.txt, /Users/dev/secret.env, and https://example.com/a/b",
  ])).toEqual(["packages/billing/invoice.ts", "src/table.tsx"]);
});
