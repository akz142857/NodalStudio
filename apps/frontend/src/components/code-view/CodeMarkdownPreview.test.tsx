// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMermaidDiagram } from "@nodalstudio/agent-renderer";
import type { ReactNode } from "react";
import { I18nProvider, useI18n } from "../../i18n";
import { CodeMarkdownPreview, MarkdownContent } from "./CodeMarkdownPreview";

function TestI18n({ preference, children }: { preference: "en" | "zhCn"; children: ReactNode }) {
  const i18n = useI18n(preference);
  return <I18nProvider value={i18n}>{children}</I18nProvider>;
}

afterEach(cleanup);

const SUBGRAPH_FLOWCHART = [
  "flowchart TD",
  '  subgraph DEV["开发者（本机）"]',
  '    D1["修改 OpenAPI 文档<br/>升 x-opsi-app.version<br/>按需增改评估用例"]',
  '    D3["Console 预览中下载工具清单（A2）"]',
  '    D4["本地 boteval run<br/>10 个用例 × 3 次"]',
  '    D5["本地 boteval approve-app<br/>写入 approvals.json 与报告"]',
  "  end",
  '  subgraph GH["GitHub"]',
  '    G1["PR：文档 + 用例 + 批准记录<br/>评审、合并"]',
  "  end",
  '  subgraph OPS["运维"]',
  '    R1["发布 Platform<br/>（镜像带上文档、用例、批准）"]',
  "  end",
  '  subgraph CON["生产 Console（管理员）"]',
  '    C1["上传文档预览<br/>（只看，不导入）"]',
  '    C2["导入镜像自带的文档"]',
  '    C3["安装或升级"]',
  "  end",
  "  D1 --> C1 --> D3 --> D4 --> D5 --> G1 --> R1 --> C2 --> C3",
].join("\n");

