import type { DocsPage } from "../../platform/docs";

// Fetch only paths for a half-open interval. The native tree can cap each
// response independently of the viewport, so advance by the actual row count.
export async function collectTreeSelection(
  page: DocsPage & { offset: number },
  start: number,
  end: number,
  read: (offset: number) => Promise<DocsPage>,
  current: () => boolean,
) {
  const paths = new Set<string>();
  while (start + paths.size < end) {
    const next = await read(start + paths.size);
    if (!current()) return;
    if (next.revision !== page.revision || next.snapshot !== page.snapshot || next.total !== page.total) {
      throw new Error("selectionChanged");
    }
    const batch = next.paths ?? next.entries.map((entry) => entry.path);
    if (!batch.length) throw new Error("selectionChanged");
    for (const path of batch) {
      const index = start + paths.size;
      if (index >= end) break;
      const visible = page.entries[index - page.offset];
      if (!path || paths.has(path) || (visible && visible.path !== path)) throw new Error("selectionChanged");
      paths.add(path);
    }
  }
  return [...paths];
}
