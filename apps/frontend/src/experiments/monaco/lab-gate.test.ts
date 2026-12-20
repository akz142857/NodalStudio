import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isMonacoLabRequested, startMonacoLabIfRequested } from "./lab-gate";

const monacoImported = vi.hoisted(() => ({ value: false }));

vi.mock("./mount", () => {
  monacoImported.value = true;
  return { mountMonacoLab: () => () => {} };
});

describe("Monaco lab gate", () => {
  it("only opens for an explicit flag", () => {
    expect(isMonacoLabRequested("", undefined)).toBe(false);
    expect(isMonacoLabRequested("?monaco-lab=0", "0")).toBe(false);
    expect(isMonacoLabRequested("?monaco-lab=true", "")).toBe(false);
    expect(isMonacoLabRequested("?monaco-lab=1", undefined)).toBe(true);
    expect(isMonacoLabRequested("", "1")).toBe(true);
  });

  it("does not load the lab chunk on the normal path", async () => {
    const root = document.createElement("div");
    const load = vi.fn();
    await expect(startMonacoLabIfRequested(root, "?project=demo", undefined, load)).resolves.toBeNull();
    await expect(startMonacoLabIfRequested(root, "", undefined)).resolves.toBeNull();
    expect(load).not.toHaveBeenCalled();
    expect(monacoImported.value).toBe(false);
  });

  it("loads and mounts the lab when requested", async () => {
    const teardown = vi.fn();
    const mountMonacoLab = vi.fn(() => teardown);
    const root = document.createElement("div");
    const result = await startMonacoLabIfRequested(root, "?monaco-lab=1", undefined, () => Promise.resolve({ mountMonacoLab }));
    expect(mountMonacoLab).toHaveBeenCalledWith(root);
    expect(result).toBe(teardown);
  });

  it("keeps monaco-editor imports inside the experiment folder", () => {
    const srcRoot = join(__dirname, "..", "..");
    const labDir = join(srcRoot, "experiments", "monaco") + sep;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name) && !path.startsWith(labDir) && /["']monaco-editor[/"']/.test(readFileSync(path, "utf8"))) {
          offenders.push(relative(srcRoot, path));
        }
      }
    };
    walk(srcRoot);
    expect(offenders).toEqual([]);
    // The gate itself runs on startup and must stay free of static lab/Monaco imports.
    const gate = readFileSync(join(labDir, "lab-gate.ts"), "utf8");
    expect(gate).not.toMatch(/^import .*(monaco|\.\/mount|MonacoLab)/m);
  });
});
