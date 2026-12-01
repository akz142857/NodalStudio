// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentContentCanvas } from "./AgentContentCanvas";
import { parseAgentDocument } from "./block-parser";
import { sanitizeShellSnippet, stripTerminalControlChars } from "./syntax-highlighter";

afterEach(cleanup);

describe("parseAgentDocument", () => {
  it("parses headings, paragraphs, checklists, callouts, tables, code, and diffs", () => {
    const markdown = [
      "# Architecture Summary",
      "",
      "Inspect `apps/frontend/src/App.tsx:42:5` before merging.",
      "",
      "> [!WARNING]",
      "> Check migration lock timeouts on large tables.",
      "",
      "- [x] Schema validated",
      "- [ ] Benchmarks recorded",
      "",
      "| Metric | Value | Status |",
      "| :--- | :---: | ---: |",
      "| Latency | 12ms | OK |",
      "",
      "```ts",
      "const count = 42;",
      "```",
      "",
      "```diff",
      "@@ -1,2 +1,2 @@",
      "-const oldVal = 1;",
      "+const newVal = 2;",
      "```",
      "",
      "---",
    ].join("\n");

    const blocks = parseAgentDocument(markdown);
    expect(blocks.map((b) => b.type)).toEqual([
      "heading",
      "paragraph",
      "callout",
      "list",
      "table",
      "code",
      "diff",
      "hr",
    ]);

    const callout = blocks[2];
    expect(callout).toEqual({
      type: "callout",
      kind: "warning",
      lines: ["Check migration lock timeouts on large tables."],
    });

    const list = blocks[3];
    expect(list).toEqual({
      type: "list",
      ordered: false,
      start: 1,
      items: [
        { text: "Schema validated", checked: true },
        { text: "Benchmarks recorded", checked: false },
      ],
    });

    const table = blocks[4];
    expect(table).toEqual({
      type: "table",
      headers: ["Metric", "Value", "Status"],
      alignments: ["left", "center", "right"],
      rows: [["Latency", "12ms", "OK"]],
    });

    const code = blocks[5];
    expect(code).toEqual({
      type: "code",
      language: "ts",
      code: "const count = 42;",
      unclosed: false,
    });

    const diff = blocks[6];
    expect(diff).toEqual({
      type: "diff",
      code: "@@ -1,2 +1,2 @@\n-const oldVal = 1;\n+const newVal = 2;",
      unclosed: false,
    });
  });

  it("gracefully parses an unclosed code fence while streaming", () => {
    const partial = "Streaming snippet:\n\n```rust\nfn main() {\n    println!(\"hi\");";
    const blocks = parseAgentDocument(partial);
    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toEqual({
      type: "code",
      language: "rust",
      code: "fn main() {\n    println!(\"hi\");",
      unclosed: true,
    });
  });

  it("handles C# headings, fence metadata, 1-hyphen GFM tables, Windows paths, and 0-start ordered lists", () => {
    const doc = [
      "# C# Overview ##",
      "",
      "```ts title=\"app.ts\"",
      "const ok = true;",
      "```",
      "",
      "| Path | Pattern |",
      "| - | :-: |",
      "| C:\\Users\\dev\\a.ts | `a | b` |",
      "",
      "0. Zero-indexed item",
      "1. Second item",
    ].join("\n");

    const blocks = parseAgentDocument(doc);
    expect(blocks[0]).toEqual({ type: "heading", level: 1, text: "C# Overview" });
    expect(blocks[1]).toEqual({
      type: "code",
      language: "ts",
      code: "const ok = true;",
      unclosed: false,
    });
    expect(blocks[2]).toEqual({
      type: "table",
      headers: ["Path", "Pattern"],
      alignments: ["left", "center"],
      rows: [["C:\\Users\\dev\\a.ts", "`a | b`"]],
    });
    expect(blocks[3]).toEqual({
      type: "list",
      ordered: true,
      start: 0,
      items: [
        { text: "Zero-indexed item" },
        { text: "Second item" },
      ],
    });
  });
});

