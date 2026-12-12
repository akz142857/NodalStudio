import { expect, it } from "vitest";
import { memoryApplies, type ProjectMemoryEntry } from "./project-memory";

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