describe("CodeMarkdownPreview Mermaid rendering", () => {
  it("parses subgraphs and multiline <br/> labels into non-overlapping clusters", () => {
    const model = parseMermaidDiagram(SUBGRAPH_FLOWCHART);
    expect(model?.kind).toBe("flowchart");
    if (!model || model.kind !== "flowchart") return;

    expect(model.nodes).toHaveLength(9);
    expect(model.edges).toHaveLength(8);
    expect(model.subgraphs).toHaveLength(4);
    expect(model.subgraphs?.map((sg) => sg.label)).toEqual([
      "开发者（本机）",
      "GitHub",
      "运维",
      "生产 Console（管理员）",
    ]);

    const d1 = model.nodes.find((node) => node.id === "D1");
    expect(d1?.label).toBe("修改 OpenAPI 文档\n升 x-opsi-app.version\n按需增改评估用例");
    expect(d1?.height).toBeGreaterThan(50);

    // Verify subgraph bounding boxes never overlap each other
    const sgs = model.subgraphs ?? [];
    for (let i = 0; i < sgs.length; i += 1) {
      for (let j = i + 1; j < sgs.length; j += 1) {
        const a = sgs[i];
        const b = sgs[j];
        const overlaps =
          a.x < b.x + b.width
          && a.x + a.width > b.x
          && a.y < b.y + b.height
          && a.y + a.height > b.y;
        expect(overlaps).toBe(false);
      }
    }
  });

  it("renders mermaid fenced blocks as interactive SVG diagrams in CodeMarkdownPreview", () => {
    const onCopy = vi.fn();
    const markdown = [
      "## 2.1 现在（A1、A2 合入后）",
      "",
      "```mermaid",
      SUBGRAPH_FLOWCHART,
      "```",
      "",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");

    const { container } = render(
      <TestI18n preference="zhCn">
        <CodeMarkdownPreview
          text={markdown}
          heading={<span>app-online-eval-plan.md</span>}
          onCopy={onCopy}
        />
      </TestI18n>,
    );

    const svg = container.querySelector("svg.agent-diagram-svg");
    expect(svg).toBeTruthy();
    expect(container.querySelectorAll(".agent-diagram-subgraph")).toHaveLength(4);
    expect(container.querySelectorAll(".agent-diagram-node")).toHaveLength(9);
    expect(container.querySelectorAll(".agent-diagram-edge")).toHaveLength(8);

    // Multiline <br/> labels render via <tspan> without leaking literal "<br/>"
    expect(svg?.textContent).not.toContain("<br/>");
    expect(svg?.querySelectorAll("tspan").length).toBeGreaterThanOrEqual(9);

    // Normal fenced code blocks now render via the unified syntax-highlighted code card
    expect(container.querySelectorAll(".agent-code-card")).toHaveLength(1);

    // Preview/Source toggle switches between SVG and source code view
    const sourceBtn = Array.from(container.querySelectorAll(".agent-code-card-btn"))
      .find((btn) => btn.textContent?.trim() === "源码");
    expect(sourceBtn).toBeTruthy();
    fireEvent.click(sourceBtn!);
    expect(container.querySelector("svg.agent-diagram-svg")).toBeNull();
    expect(container.querySelector(".agent-code-pre")?.textContent).toContain("subgraph DEV");

    const previewBtn = Array.from(container.querySelectorAll(".agent-code-card-btn"))
      .find((btn) => btn.textContent?.trim() === "预览");
    expect(previewBtn).toBeTruthy();
    fireEvent.click(previewBtn!);
    expect(container.querySelector("svg.agent-diagram-svg")).toBeTruthy();
  });

  it("supports mmd alias and falls back cleanly for unsupported Mermaid diagram types", () => {
    const onCopy = vi.fn();
    const markdown = [
      "```mmd",
      "sequenceDiagram",
      "  Dev->>Console: 上传文档<br/>预览",
      "  Console-->>Dev: 返回工具清单",
      "```",
      "",
      "```mermaid",
      "pie title Unsupported fallback",
      '  "A" : 40',
      '  "B" : 60',
      "```",
    ].join("\n");

    const { container } = render(
      <TestI18n preference="en">
        <MarkdownContent text={markdown} onCopy={onCopy} />
      </TestI18n>,
    );

    const svgs = container.querySelectorAll("svg.agent-diagram-svg");
    expect(svgs).toHaveLength(1);
    expect(svgs[0].textContent).not.toContain("<br/>");
    expect(svgs[0].textContent).toContain("上传文档 预览");
    // Unsupported pie diagram falls back to a clean code card instead of crashing
    expect(container.querySelector(".agent-code-card .agent-code-pre")?.textContent).toContain("pie title Unsupported fallback");
  });
});

describe("MarkdownContent GitHub HTML rendering", () => {
  it("renders GitHub Codex bot comments with hidden HTML comments stripped, nested details/summary, and relative-time", () => {
    const codexComment = [
      '<!-- codex-pull-request-review-summary --> <!-- codex-review-state:v1 {"codereview":{"commitsha":"fd8c030"}} -->',
      "",
      "<details> <summary><strong>Codex Review Summary</strong>: ✅ Completed</summary>",
      "This comment shows the latest Codex review activity on this pull request.",
      "",
      "| Review | Status | Commit | Review trigger |",
      "| --- | --- | --- | --- |",
      '| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-12-07T08:06:22.547882Z">2026-12-07T08:06:22.547882Z</relative-time> | `fd8c030` | PR opened |',
      "",
      "<details> <summary>ℹ️ About Codex in GitHub</summary><br/>",
      "",
      "[Your team has set up Codex](https://example.com/codex). Reviews are triggered when you",
      "",
      "- Open a pull request for review",
      "- Mark a draft as ready",
      "",
      "</details>",
      "",
      "</details>",
    ].join("\n");

    const { container } = render(
      <TestI18n preference="zhCn">
        <MarkdownContent text={codexComment} onCopy={vi.fn()} allowRemoteImages={false} />
      </TestI18n>,
    );

    const text = container.textContent ?? "";
    expect(text).not.toContain("codex-pull-request-review-summary");
    expect(text).not.toContain("codex-review-state");
    expect(text).not.toContain("<details>");
    expect(text).not.toContain("</details>");
    expect(text).not.toContain("<summary>");
    expect(text).not.toContain("<relative-time");
    expect(text).not.toContain("<br/>");

    const detailsEls = container.querySelectorAll("details.agent-renderer-disclosure");
    expect(detailsEls).toHaveLength(2);
    expect(detailsEls[0].querySelector("summary strong")?.textContent).toBe("Codex Review Summary");
    expect(detailsEls[0].contains(detailsEls[1])).toBe(true);
    expect(detailsEls[1].querySelector("summary")?.textContent).toContain("About Codex in GitHub");

    const timeEl = container.querySelector("time");
    expect(timeEl?.getAttribute("datetime")).toBe("2026-12-07T08:06:22.547882Z");
    expect(timeEl?.textContent).not.toContain("T08:06:22.547882Z");
    expect(container.querySelector('a[href="https://example.com/codex"]')?.textContent).toBe("Your team has set up Codex");
  });

  it("renders GitHub callouts and unified code cards in document previews", () => {
    const markdown = [
      "> [!WARNING]",
      "> Check migration locks before deploying.",
      "",
      "```sql",
      "SELECT 1;",
      "```",
    ].join("\n");

    const { container } = render(
      <TestI18n preference="zhCn">
        <CodeMarkdownPreview
          text={markdown}
          heading={<span>guide.md</span>}
          onCopy={vi.fn()}
        />
      </TestI18n>,
    );

    expect(container.querySelector('.agent-renderer-callout[data-kind="warning"]')).toBeTruthy();
    expect(container.querySelector(".agent-code-card")).toBeTruthy();
  });

  it("preserves HTML comments inside code spans/blocks, keeps TypeScript generics intact, and blocks unsafe HTML", () => {
    const markdown = [
      "Return `<!-- keep inline -->` and Promise<string> or Map<string, number>.",
      "",
      '<a href="javascript:alert(1)">click</a> <img src="https://evil.example/p.png" alt="tracker" /> <kbd>⌘P</kbd>',
      "",
      "```html",
      "<!-- keep fenced comment -->",
      "```",
    ].join("\n");

    const { container } = render(
      <TestI18n preference="en">
        <MarkdownContent text={markdown} onCopy={vi.fn()} allowRemoteImages={false} />
      </TestI18n>,
    );

    expect(container.textContent).toContain("<!-- keep inline -->");
    expect(container.textContent).toContain("Promise<string>");
    expect(container.textContent).toContain("Map<string, number>");
    expect(container.querySelector(".agent-code-line-text")?.textContent).toBe("<!-- keep fenced comment -->");
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("kbd")?.textContent).toBe("⌘P");
  });
});