describe("AgentContentCanvas", () => {
  it("renders interactive file refs, callouts, diffs, copy/wrap/collapse, and streaming caret", () => {
    const onCopy = vi.fn();
    const onOpenFilePath = vi.fn();
    const longCode = Array.from({ length: 34 }, (_, idx) => `const line${idx + 1} = ${idx + 1};`).join("\n");
    const doc = [
      "Check `apps/frontend/src/App.tsx:42:5` and [项目实现记录](/Users/ziy/Code/ClayCosmos/NodalStudio/docs/IMPLEMENTATION_STATUS.md:103) for details.",
      "",
      "> [!TIP]",
      "> Prefer batched updates.",
      "",
      "```ts",
      longCode,
      "```",
      "",
      "```diff",
      "@@ -1 +1 @@",
      "-before",
      "+after",
      "```",
    ].join("\n");

    const { container } = render(
      <AgentContentCanvas
        text={doc}
        isStreaming
        onCopy={onCopy}
        onOpenFilePath={onOpenFilePath}
      />,
    );

    // Clickable repo file reference chip
    const fileBtn = screen.getByRole("button", { name: "apps/frontend/src/App.tsx:42:5" });
    fireEvent.click(fileBtn);
    expect(onOpenFilePath).toHaveBeenCalledWith({
      relativePath: "apps/frontend/src/App.tsx",
      line: 42,
      column: 5,
    });

    // Clickable local markdown file link ([label](/abs/path.md:103))
    const mdLinkBtn = screen.getByRole("button", { name: "项目实现记录" });
    fireEvent.click(mdLinkBtn);
    expect(onOpenFilePath).toHaveBeenCalledWith({
      relativePath: "/Users/ziy/Code/ClayCosmos/NodalStudio/docs/IMPLEMENTATION_STATUS.md",
      line: 103,
      column: undefined,
    });

    // Callout rendered
    expect(screen.getByText("Tip")).toBeTruthy();
    expect(screen.getByText("Prefer batched updates.")).toBeTruthy();

    // Long code block collapsed at 28 lines with expand button for remaining 6 lines
    const expandBtn = screen.getByRole("button", { name: "Show 6 more lines" });
    fireEvent.click(expandBtn);
    expect(screen.getByRole("button", { name: "Collapse code" })).toBeTruthy();

    // Copy button invokes onCopy with code body
    const copyButtons = screen.getAllByRole("button", { name: "Copy text" });
    fireEvent.click(copyButtons[0]);
    expect(onCopy).toHaveBeenCalledWith(longCode);

    // Diff block lines classified
    expect(container.querySelector('.agent-diff-line[data-kind="add"]')?.textContent).toContain("+after");
    expect(container.querySelector('.agent-diff-line[data-kind="del"]')?.textContent).toContain("-before");

    // Live streaming caret present
    expect(container.querySelector(".agent-renderer")?.getAttribute("data-streaming")).toBe("true");
    expect(container.querySelector(".agent-renderer-caret")).toBeTruthy();
  });

  it("renders Open in Query for SQL blocks and Send to Terminal for shell blocks", () => {
    const onCopy = vi.fn();
    const onOpenSqlInQuery = vi.fn();
    const onRunInTerminal = vi.fn();
    const doc = [
      "```sql",
      "SELECT * FROM orders LIMIT 10;",
      "```",
      "",
      "```bash",
      "$ pnpm --filter @nodalstudio/frontend test",
      "```",
    ].join("\n");

    render(
      <AgentContentCanvas
        text={doc}
        onCopy={onCopy}
        onOpenSqlInQuery={onOpenSqlInQuery}
        onRunInTerminal={onRunInTerminal}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open in Query" }));
    expect(onOpenSqlInQuery).toHaveBeenCalledWith("SELECT * FROM orders LIMIT 10;");

    fireEvent.click(screen.getByRole("button", { name: "Send to Terminal" }));
    expect(onRunInTerminal).toHaveBeenCalledWith("pnpm --filter @nodalstudio/frontend test");
  });

  it("renders clickable database table chips when inline code matches live snapshot tables", () => {
    const onLocateTable = vi.fn();
    render(
      <AgentContentCanvas
        text="Check `public.orders` and `customers` indexes."
        onCopy={vi.fn()}
        knownTables={[
          { schema: "public", name: "orders" },
          { schema: "public", name: "customers" },
        ]}
        onLocateTable={onLocateTable}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "public.orders" }));
    expect(onLocateTable).toHaveBeenCalledWith({ schema: "public", name: "orders" });

    fireEvent.click(screen.getByRole("button", { name: "customers" }));
    expect(onLocateTable).toHaveBeenCalledWith({ schema: "public", name: "customers" });
  });

  it("handles balanced link parens, ignores protocol-relative URLs and intra-word underscores, and strips terminal escape sequences", () => {
    const onOpenFilePath = vi.fn();
    const onLocateTable = vi.fn();
    const { container } = render(
      <AgentContentCanvas
        text="See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)), [CDN](//cdn.example.com/a.js), foo__bar__baz and `orders[]`."
        onCopy={vi.fn()}
        onOpenFilePath={onOpenFilePath}
        knownTables={[{ schema: "public", name: "orders" }]}
        onLocateTable={onLocateTable}
      />,
    );

    const wikiLink = screen.getByRole("link", { name: "Wiki" });
    expect(wikiLink.getAttribute("href")).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
    expect(screen.queryByRole("button", { name: "CDN" })).toBeNull();
    expect(screen.queryByRole("button", { name: "orders[]" })).toBeNull();
    expect(container.querySelector("strong")).toBeNull();
    expect(container.textContent).toContain("foo__bar__baz");

    // Bracketed-paste breakout & ANSI escape stripping
    expect(stripTerminalControlChars("echo hi\x1b[201~\r\nrm -rf /")).toBe("echo hi\nrm -rf /");
    expect(sanitizeShellSnippet("$ echo ok\x1b[31m\x1b[0m")).toBe("echo ok");
  });
});
