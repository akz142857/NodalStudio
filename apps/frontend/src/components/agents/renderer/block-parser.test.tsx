// @vitest-environment jsdom
import { createHash, webcrypto } from "node:crypto";
import {
  AgentContentCanvas as StandaloneAgentContentCanvas,
  AgentRendererProvider,
  AgentTurnRenderer as StandaloneAgentTurnRenderer,
  DEFAULT_RENDERER_MESSAGES_ZH,
} from "@nodalstudio/agent-renderer";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as externalLinks from "../../../platform/open-external-url";
import {
  AgentContentCanvas,
  AgentTurnRenderer,
  buildTurnMessageBlocks,
  parseAgentDocument,
  parseMermaidDiagram,
  sanitizeShellSnippet,
  stripTerminalControlChars,
} from "./index";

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

  it("hides standalone comments after a paragraph and retains comments inside code", () => {
    const blocks = parseAgentDocument("Visible\n<!--\n## Hidden\n-->\n\n```html\n<!-- literal -->\n```");
    expect(blocks).toEqual([
      { type: "paragraph", lines: ["Visible"] },
      { type: "code", language: "html", code: "<!-- literal -->", unclosed: false },
    ]);
  });

  it("ends a quoted code fence at the quote boundary and allows lazy paragraph continuation", () => {
    const blocks = parseAgentDocument("> ```sh\n> echo ok\nOutside the quote\n\n> Quoted prose\ncontinued prose");
    expect(blocks).toMatchObject([
      { type: "blockquote", blocks: [{ type: "code", language: "sh", code: "echo ok" }] },
      { type: "paragraph", lines: ["Outside the quote"] },
      { type: "blockquote", blocks: [{ type: "paragraph", lines: ["Quoted prose", "continued prose"] }] },
    ]);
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

  it("renders GitHub and Codex diff links inside historical replies and opens the requested diff line", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const onOpenExternalUrl = vi.spyOn(externalLinks, "openPlatformExternalUrl").mockImplementation(() => {});
    try {
      const pr = "https://github.com/akz142857/NodalStudio/pull/26";
      const path = "apps/frontend/src/platform/desktop-invoke.ts";
      const review = (url: string, side: string, line: number) =>
        `codex://review?${new URLSearchParams({ pr: url, path, side, line: String(line) })}`;
      const responseText = [
        `**PR #26 未合并。** [PR #26](${pr})`,
        "",
        `- **更新重启保护**。 [PR 差异](${review(pr, "right", 39)})`,
        `- [原始行](${review(pr, "left", 8)})`,
        `- [无效的审查链接](${review("https://github.com.example.org/pull/26", "right", 39)})`,
        "- [危险链接](javascript:alert(1))",
      ].join("\n");
      const { container } = render(<AgentTurnRenderer
        blocks={buildTurnMessageBlocks({ responseText }, null)}
        onCopy={vi.fn()}
      />);
      const prLink = screen.getByRole("link", { name: "PR #26" });
      const diff = screen.getByRole("link", { name: "PR 差异" });
      const original = screen.getByRole("link", { name: "原始行" });
      expect(prLink.querySelector("svg")).toBeInTheDocument();
      expect(diff.querySelector("svg")).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "无效的审查链接" })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "危险链接" })).not.toBeInTheDocument();
      expect(container).not.toHaveTextContent("codex://review");
      const hash = createHash("sha256").update(path).digest("hex");
      await waitFor(() => {
        expect(diff).toHaveAttribute("href", `${pr}/files#diff-${hash}R39`);
        expect(original).toHaveAttribute("href", `${pr}/files#diff-${hash}L8`);
      });
      fireEvent.click(diff);
      expect(onOpenExternalUrl).toHaveBeenCalledWith(`${pr}/files#diff-${hash}R39`);
    } finally {
      onOpenExternalUrl.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("renders offline Mermaid diagrams with Preview/Source toggle and supports ER, Sequence, and State syntax", () => {
    const er = parseMermaidDiagram([
      "erDiagram",
      "  USERS ||--o{ ORDERS : places",
      "  USERS {",
      "    uuid id PK",
      "    text email",
      "  }",
    ].join("\n"));
    expect(er?.kind).toBe("er");
    if (er?.kind === "er") {
      expect(er.entities.map((e) => e.name)).toEqual(["USERS", "ORDERS"]);
      expect(er.relations).toHaveLength(1);
    }

    const seq = parseMermaidDiagram([
      "sequenceDiagram",
      "  Lead->>Coder: Implement MVP",
      "  Coder-->>Lead: Report ready",
    ].join("\n"));
    expect(seq?.kind).toBe("sequence");

    const state = parseMermaidDiagram([
      "stateDiagram-v2",
      "  [*] --> Draft",
      "  Draft --> Accepted : approve",
    ].join("\n"));
    expect(state?.kind).toBe("state");

    const doc = [
      "```mermaid",
      "flowchart LR",
      "  A[Lead] -->|dispatch| B(Coder)",
      "  B --> C[(Database)]",
      "```",
    ].join("\n");

    const { container } = render(<AgentContentCanvas text={doc} onCopy={vi.fn()} />);
    expect(container.querySelector("svg.agent-diagram-svg")).toBeTruthy();
    expect(screen.getByText("Lead")).toBeTruthy();
    expect(screen.getByText("Coder")).toBeTruthy();

    // Switch to Source mode and back to Preview
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(container.querySelector("svg.agent-diagram-svg")).toBeNull();
    expect(container.textContent).toContain("flowchart LR");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(container.querySelector("svg.agent-diagram-svg")).toBeTruthy();
  });

  it("renders inline images with lightbox, math/citations, disclosures, nested lists, and unified TurnRenderer thinking + tool traces", () => {
    const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const doc = [
      "<thinking>",
      "Double-checking index selectivity.",
      "</thinking>",
      "",
      "Complexity is $O(n \\log n)$ and cost is $100 [1].",
      "",
      "$$",
      "E = mc^2",
      "$$",
      "",
      "- Parent item",
      "  - Nested child item",
      "",
      `![Verification Screenshot](${tinyPng})`,
    ].join("\n");

    const { container } = render(<AgentContentCanvas text={doc} onCopy={vi.fn()} />);
    expect(container.querySelector(".agent-renderer-disclosure")).toBeTruthy();
    expect(container.querySelector(".agent-renderer-math-inline")?.textContent).toBe("O(n \\log n)");
    expect(container.textContent).toContain("$100");
    expect(container.querySelector(".agent-renderer-citation")?.textContent).toBe("1");
    expect(container.querySelector(".agent-renderer-math-block")?.textContent).toContain("E = mc^2");
    expect(container.querySelector(".agent-renderer-list--nested li")?.textContent).toBe("Nested child item");

    // Click image to open fullscreen lightbox (ModalSurface native dialog)
    fireEvent.click(screen.getByRole("button", { name: "Verification Screenshot" }));
    const dialog = screen.getByRole("dialog", { name: "Verification Screenshot" });
    expect(dialog).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Verification Screenshot" })).toBeNull();

    // Unified MessageBlock turn renderer persists collapsed thinking + tool trace after completion
    const blocks = buildTurnMessageBlocks(
      {
        responseText: "All checks passed.",
        thinkingText: "Reviewed diff fingerprint and test output.",
        toolsUsed: ["nodal_plan_upsert", "rg -n foo", "git status"],
        durationMs: 4200,
        errorMessage: null,
        status: "completed",
        startedAt: "2026-12-02T00:00:00Z",
        completedAt: "2026-12-02T00:00:04Z",
      },
      null,
    );
    expect(blocks.map((b) => b.type)).toEqual(["thinking", "tool_trace", "markdown"]);

    render(<AgentTurnRenderer blocks={blocks} onCopy={vi.fn()} />);
    const thinkingBtn = screen.getByRole("button", { name: /Thought for 4\.2s/ });
    expect(thinkingBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(thinkingBtn);
    expect(screen.getByText("Reviewed diff fingerprint and test output.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tool activity · 3" }));
    expect(screen.getByText("Update Plan")).toBeTruthy();
    expect(screen.getByText("All checks passed.")).toBeTruthy();
  });

  it("updates the same command disclosure from streaming to saved history", () => {
    const running = {
      id: "agy:1",
      category: "command_execution",
      label: "run_command",
      phase: "running",
      detail: "false",
    } as const;
    const live = buildTurnMessageBlocks({}, {
      text: "", thinkingText: "", toolsUsed: ["run_command"], toolActivities: [running], startedAtMs: 0,
    });
    const { rerender } = render(<AgentTurnRenderer blocks={live} onCopy={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Run command Running" }));
    expect(screen.getByText("false")).toBeVisible();
    expect(screen.queryByText("run_command")).toBeNull();

    const stored = buildTurnMessageBlocks({
      responseText: "Done checking.",
      toolsUsed: ["run_command"],
      toolActivities: [{ ...running, phase: "failed", exitCode: 1 }],
    }, null);
    rerender(<AgentTurnRenderer blocks={stored} onCopy={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Run command Failed" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Exit code 1")).toBeVisible();
    expect(screen.getByText("Done checking.")).toBeVisible();

    const legacy = buildTurnMessageBlocks({ toolsUsed: ["read_file", "run_command"] }, null);
    rerender(<AgentTurnRenderer blocks={legacy} onCopy={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Tool activity · 2" })).toBeVisible();
    expect(screen.getByText("Read file")).toBeVisible();
    expect(screen.getAllByText("Result unavailable")).toHaveLength(2);
    expect(screen.queryByText("Exit code 1")).toBeNull();
  });

  it("avoids inline math & citation false positives, handles nested mixed lists, disclosures, images, and advanced Mermaid syntax", () => {
    // 1. Inline math & citation guardrails
    const proseDoc = [
      "Use $HOME/$USER, PATH=$HOME/bin:$PATH, costs $10-$20, awk '$1+$2', ${a}/${b}, and \\$100.",
      "",
      "Check arr[0], items[1], rows[12].id, and [1]: https://example.com.",
      "",
      "Inline display math $$E = mc^2$$ stays clean.",
    ].join("\n");
    const { container: proseContainer } = render(<AgentContentCanvas text={proseDoc} onCopy={vi.fn()} />);
    const mathNodes = Array.from(proseContainer.querySelectorAll(".agent-renderer-math-inline")).map((n) => n.textContent);
    expect(mathNodes).toEqual(["E = mc^2"]);
    expect(proseContainer.querySelectorAll(".agent-renderer-citation")).toHaveLength(0);
    expect(proseContainer.textContent).toContain("$HOME/$USER");
    expect(proseContainer.textContent).toContain("$100");

    // 2. Trailing text after </thinking>, single-line <details><summary>, and Markdown inside <details>
    const disclosureDoc = [
      "<thinking>Step A</thinking>Final answer follows.",
      "",
      "<details><summary>Logs</summary>",
      "```ts",
      "const tag = '</details>';",
      "```",
      "</details>",
    ].join("\n");
    const disclosureBlocks = parseAgentDocument(disclosureDoc);
    expect(disclosureBlocks[0]).toMatchObject({ type: "disclosure", kind: "thinking", body: "Step A", unclosed: false });
    expect(disclosureBlocks[1]).toEqual({ type: "paragraph", lines: ["Final answer follows."] });
    expect(disclosureBlocks[2]).toMatchObject({ type: "disclosure", kind: "details", summary: "Logs", unclosed: false });
    const { container: discContainer } = render(<AgentContentCanvas text={disclosureDoc} onCopy={vi.fn()} />);
    expect(discContainer.querySelector(".agent-renderer-disclosure .agent-code-card")).toBeTruthy();

    // 3. Mixed ordered + nested unordered list preserves genuine <ol> -> <ul> tree
    const mixedListDoc = [
      "1. Step one",
      "   - Detail A",
      "   - Detail B",
      "2. Step two",
    ].join("\n");
    const { container: listContainer } = render(<AgentContentCanvas text={mixedListDoc} onCopy={vi.fn()} />);
    const topOlItems = listContainer.querySelectorAll("ol.agent-renderer-list > li");
    expect(topOlItems).toHaveLength(2);
    expect(topOlItems[0].querySelectorAll("ul.agent-renderer-list--nested > li")).toHaveLength(2);

    // 4. Image syntax with titles, angle brackets, and parenthesized filenames
    expect(parseAgentDocument('![Chart](./chart.png "Revenue")')).toEqual([
      { type: "image", alt: "Chart", src: "./chart.png" },
    ]);
    expect(parseAgentDocument("![Shot](<screenshots/my shot.png>)")).toEqual([
      { type: "image", alt: "Shot", src: "screenshots/my shot.png" },
    ]);
    expect(parseAgentDocument("![Shot](screenshots/page_(1).png)")).toEqual([
      { type: "image", alt: "Shot", src: "screenshots/page_(1).png" },
    ]);

    // 5. Mermaid chained edges, class shorthand, hyphenated inline labels, cycles, undirected edges, Sequence activation, State LR
    const chainedFlow = parseMermaidDiagram([
      "flowchart LR",
      "  A[Start]:::active --> B[Mid] -->|ok| C[End]",
      "  B -- non-blocking --> C",
      "  C --- D[Note]",
      "  B --> A",
      "  B -->|retry| B",
    ].join("\n"));
    expect(chainedFlow?.kind).toBe("flowchart");
    if (chainedFlow?.kind === "flowchart") {
      expect(chainedFlow.nodes.map((n) => n.id)).toEqual(["A", "B", "C", "D"]);
      expect(chainedFlow.edges.some((e) => e.from === "B" && e.to === "C" && e.label === "non-blocking")).toBe(true);
      expect(chainedFlow.edges.some((e) => e.from === "C" && e.to === "D" && e.arrowless)).toBe(true);
      expect(chainedFlow.edges.some((e) => e.from === "B" && e.to === "A" && e.isBackEdge)).toBe(true);
      // Cycle must not collapse A, B, C onto the same x coordinate
      const nodeA = chainedFlow.nodes.find((n) => n.id === "A")!;
      const nodeB = chainedFlow.nodes.find((n) => n.id === "B")!;
      const nodeC = chainedFlow.nodes.find((n) => n.id === "C")!;
      expect(nodeA.x).toBeLessThan(nodeB.x);
      expect(nodeB.x).toBeLessThan(nodeC.x);
    }

    const seqAct = parseMermaidDiagram([
      "sequenceDiagram",
      "  Client->>+Server: Request",
      "  alt valid",
      "    Server-->>-Client: 200 OK",
      "  end",
    ].join("\n"));
    expect(seqAct?.kind).toBe("sequence");
    if (seqAct?.kind === "sequence") {
      expect(seqAct.messages.filter((m) => m.kind !== "divider")).toHaveLength(2);
      expect(seqAct.messages.some((m) => m.kind === "divider" && m.label.includes("alt"))).toBe(true);
    }

    const stateLr = parseMermaidDiagram([
      "stateDiagram-v2",
      "  direction LR",
      "  [*] --> Ready",
    ].join("\n"));
    expect(stateLr?.kind).toBe("state");
    if (stateLr?.kind === "state") {
      expect(stateLr.direction).toBe("LR");
    }
  });

  it("renders @nodalstudio/agent-renderer completely standalone with built-in defaults and ZH messages", () => {
    const blocks = buildTurnMessageBlocks(
      {
        responseText: "```mermaid\nflowchart LR\n  A[输入] --> B[输出]\n```",
        thinkingText: "验证独立包零宿主依赖渲染。",
        toolsUsed: ["read_file", "rg"],
        durationMs: 2500,
      },
      null,
    );
    const { container } = render(
      <AgentRendererProvider adapter={{ messages: DEFAULT_RENDERER_MESSAGES_ZH }}>
        <StandaloneAgentTurnRenderer blocks={blocks} onCopy={vi.fn()} />
        <StandaloneAgentContentCanvas text="> [!NOTE]\n> 独立渲染器工作正常。" onCopy={vi.fn()} />
      </AgentRendererProvider>,
    );
    expect(screen.getByRole("button", { name: /已思考 2\.5s/ })).toBeTruthy();
    expect(screen.getByText("已执行 2 项工具调用")).toBeTruthy();
    expect(container.querySelector("svg.agent-diagram-svg")).toBeTruthy();
    expect(screen.getByText("流程图")).toBeTruthy();
    expect(screen.getByText("说明")).toBeTruthy();
  });
});
