import { describe, expect, it } from "vitest";
import { extractSessionArtifacts } from "./agent-artifacts";

describe("extractSessionArtifacts", () => {
  it("extracts deduplicated files, SQL blocks, sanitized shell commands, and checklists", () => {
    const replyA = [
      "Inspect `apps/frontend/src/App.tsx:42:5` and [Status](/Users/me/repo/docs/STATUS.md:103).",
      "",
      "```postgresql",
      "-- Inspect slow orders",
      "SELECT id, total FROM public.orders WHERE status = 'pending';",
      "```",
      "",
      "```bash",
      "$ pnpm test",
      "$ cargo test --lib",
      "```",
      "",
      "- [x] Verify index",
      "- [ ] Run benchmark",
    ].join("\n");

    const replyB = [
      "Re-check `apps/frontend/src/App.tsx:42:5`.",
      "",
      "```sql",
      "SELECT count(*) FROM public.orders;",
      "```",
      "",
      "```bash",
      "still streaming without close fence...",
    ].join("\n");

    const result = extractSessionArtifacts(
      [replyA, replyB],
      [
        { schema: "public", name: "orders" },
        { schema: "public", name: "users" },
      ],
    );

    expect(result.files).toHaveLength(2);
    expect(result.tables).toEqual([
      { key: "public.orders", schema: "public", name: "orders" },
    ]);
    expect(result.files[0]).toMatchObject({
      relativePath: "apps/frontend/src/App.tsx",
      basename: "App.tsx",
      line: 42,
      column: 5,
    });
    expect(result.files[1]).toMatchObject({
      relativePath: "/Users/me/repo/docs/STATUS.md",
      basename: "STATUS.md",
      line: 103,
    });

    // Newest SQL first, unclosed streaming shell block excluded
    expect(result.sqlBlocks).toHaveLength(2);
    expect(result.sqlBlocks[0].sql).toBe("SELECT count(*) FROM public.orders;");
    expect(result.sqlBlocks[1].language).toBe("PostgreSQL");
    expect(result.sqlBlocks[1].preview).toBe("SELECT id, total FROM public.orders WHERE status = 'pending';");

    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe("pnpm test\ncargo test --lib");

    expect(result.tasks.map(({ text, checked }) => ({ text, checked }))).toEqual([
      { text: "Verify index", checked: true },
      { text: "Run benchmark", checked: false },
    ]);
    expect(result.totalCount).toBe(8);
  });
});
