import { expect, it } from "vitest";
import { indexReferencePaths, rankComposerMatches } from "./composer-references";

it("keeps hidden candidates on prefix refinement and restores order on deletion or a new snapshot", () => {
  const files = [...Array.from({ length: 1000 }, (_, i) => "src/Module" + i + ".ts"), "Module.ts", "lib/模块.ts", "src/index.ts"];
  const search = indexReferencePaths(files);
  for (const query of ["", "m", "mo", "module999", "module", "module.ts", "s", "src/", "src/in", "模块", "missing", "lib"]) {
    const expected = rankComposerMatches(files, query, 7, path => [path.slice(path.lastIndexOf("/") + 1), path]);
    expect(search(query, 7)).toEqual(expected);
  }
  expect(indexReferencePaths(["new.ts"])("lib", 7)).toEqual([]);
});
