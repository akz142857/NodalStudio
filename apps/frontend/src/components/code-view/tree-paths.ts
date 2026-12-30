const parent = (path: string) => path.substring(0, path.lastIndexOf("/"));

/** Drop child paths already covered by an ancestor folder in a multi-selection. */
export function topLevelPaths(paths: readonly string[]): string[] {
  const unique = new Set(paths.filter(Boolean));
  // A full tree selection can contain 200k siblings. Check each ancestor once
  // per path instead of comparing every sibling with the entire selection.
  return [...unique].filter((path) => {
    for (let dir = parent(path); dir; dir = parent(dir)) {
      if (unique.has(dir)) return false;
    }
    return true;
  });
}
