# 07 — 跨系统一致性测试向量（Golden Conformance Suite）

任何外部系统在移植或接入本渲染系统后，均应通过以下 25 项核心验收向量，确保行为与 `@nodalstudio/agent-renderer` 100% 对齐。

## A. 流式容错与块解析（7 项）

| # | 输入样例 | 期望行为 |
| :--- | :--- | :--- |
| A1 | ```` ```ts\nconst x = 1; ````（未闭合） | 产出 `{ type: "code", language: "ts", unclosed: true }`，显示流式状态点 |
| A2 | ```` ```mermaid\nflowchart LR\n  A --> B ````（未闭合） | 产出 `{ type: "diagram", unclosed: true }`，UI 降级为高亮代码块；闭合后自动切为 SVG |
| A3 | `<thinking>Step A</thinking>Final answer.` | 产出 `disclosure(thinking, "Step A")` **与** `paragraph("Final answer.")`，不丢字 |
| A4 | `<details><summary>Logs</summary>\n\`\`\`ts\nconst s = "</details>";\n\`\`\`\n</details>` | 代码块内 `</details>` 不提前截断；正文递归渲染出 `CodeBlockCard` |
| A5 | `1. Step one\n   - Detail A\n   - Detail B\n2. Step two` | 外层 `<ol>` 仅 2 个直接 `<li>`（序号 1、2），第一项内嵌 `<ul class="agent-renderer-list--nested">` 含 2 项 |
| A6 | `![Chart](./chart.png "Revenue")` / `![Shot](<a b.png>)` / `![Shot](page_(1).png)` | 分别提取 `src` 为 `./chart.png`、`a b.png`、`page_(1).png` |
| A7 | `$$a = 1$$ and $$b = 2$$` | 不贪婪合并为单块 display math，退回段落行内解析出两段独立行内公式 |

## B. 行内防误判守卫（6 项）

| # | 输入样例 | 期望行为 |
| :--- | :--- | :--- |
| B1 | `Use $HOME/$USER, PATH=$HOME/bin:$PATH, costs $10-$20, awk '$1+$2', ${a}/${b}, \$100.` | **0 个**行内数学节点；`\$100` 渲染为字面 `$100` |
| B2 | `Complexity is $O(n \log n)$ and $$E = mc^2$$.` | 产出 2 个 `.agent-renderer-math-inline`：`O(n \log n)` 与 `E = mc^2` |
| B3 | `Check arr[0], items[1], rows[12].id, and [1]: https://example.com.` | **0 个** `.agent-renderer-citation` 角标 |
| B4 | `Cost is $100 [1].` | 产出 1 个 `.agent-renderer-citation`（内容 `1`），保留句末 `.` |
| B5 | `Python __init__ and __main__` | 不误触发粗体 |
| B6 | `[bad](javascript:alert(1))` / `[bad](//evil.com)` | 拒绝渲染为 `<a>` 链接 |

## C. 离线 Mermaid SVG 布局（6 项）

| # | 输入样例 | 期望行为 |
| :--- | :--- | :--- |
| C1 | `flowchart LR\n  A[Start]:::active --> B[Mid] -->|ok| C[End]` | 解析 3 节点（A/B/C）与 2 边，剥离 `:::active` |
| C2 | `flowchart LR\n  B -- non-blocking --> C\n  C --- D` | 保留含连字符标签 `non-blocking`；`C --- D` 标记 `arrowless: true` 不绘箭头 |
| C3 | `flowchart LR\n  A --> B\n  B --> C\n  B --> A` | `B --> A` 标记 `isBackEdge: true`；`A.x < B.x < C.x`，不塌缩至同层 |
| C4 | `flowchart TD\n  A -->|retry| A` | 绘制外侧自环弧，标签清晰可见不被节点遮挡 |
| C5 | `sequenceDiagram\n  Client->>+Server: Req\n  alt ok\n    Server-->>-Client: 200\n  end` | 识别激活后缀消息 2 条 + `alt: ok` 分隔带 |
| C6 | `stateDiagram-v2\n  direction LR\n  [*] --> Ready` | 解析 `direction === "LR"` |

## D. 状态稳定、无障碍与安全（6 项）

| # | 场景 | 期望行为 |
| :--- | :--- | :--- |
| D1 | 流式先到 `delta` 后到 `tool` | `AgentTurnRenderer` 按类型稳定 key（`markdown-0` 不变），不重挂载 `AgentContentCanvas` |
| D2 | `ImageBlockCard` 动态切换 `src` | 旧图/失败态立即清零，无脏图闪现与残留 Lightbox |
| D3 | 外层阅读器内打开图片/图表 Lightbox 后按 `Esc` | 仅关闭 Lightbox，外层阅读器保持打开，焦点恢复至原触发按钮 |
| D4 | 无 `alt` 的 Base64 图片打开 Lightbox | 标题栏显示本地化 `"Image Preview"` / `"图片预览"`，不显示 Base64 原文 |
| D5 | 后端读取 `../../etc/passwd.png`、`\\evil\s\a.png`、`file://evil/a.png`、逃逸软链、伪造 `.png` 文本 | 全部拒绝；越界/UNC/远程 authority 统一返回 `permission_denied::` |
| D6 | 出站同步 `agent_run` 含超长 `thinkingText` | 出站剔除 `thinkingText`，入站保留本机值或对远端值截断 |
