# @nodalstudio/agent-renderer — Portable Specification & Reference Code (v1.0.0)

> **Auto-generated Single-File Portable Spec** — DO NOT edit manually.
> Generated from `packages/agent-renderer/src/` and `docs/specs/agent-renderer/01..07` via `pnpm docs:export-renderer-spec`.
>
> **Purpose**: Feed this single Markdown document to any external repository, design team, or AI coding agent to adopt or re-implement NodalStudio's offline-first, Apple HIG flat editorial Agent Rendering System with 100% behavioral parity.


## Package Source Manifest

| Module | Lines |
| :--- | ---: |
| `packages/agent-renderer/src/block-parser.ts` | 780 |
| `packages/agent-renderer/src/mermaid-parser.ts` | 1303 |
| `packages/agent-renderer/src/message-blocks.ts` | 133 |
| `packages/agent-renderer/src/shell-utils.ts` | 107 |
| `packages/agent-renderer/src/host-adapter.tsx` | 349 |
| `packages/agent-renderer/src/ModalSurface.tsx` | 87 |
| `packages/agent-renderer/src/CodeBlockCard.tsx` | 219 |
| `packages/agent-renderer/src/DiagramBlockCard.tsx` | 883 |
| `packages/agent-renderer/src/ImageBlockCard.tsx` | 150 |
| `packages/agent-renderer/src/AgentLink.tsx` | 91 |
| `packages/agent-renderer/src/AgentContentCanvas.tsx` | 1047 |
| `packages/agent-renderer/src/AgentTurnRenderer.tsx` | 136 |
| `packages/agent-renderer/src/agent-renderer.css` | 1170 |
| `packages/agent-renderer/src/tokens-default.css` | 105 |
| `packages/agent-renderer/src/core.ts` | 42 |
| `packages/agent-renderer/src/index.ts` | 29 |


---

# 01 — 协议、统一块模型与状态不变式

## 1. 两层内容模型（对标 Anthropic / OpenAI / Apple HIG）

Agent 渲染系统将单轮交互划分为两层正交模型，避免 UI 层直接拼接零散字符串或混用不同供应商的事件格式：

1. **回合块层（`AgentMessageBlock`）**：管理推理过程（`thinking`）、工具轨迹（`tool_trace`）、结构化正文（`markdown`）与错误状态（`error`）的固定有序渲染。
2. **文档块层（`AgentDocBlock`）**：流式安全 Markdown 解析器输出 13 种强类型 AST 块节点，完全通过声明式组件渲染，**严禁 `dangerouslySetInnerHTML`**。

---

## 2. 供应商无关的流式事件协议（NDJSON Normalization）

无论底层接入 Claude Code、Codex、OpenCode、Antigravity 还是自研 HTTP SSE 流，后端驱动层必须将各家私有事件归一为以下 6 种标准事件：

| `kind` | 载荷字段 | 语义 | 前端处理规则 |
| :--- | :--- | :--- | :--- |
| `"session"` | `providerSessionId` | 会话续接 ID | 持久化到当前 session+tool 键，拒绝含 shell 注入字符的 ID |
| `"thinking"` | `text` | 思考/推理增量或摘要 | 累加至有界思考缓冲（≤ 24,000 字符），去重相同快照 |
| `"tool"` | `toolName`, `toolActivity?` | 工具调用事件 | 工具名称去重，按活动 ID 更新结构化轨迹。两份列表各保留至多 20 项 |
| `"delta"` | `text` | 正文 Markdown 流式增量 | 追加至正文流缓冲，触发增量渲染与闪烁光标 |
| `"done"` | `text?` | 最终完整文本或结束信号 | 若流式增量为空则回落使用 `done.text`；结束并固化 |
| `"error"` | `text` | 失败/取消原因 | 输出结构化 `error` 块，保留已收集的思考与工具轨迹 |

### 多引擎解析踩坑与防重规则
- **Claude Code**：兼容外层 `{"type":"stream_event","event":{"type":"content_block_delta",...}}` 包裹；按单条 assistant 消息记录 `saw_claude_thinking_delta` / `saw_claude_text_delta`，防止流式 delta 后尾随的完整 `assistant` 快照导致思考与正文**双倍重复**。
- **Codex**：从 `item.completed` 的 `reasoning` 提取 `text` 或 `summary[].text` 并补尾随 `\n`。
- **OpenCode**：对 `part.type ∈ {"reasoning", "thinking"}` 若不以 `\n` 结尾则自动补 `\n`，防止多段推理黏连成一行。
- **Antigravity**：`step_type` 必须 `to_ascii_lowercase()` 匹配（兼容大写枚举如 `PLANNER_THOUGHT`）；同一 `step_update` 若已发射 `thought_delta`/`thinking_delta`，则 `text_delta` 分支不得重复发射 `thinking`。
- `AgentCliTurnResult` 返回有界的 `thinkingText`、`toolsUsed` 和 `toolActivities`，供前端在 RPC 结束时固化回合内容。
- Codex 命令输出按活动 ID 接收增量，以完成事件的输出快照为准。每项最多展示 8 KiB 的文本。历史预览从原生会话读取结果，NodalStudio 持久化记录只保留工具元数据。

---

## 3. 核心状态不变式（State Invariants）

1. **按块类型生成稳定 React Key**：
   - Codex 正文按原生消息 ID 生成稳定 key，每条消息拥有自己的 Markdown 边界。通用块按 `block.type` 的独立计数器生成 key。
   - 严禁使用数组索引 `${block.type}-${index}`，否则流式途中新出现 `tool_trace` 会把 `markdown-0` 变成 `markdown-1`，导致整棵 `AgentContentCanvas` 卸载重挂载（丢失代码折叠、Mermaid 视图模式并重复触发图片 IPC）。
2. **空白回复守卫**：
   - `buildTurnMessageBlocks` 必须校验 `replyText.trim()` 非空才生成 `markdown` 块。
   - 外层“复制/转发”动作条同样必须校验 `replyText.trim()` 非空，防止空白气泡挂出无效操作按钮。
3. **有界内存与跨设备同步体量防护**：
   - 内存流式累加、后端结果与本地数据库持久化三处统一对 `thinkingText` 施压上限 `24_000` 字符（超限截断并补 `…`），`toolsUsed` 上限 `20` 项。
   - 跨设备同步出站消毒时**剥离 `thinkingText`**（仅本机留存），入站时保留本机值或对远端值截断（≤ 4,096 字符），防止长推理链撑爆 4 MiB Delta / 16 MiB Checkpoint 同步包。
   - 工具活动可能包含命令参数和本机路径。跨设备同步与便携导出均剥离 `toolActivities`，同步接收端保留该回合的本机活动记录。
4. **活跃请求守卫与异常清理**：
   - 流式事件回调修改任何 `requestId` 映射前，必须校验 `requestId` 仍存在于活跃表内，防止迟到 IPC 事件重新注入已清理的幽灵条目。
   - 初始运行记录持久化（`saveAgentRun(initialRun)`）必须放入 `try { ... } finally { ... }` 内部，避免落盘异常导致活跃锁永久残留。

---

# 02 — 流式安全解析器与行内防误判规范

## 1. 块级解析器（`block-parser.ts`，0 外部依赖）

`parseAgentDocument(raw: string): AgentDocBlock[]` 必须保证**线性扫描、无回溯灾难（ReDoS-free）、对任意截断的流式前缀均能产出合法 AST**。

### 1.1 块类型与优先级

扫描按以下优先级依次匹配，未命中则归入 `paragraph`（直到遇到 `isBlockStarter`）：

1. **代码 / Diff / Mermaid 围栏（```` ``` ```` 或 `~~~`）**：
   - 遵循 CommonMark §4.5：反引号围栏的 info string 禁止包含反引号。
   - `diff`/`patch` → `diff`；`mermaid`/`mmd` → `diagram`；其余 → `code`。
   - 流式未闭合时标记 `unclosed: true`。围栏正文只去掉开栏的容器缩进。四列缩进的独立代码也输出 `code`。
2. **XML 思考披露块（`<thinking>...</thinking>` / `<thought>...</thought>`）**：
   - 扫描闭合标签时必须追踪内部代码围栏状态（围栏内的 `</thinking>` 不提前闭合）。
   - 若闭合标签同行后方存在正文（如 `<thinking>检查完</thinking>结论如下`），**必须将剩余正文回填到当前行继续解析**，严禁丢弃。
3. **HTML 详情披露块（`<details><summary>...</summary>...</details>`）**：
   - 支持单行 `<details><summary>标题</summary>正文</details>`、同行 `<summary>` 及行内 `</details>`。
   - 同样具备代码围栏感知与闭合后同行剩余正文回填。
   - 块级解析将详情正文转成子块，代码、列表和表格沿用同一份文档结构和引用定义。
4. **块级公式（`$$...$$`）**：
   - 单行正则使用非贪婪排除 `/^\$\$((?:(?!\$\$).)+)\$\$$/`，避免 `$$a=1$$ and $$b=2$$` 被错误吞并成一整块。
   - 多行 `$$\n...\n$$` 支持流式 `unclosed: true`。
5. **独立图片块（`![alt](dest)`）**：
   - 使用平衡方括号/圆括号解析（支持 `page_(1).png`）。
   - 自动剥离尖括号 `<path with spaces.png>` 与可选 Markdown 标题 `"Title"` / `'Title'`。
6. **标题**：支持 ATX（`#`..`######`）及 Setext。ATX 剥离尾随闭合 `#`，保留 `# C#` 等合法技术标题。
7. **水平分割线（`---` / `***` / `___`）**。
8. **GFM 表格**：表头与分隔行列数必须一致。表格单元格支持转义管道和行内代码。缺列补空，遇到下一段块结构时结束。
9. **引用与 GitHub Callout**：`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]` 识别为 `callout`，其余为 `blockquote`。引用正文递归保留段落、列表、围栏和子引用。
10. **嵌套有序/无序/任务列表**：
    - 以标记之后的正文缩进为边界，保留列表项的续行、段落、子列表和代码。支持 `1.` 和 `1)`，并保留嵌套有序列表的起始编号。
    - 列表项 AST 直接保存子块。容器递归上限为 12 层，超过上限的内容仍以文本呈现。
11. **参考链接与脚注定义**：块级解析收集定义，行内渲染解析全文的引用并为脚注生成消息内锚点。

---

## 2. 行内渲染器与防误判守卫（`AgentContentCanvas.tsx`）

行内强调、删除线、代码跨度和显式换行由 `@lezer/markdown` 识别。普通源行折叠为软换行。业务链接、公式和安全 HTML 由渲染层处理，行内递归上限为 6。

| 语法 | 精确防误判规则 |
| :--- | :--- |
| **反斜杠转义** | 字符类 `/[\\`*_{}[\]()#+\-.!~|$]/`（**必须包含 `$`**），确保 `\$100` 渲染为字面 `$100` |
| **行内图片 `![alt](src)`** | 优先于 `[label](url)` 匹配；本地路径渲染为可点击文件芯片，外部安全 URL 渲染为链接，Base64 仅显示 `alt` 占位标签，绝不输出裸 `!` 或 Base64 文本 |
| **行内代码 `` `...` ``** | 自动识别仓库路径 `path/to/file.ts:42:5` 与已知数据库表名（可点击定位） |
| **平衡链接 `[label](url)`** | 平衡括号解析；严格校验协议（仅放行 `http:`、`https:`、`mailto:`，拒绝 `javascript:` 与协议相对 `//`）；本地路径与 `file://` 路由至文件打开回调 |
| **粗体与斜体** | 按 CommonMark 的分隔符规则处理混合嵌套与下划线，保留 Python `__init__`、`__main__` 等标识符 |
| **行内 `$$...$$`** | 优先于单 `$` 解析；若为孤立 `$$` 直接消费两个 `$` 避免误落入单 `$` 分支 |
| **行内数学 `$...$`** | 开 `$` 前不能是 `[A-Za-z0-9\\]`，后不能是 `$`/空格；扫描闭 `$` 跳过 `\$` 且禁跨行；闭 `$` 前不能是空格，后不能是 `[A-Za-z0-9_{$]`；排除 `{...}` 模板与 `/^\d[\d,.]*(?:[kKmMbB%]|[-–~/,+(]|$)/` 货币区间 |
| **引用角标 `[1]`** | 仅匹配 `1..99`（拒 `[0]`）；前字符不能是 `[A-Za-z0-9_$\])]`；后方否定前瞻 `(?!\(|\[|:|\.[A-Za-z_]|[A-Za-z0-9_=])`（排除数组下标 `arr[1]`、`rows[12].id`、引用定义 `[1]: url`，保留句末 `[1].`） |

---

## 3. 产物提取联动规则

任何基于 `parseAgentDocument` 做右侧产物归集（文件、数据表、SQL、Shell 命令、任务清单）的系统，必须：
- 扫描列表项、引用和 Callout 的子块。对 `block.type === "disclosure"` 且 `block.kind === "details"` 递归解析 `block.body`（深度 `< 2`），折叠思考内容留在消息内。
- 对 `block.type === "image"` 且非 `data:`/`blob:`/`http(s):`/`javascript:` 的本地路径，归集进文件产物列表。

---

# 03 — 离线 Mermaid SVG 引擎与媒体 Lightbox 规范

## 1. 零依赖离线 Mermaid 解析与布局（`mermaid-parser.ts`）

受限于桌面端严格 CSP（禁止动态加载外部 CDN、禁止 `eval`/不可信内联脚本），渲染系统内置了一套**完全离线、纯 TypeScript、零第三方依赖**的 Mermaid 解析与 SVG 布局引擎。

### 1.1 支持的 4 大图表家族

| 图表类型 | 头声明 | 支持语法与布局特性 |
| :--- | :--- | :--- |
| **Flowchart** | `flowchart TD/TB/BT/LR/RL`、`graph ...` | 6 种节点形状（矩形/圆角/菱形/圆柱/胶囊/圆点）、顶层 `;` 多语句、链式边 `A --> B -->|ok| C`、`&` 扇出/扇入、`:::class` 简写、含连字符行内标签 `A -- non-blocking --> B`、`---`/`-.-` 无箭头边、DFS 破环分层布局、回边外绕与自环弧 |
| **State** | `stateDiagram`、`stateDiagram-v2` | `[*]` 启停圆点、`state "描述" as ID`、支持 `direction LR/RL/TD/TB/BT` 方向切换 |
| **Sequence** | `sequenceDiagram` | `participant`/`actor ... as ...`、实线/虚线消息、激活后缀 `->>+`/`-->>-`、自调用环、动态列间距与最右自环 viewBox 扩展、`alt`/`else`/`opt`/`loop`/`Note` 分隔带 |
| **ER** | `erDiagram` | 实体属性块（`type name PK|FK|UK`）、网格布局、盒边框交点路由、跨实体/并行曲线避让、自关联环、两端基数标注（`1`/`0..1`/`1..*`/`0..*`）及顶层关系标签（永不被实体框遮挡） |

> **优雅降级原则**：凡遇到未支持的 Mermaid 图表类型（如 `gantt`、`pie`、`gitGraph`）或流式 `unclosed: true`，`parseMermaidDiagram` 返回 `null`，`DiagramBlockCard` 自动降级渲染为语法高亮 `CodeBlockCard`，绝不报错或白屏。

### 1.2 SVG 渲染与排版铁律（`DiagramBlockCard.tsx`）

1. **多图 Marker ID 隔离**：每个 SVG 实例必须通过 React `useId()` 生成独立 `<marker id>`（如 `${markerId}-inline` 与 `${markerId}-full`），防止同页渲染多张图表时箭头 ID 冲突。
2. **CJK 感知宽度与安全截断**：
   - 使用 `estimateTextWidth(text, mono)`（ASCII `7.4px`/等宽 `7.6px`，CJK `13px`/等宽 `13.5px`）统一计算节点宽度、ER 属性宽度与边标签胶囊宽度。
   - 所有文本经 `truncateSvgLabel(text, budget)` 截断加 `…`，并在截断时附带 `<title>{fullText}</title>` 原生提示。
   - 菱形节点因斜边收窄，文本宽度预算按 `width * 0.68 - 12` 计算。
3. **几何洁净度**：
   - 数据库圆柱体使用开放顶部 `<path>` 车身 + 顶部 `<ellipse>`，避免顶部横线穿透椭圆。
   - ER 实体头部使用仅上圆角 `<path>`，并在最上层补绘统一外框 `.agent-diagram-er-frame`，消除头部底部圆角缺口。
4. **状态按 `code` 隔离**：`viewMode`（`preview` / `source`）与 `fullscreen` 绑定到当前 `code` 字符串，切图或流式内容变动时自动归零，不残留幽灵 `Escape` 监听。

---

## 2. 图片预览与全屏 Lightbox 规范（`ImageBlockCard.tsx` & `ModalSurface.tsx`）

### 2.1 图片来源白名单
- **允许直接内联**：仅 `data:image/(png|jpeg|jpg|webp|gif);base64,...` 与 `blob:...`；**严格排除 `data:image/svg+xml`**。
- **允许通过宿主回调加载**：本地栅格路径（剥离 `?query` / `#fragment` 与 `file://` 后扩展名为 `.png/.jpg/.jpeg/.webp/.gif`），调用 `resolveLocalImage(worktreePath, src)` 获取安全的 Base64 Data URI。
- **降级卡片**：远程 `http(s)://`（受严 CSP 拦截）、`.svg` 或加载失败时，展示干净的文档回退卡片，提供 `onOpenFilePath` 跳转。

### 2.2 零残留状态与原生顶层弹窗
- 异步加载结果与弹窗状态以 `requestKey = \`${worktreePath ?? ""}\0${trimmedSrc}\`` 标记，Props 变化瞬间清除旧图与失败态。
- 全屏 Lightbox 标题遇到无 `alt` 的 Base64 URI 时显示本地化 `"Image Preview"` / `"图片预览"`，绝不把数万字符 Base64 原文吐进标题栏。
- **强制使用原生 `<dialog>.showModal()`（`ModalSurface`）**：
  - 自动进入浏览器 Top Layer，无视外层 `z-index` 层叠上下文；
  - 当 Lightbox 在外层抽屉/阅读器内打开时，按 `Escape` **仅关闭最顶层 Lightbox**，绝不误关外层模态框；
  - 自动聚焦 `[data-modal-focus]`（关闭按钮），支持 Tab 焦点陷阱，关闭后自动恢复焦点至原触发按钮。

---

# 04 — 宿主适配器规范与跨端接入指南

`@nodalstudio/agent-renderer` 通过 `AgentRendererProvider` 将渲染引擎与宿主环境彻底解耦，仅保留 **5 个可选适配点**，未提供时全部回落内置默认实现（英文文案 + 12 个零依赖 SVG 图标 + 纯文本代码块 + 内置紧凑工具条）。

## 1. 宿主适配接口总览

| 适配点 | 字段 | 默认行为 | 宿主何时需要覆盖 |
| :--- | :--- | :--- | :--- |
| **国际化文案** | `messages` | 内置 `DEFAULT_RENDERER_MESSAGES_EN`（亦提供 `DEFAULT_RENDERER_MESSAGES_ZH`） | 接入宿主的 `i18next` / `react-intl` / 自定义词典 |
| **图标系统** | `renderIcon` | 内置 `DefaultRendererIcon`（13 个 16×16 线条 SVG） | 统一替换为 Lucide / SF Symbols / 宿主图标组件 |
| **语法高亮** | `highlighter` | 纯文本行号渲染 | 接入 Lezer（CodeMirror）、Shiki、Prism 或 Highlight.js |
| **本地图片加载** | `resolveLocalImage` | 仅支持 `data:`/`blob:`，本地路径降级卡片 | 桌面端（Tauri/Electron）或带文件代理接口的 Web 端 |
| **工具轨迹条** | `renderToolTrace` | 有结构化活动时显示活动标签，其余情况显示工具名称 | 需要与宿主多智能体编排状态、点击跳转日志联动 |

`renderToolTrace(tools, running, activities?)` 的第三个参数为可选的 `AgentToolActivity[]`，包含活动 ID、标签和执行状态。

---

## 2. 跨平台接入模板

### 2.1 Tauri 桌面端（NodalStudio 生产级参考）
- 详见 [`apps/frontend/src/components/agents/renderer/NodalRendererAdapter.tsx`](../../../apps/frontend/src/components/agents/renderer/NodalRendererAdapter.tsx)：
  - `highlighter` 接入 `@codemirror/lang-*` + `@lezer/highlight`（同步缓存命中避免闪烁 + 异步按需懒加载语言包）；
  - `resolveLocalImage` 调用受严格沙盒保护的 Tauri 命令 `read_agent_preview_image`。

### 2.2 Electron 桌面端接入示例
```tsx
// preload.ts: contextBridge.exposeInMainWorld("agentBridge", {
//   readPreviewImage: (root: string | null, src: string) => ipcRenderer.invoke("agent:read-preview-image", root, src),
// });
import "@nodalstudio/agent-renderer/tokens.css";
import "@nodalstudio/agent-renderer/styles.css";
import { AgentRendererProvider, AgentTurnRenderer, DEFAULT_RENDERER_MESSAGES_ZH } from "@nodalstudio/agent-renderer";

const electronAdapter = {
  messages: DEFAULT_RENDERER_MESSAGES_ZH,
  resolveLocalImage: (root: string | null, src: string) =>
    window.agentBridge.readPreviewImage(root, src),
};
```

### 2.3 Web / Next.js + Shiki 接入示例
```tsx
import { codeToTokens } from "shiki";
import { AgentRendererProvider, AgentContentCanvas, type CodeHighlighterAdapter } from "@nodalstudio/agent-renderer";

const shikiHighlighter: CodeHighlighterAdapter = {
  async highlightAsync(code, language) {
    try {
      const { tokens } = await codeToTokens(code, { lang: language as any, theme: "github-dark" });
      return tokens.map((line) => line.map((t) => ({ text: t.content })));
    } catch {
      return null;
    }
  },
};

export function WebAgentView({ markdown }: { markdown: string }) {
  return (
    <AgentRendererProvider adapter={{ highlighter: shikiHighlighter }}>
      <AgentContentCanvas text={markdown} onCopy={(s) => navigator.clipboard.writeText(s)} />
    </AgentRendererProvider>
  );
}
```

### 2.4 非 React 技术栈（Vue / Svelte / SwiftUI / 原生移动端）
直接引入 `@nodalstudio/agent-renderer/core`（0 React/DOM 依赖），复用 `parseAgentDocument`、`parseMermaidDiagram`、`buildTurnMessageBlocks`、`sanitizeShellSnippet`：
- Vue / Svelte：将 `AgentDocBlock[]` 映射为对应框架的 `<template>` 组件；Mermaid `ParsedMermaidDiagram` 已算好全部坐标 `(x, y, width, height)`，直接绑定 `<svg>` 模板即可。
- SwiftUI / Flutter：按照 `01-PROTOCOL_AND_TYPES.md` 与 `02-PARSER_AND_INLINE.md` 的精确契约与 `07-CONFORMANCE_TESTS.md` 的 25+ 回归向量做等行为移植。

---

# 05 — Apple macOS HIG 扁平编辑态视觉与 CSS Token 规范

## 1. 核心视觉原则（Flat Editorial Canvas）

1. **去卡片化、去投影、去冗余元信息**：
   - 助手正文直接落于对话画布之上（`background: transparent; border: 0; box-shadow: none`），阅读视宽收敛在 `max-width: 780px`。
   - 用户气泡采用极轻中性无边框填充（`color-mix(in srgb, var(--ds-text) 5.5%, transparent)`），避免大面积高饱和蓝块抢夺视觉焦点。
   - 代码块、表格、图表统一采用 `1px solid var(--ds-separator)` 细线边界与 1.5%~2.5% 微弱底色，零 `box-shadow`。
   - 行内代码与文件/表引用芯片采用无边框柔底胶囊；Callout 采用左侧 `3px` 语义色竖条，不套四边粗框。
2. **渐进式披露（Progressive Disclosure）**：
   - 思考过程在流式阶段自动展开并显示脉冲圆点，回答完成后默认折叠为单行 `"Thought for 4.2s"` / `"已思考 4.2s"` 轻量披露条，点击可随时展开回看。
   - 长代码块超过 28 行自动折叠，底部提供满宽展开按钮。

---

## 2. 语义 Token 契约与 WCAG AA 对比度红线

> **严格禁令**：
> 1. 禁止使用硬编码十六进制色（`#fff`）与字面像素字号/圆角，全部通过 `--ds-*` 语义 Token 表达。
> 2. **绝不可将 `*-fill` 按钮底色 Token（如 `--ds-accent-fill`、`--ds-positive-fill`）直接用作文字前景色**——深色模式下它们与 `--ds-surface` 的对比度仅 2.3:1~3.0:1，严重违反 WCAG AA。前景色必须使用语义前景 Token（`--ds-accent`、`--ds-positive`、`--ds-warning`、`--ds-danger`）。

| 类别 | 必需 Token | 用途 | 对比度要求 |
| :--- | :--- | :--- | :--- |
| **文字** | `--ds-text`、`--ds-secondary`、`--ds-tertiary` | 正文、次级标签、静息操作按钮 | ≥ 4.5:1（浅/深双主题） |
| **表面** | `--ds-window`、`--ds-surface`、`--ds-subtle`、`--ds-field`、`--ds-hover` | 遮罩、主画布、代码块头、输入、悬停 | 层级可区分、无脏灰 |
| **边框** | `--ds-border`、`--ds-separator` | SVG 节点/生命线/表单、细分割线 | 图形对象 ≥ 3:1 |
| **语义前景** | `--ds-accent`、`--ds-positive`、`--ds-warning`、`--ds-danger` | 链接、徽章文字、状态点、Callout 竖条 | ≥ 4.5:1 |
| **语义柔底** | `--ds-accent-soft`、`--ds-positive-soft`、`--ds-warning-soft`、`--ds-danger-soft` | 状态胶囊/Diff/标签柔底背景 | 不降低内部前景对比度 |
| **实心填充** | `--ds-accent-fill`、`--ds-on-accent` | 选中任务勾选框、流式光标、主按钮 | 仅配 `--ds-on-accent` |
| **排版/圆角/动效** | `--ds-font-mono`、`--ds-text-control`、`--ds-text-caption`、`--ds-weight-medium`、`--ds-weight-emphasis`、`--ds-radius-small/control/dialog/pill`、`--ds-motion-fast`、`--ds-focus-ring`、`--ds-focus-inset` | 统一字体缩放、圆角体系与键盘焦点环 | 支持系统动态字号与高对比度 |

---

## 3. 无障碍与键盘交互铁律

1. **防止 `overflow: hidden` 裁切焦点环**：圆角容器内的满宽按钮（如 `.agent-code-card-expand`）必须使用内嵌焦点环：
   ```css
   outline: var(--ds-focus-ring);
   outline-offset: var(--ds-focus-inset); /* -2px */
   ```
2. **滚动容器居中防截断**：`.agent-diagram-stage` 与 `.agent-lightbox-body` 启用 `overflow: auto` 时，**禁止**写 `align-items: center; justify-content: center`，应对子元素（`.agent-diagram-svg` / `.agent-lightbox-img`）使用 `margin: auto`，确保超宽/超高时顶部与左侧仍可完整滚动。
3. **双轨减少动态效果**：所有动画（流式光标、实时圆点、思考脉冲点）必须同时匹配 `@media (prefers-reduced-motion: reduce)` 与应用内 `:root[data-reduce-motion="true"]`。
4. **语义关联**：`ThinkingBlock` 展开按钮必须绑定 `aria-expanded` 与 `aria-controls={bodyId}`；Lightbox 关闭按钮使用 `data-modal-focus=""` 自动获得初始焦点并在关闭后归还焦点。

---

# 06 — 安全、严格 CSP 与后端图片预览参考实现

Agent 输出属于**不可信外部内容（Untrusted Model Output）**，可能包含提示词注入诱导生成的恶意链接、伪装图片路径或控制字符。渲染系统在前端与后端必须同时建立纵深防御。

## 1. 前端安全红线

1. **零 `dangerouslySetInnerHTML`**：所有 Markdown 文本、代码行、Mermaid SVG 节点文字均作为 React 转义文本渲染。
2. **严格 CSP 策略**：推荐桌面端与 Web 端启用 `img-src 'self' data: blob:`，不加载任意外链追踪像素。
3. **禁止 SVG Data URI**：`ImageBlockCard` 仅放行 `data:image/(png|jpeg|jpg|webp|gif);base64,` 与 `blob:`，严格拒绝 `data:image/svg+xml` 与 `.svg` 文件预览。
4. **终端防注入清洗**：向终端发送 Shell 代码块前必须调用 `sanitizeShellSnippet` / `stripTerminalControlChars`，剥离 CSI/OSC 转义序列（含 `\x1b[201~` bracketed-paste 逃逸）与 C0/C1 控制字节。

---

## 2. 本地图片预览后端安全 7 条红线

若宿主后端暴露 `resolveLocalImage(worktreePath, imagePath)`（如 Tauri Command、Electron IPC 或本地 HTTP 代理），必须全部满足：

1. **服务端白名单根目录校验**：拒绝信任前端任意 `worktreePath`，必须比对服务端已授权的工作区目录列表；**严禁放行 `/tmp` 或 `std::env::temp_dir()`**（防多用户环境与提示词注入窃取临时文件）。
2. **零存在性侧信道与 Windows NTLM 防护**：在触碰磁盘前先拒绝 UNC（`\\` / `//`）与非本机 `file://` authority，纯词法剥离根目录并拒绝越界 `..`，所有越界路径统一返回 `permission_denied`。
3. **RFC 3986 全量解码**：仅对 `file://`（忽略大小写，仅允许 `file:///` 与 `file://localhost/`）执行 UTF-8 percent-decode，拒绝 `%00` 空字节，先剥离 `?query` 与 `#fragment`，Windows 剥离 `/C:/` 前导 `/`。
4. **沙盒书签授权（macOS App Store）**：打开目录前先获取 security-scoped bookmark（如 `file_access::access(root)`）。
5. **抗 TOCTOU 软链逃逸与 FIFO 阻塞**：基于目录句柄（`cap-std::fs::Dir`）逐级 `FollowSymlinks::No` 遍历，最终打开文件时设置 `FollowSymlinks::No` + Unix `OFlags::NONBLOCK`，并对打开后的 fd 校验 `metadata().is_file()`。
6. **有界读取与异步卸载**：使用 `file.take(MAX_PREVIEW_IMAGE_BYTES + 1)`（8 MiB）防止特殊文件或并发写造成 OOM，且在 `spawn_blocking` 后台线程执行。
7. **魔数嗅探而非仅信扩展名**：按前 12 字节验证真实栅格图片头并派生 MIME，拒绝将文本/配置文件改名 `.png` 偷读。

---

## 3. Rust 后端核心参考实现（可复用于 Tauri / Axum / Actix）

```rust
use base64::Engine as _;
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions as CapOpenOptions};
use std::io::Read as _;
use std::path::Path;

const MAX_PREVIEW_IMAGE_BYTES: u64 = 8 * 1024 * 1024;

pub fn sniff_preview_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[..3] == [0xFF, 0xD8, 0xFF] {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// Opens `relative_file` strictly beneath an already-authorized `root_dir` without
/// following symlinks or blocking on FIFOs, caps read at 8 MiB, and validates magic bytes.
pub fn read_bounded_image_data_uri(parent_dir: &Dir, filename: &Path) -> Result<String, String> {
    let before = parent_dir
        .symlink_metadata(filename)
        .map_err(|_| "not_found::Preview image file was not found.".to_string())?;
    if before.file_type().is_symlink() {
        return Err("permission_denied::Symlink preview target rejected.".into());
    }
    if !before.is_file() {
        return Err("invalid_input::Preview target is not a regular file.".into());
    }
    if before.len() > MAX_PREVIEW_IMAGE_BYTES {
        return Err("invalid_input::Image exceeds the 8 MB inline preview limit.".into());
    }

    let mut options = CapOpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits().cast_signed());
    }
    let file = parent_dir
        .open_with(filename, &options)
        .map_err(|_| "io_error::Failed to open preview image file.".to_string())?;
    if !file
        .metadata()
        .map_err(|_| "io_error::Failed to inspect preview image metadata.".to_string())?
        .is_file()
    {
        return Err("invalid_input::Preview target is not a regular file.".into());
    }

    let mut bytes = Vec::with_capacity(usize::try_from(before.len()).unwrap_or(0));
    file.take(MAX_PREVIEW_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "io_error::Failed to read preview image file.".to_string())?;
    if bytes.len() as u64 > MAX_PREVIEW_IMAGE_BYTES {
        return Err("invalid_input::Image exceeds the 8 MB inline preview limit.".into());
    }
    let Some(mime) = sniff_preview_image_mime(&bytes) else {
        return Err("invalid_input::Unsupported image format for preview.".into());
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{mime};base64,{encoded}"))
}
```

---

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

---

# Appendix — Live Tested Reference Code (Synced from `packages/agent-renderer/src/`)

The following modules are embedded directly from the live workspace package so adopting systems can copy-paste exact contracts, host adapters, modal focus isolation, and Light/Dark CSS tokens with zero drift. For the full parser and SVG engine sources (`block-parser.ts`, `mermaid-parser.ts`, `DiagramBlockCard.tsx`, `AgentContentCanvas.tsx`, `agent-renderer.css`), copy directly from `packages/agent-renderer/src/`.

### Turn Message Block Registry (`message-blocks.ts`)

```ts
export interface AgentToolActivity {
  id: string;
  label: string;
  category: string;
  phase: "running" | "completed" | "failed" | "unknown";
  detail?: string;
  detailTruncated?: boolean;
  exitCode?: number;
  output?: string;
  outputTruncated?: boolean;
}

/**
 * Unified Agent Message Block union aligned with Anthropic Content Blocks
 * & OpenAI Responses structured output items, rendered natively via an
 * Apple HIG flat editorial surface.
 */
export type AgentMessageBlock =
  | {
      type: "thinking";
      text: string;
      streaming: boolean;
      durationMs: number | null;
    }
  | {
      type: "tool_trace";
      tools: string[];
      activities?: readonly AgentToolActivity[];
      running: boolean;
    }
  | {
      type: "markdown";
      id?: string;
      text: string;
      streaming: boolean;
    }
  | {
      type: "error";
      message: string;
    };

export interface AgentTurnRunInput {
  responseText?: string | null;
  thinkingText?: string | null;
  toolsUsed?: readonly string[] | null;
  toolActivities?: readonly AgentToolActivity[] | null;
  durationMs?: number | null;
  errorMessage?: string | null;
  status?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface LiveTurnSnapshot {
  text: string;
  thinkingText: string;
  toolsUsed: readonly string[];
  toolActivities?: readonly AgentToolActivity[];
  startedAtMs: number;
}

export function formatTurnDuration(durationMs: number | null | undefined): string | null {
  if (!durationMs || durationMs < 200) return null;
  if (durationMs < 10_000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/**
 * Builds an ordered list of renderable blocks for either a live streaming turn
 * or a persisted historical turn.
 */
export function buildTurnMessageBlocks(
  run: AgentTurnRunInput,
  liveTurn: LiveTurnSnapshot | null,
): AgentMessageBlock[] {
  const blocks: AgentMessageBlock[] = [];
  const isStreaming = Boolean(liveTurn);

  const thinkingText = (liveTurn ? liveTurn.thinkingText : (run.thinkingText ?? "")).trim();
  const toolsUsed = liveTurn ? [...liveTurn.toolsUsed] : [...(run.toolsUsed ?? [])];
  const activities = (liveTurn ? liveTurn.toolActivities : run.toolActivities) ?? undefined;
  const replyText = liveTurn ? liveTurn.text : (run.responseText ?? "");

  let durationMs: number | null = run.durationMs ?? null;
  if (durationMs === null && !isStreaming && run.startedAt && run.completedAt) {
    const start = Date.parse(run.startedAt);
    const end = Date.parse(run.completedAt);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end > start) {
      durationMs = end - start;
    }
  }

  if (thinkingText) {
    blocks.push({
      type: "thinking",
      text: thinkingText,
      streaming: isStreaming && !replyText.trim(),
      durationMs: isStreaming ? null : durationMs,
    });
  }

  if (toolsUsed.length > 0 || activities?.length) {
    blocks.push({
      type: "tool_trace",
      tools: toolsUsed,
      ...(activities?.length ? { activities } : {}),
      running: isStreaming,
    });
  }

  if (replyText.trim()) {
    blocks.push({
      type: "markdown",
      text: replyText,
      streaming: isStreaming,
    });
  }

  if (run.errorMessage) {
    blocks.push({
      type: "error",
      message: run.errorMessage,
    });
  }

  return blocks;
}
```

### Language & Terminal Sanitization Utilities (`shell-utils.ts`)

```ts
const SQL_LANGUAGES = new Set([
  "sql",
  "postgres",
  "postgresql",
  "psql",
  "mysql",
  "sqlite",
  "mariadb",
  "ddl",
  "dml",
  "plsql",
  "tsql",
]);

const SHELL_LANGUAGES = new Set([
  "sh",
  "bash",
  "zsh",
  "shell",
  "console",
  "terminal",
  "fish",
  "shellsession",
]);

const DISPLAY_NAMES: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  sql: "SQL",
  postgres: "PostgreSQL",
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  sqlite: "SQLite",
  rs: "Rust",
  rust: "Rust",
  py: "Python",
  python: "Python",
  go: "Go",
  golang: "Go",
  java: "Java",
  json: "JSON",
  jsonc: "JSON",
  yaml: "YAML",
  yml: "YAML",
  php: "PHP",
  md: "Markdown",
  markdown: "Markdown",
  sh: "Shell",
  bash: "Bash",
  zsh: "Zsh",
  shell: "Shell",
  css: "CSS",
  html: "HTML",
  xml: "XML",
  toml: "TOML",
  mermaid: "Mermaid",
  diff: "Diff",
  patch: "Diff",
};

export interface HighlightedSegment {
  text: string;
  className?: string;
}

export interface CodeHighlighterAdapter {
  /** Optional synchronous lookup for already-loaded language grammars to avoid flash. */
  highlightSync?: (code: string, language: string) => HighlightedSegment[][] | null;
  /** Asynchronous highlighter (e.g. Lezer, Shiki, Prism, Highlight.js). */
  highlightAsync?: (code: string, language: string) => Promise<HighlightedSegment[][] | null>;
}

export function isSqlLanguage(lang: string): boolean {
  return SQL_LANGUAGES.has(lang.trim().toLowerCase());
}

export function isShellLanguage(lang: string): boolean {
  return SHELL_LANGUAGES.has(lang.trim().toLowerCase());
}

export function stripTerminalControlChars(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  // Strip CSI/OSC ANSI escape sequences (including bracketed-paste breakout `\x1b[201~`)
  // and C0/C1 control bytes while preserving `\n` and `\t`.
  // eslint-disable-next-line no-control-regex
  const noAnsi = normalized.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, "");
  // eslint-disable-next-line no-control-regex
  return noAnsi.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function sanitizeShellSnippet(code: string): string {
  return stripTerminalControlChars(code)
    .split("\n")
    .map((line) => line.replace(/^\s*[$%]\s+/, ""))
    .join("\n")
    .trim();
}

export function formatCodeLanguageLabel(language: string): string {
  const key = language.trim().toLowerCase();
  if (!key) return "Plain Text";
  return DISPLAY_NAMES[key] ?? key.toUpperCase();
}
```

### Host Adapter Provider & Default Icons (`host-adapter.tsx`)

```tsx
import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { CalloutKind } from "./block-parser";
import type { MermaidDiagramKind } from "./mermaid-parser";
import type { AgentToolActivity } from "./message-blocks";
import type { CodeHighlighterAdapter } from "./shell-utils";

export type RendererIconName =
  | "copy"
  | "check"
  | "expand"
  | "close"
  | "chevronDown"
  | "codeDocument"
  | "diff"
  | "github"
  | "database"
  | "table"
  | "info"
  | "ai"
  | "warning"
  | "error"
  | "terminal";

export interface AgentRendererMessages {
  diff: string;
  copy: string;
  copied: string;
  wrap: string;
  openInQuery: string;
  sendToTerminal: string;
  collapseCode: string;
  expandCode: (count: number) => string;
  thinkingStreaming: string;
  thoughtFor: (duration: string) => string;
  thoughtSummary: string;
  detailsSummary: string;
  diagramPreview: string;
  diagramSource: string;
  diagramTitle: string;
  diagramKind: Record<MermaidDiagramKind, string>;
  imagePreview: string;
  enterFullscreen: string;
  close: string;
  viewDetails: string;
  toolsUsedLabel: (count: number) => string;
  callout: Record<CalloutKind, string>;
}

export const DEFAULT_RENDERER_MESSAGES_EN: AgentRendererMessages = {
  diff: "Diff",
  copy: "Copy text",
  copied: "Copied",
  wrap: "Wrap",
  openInQuery: "Open in Query",
  sendToTerminal: "Send to Terminal",
  collapseCode: "Collapse code",
  expandCode: (count) => `Show ${count} more lines`,
  thinkingStreaming: "Thinking…",
  thoughtFor: (duration) => `Thought for ${duration}`,
  thoughtSummary: "Reasoning",
  detailsSummary: "Details",
  diagramPreview: "Preview",
  diagramSource: "Source",
  diagramTitle: "Mermaid Diagram",
  diagramKind: {
    flowchart: "Flowchart",
    sequence: "Sequence",
    er: "ER",
    state: "State",
  },
  imagePreview: "Image Preview",
  enterFullscreen: "Full Screen",
  close: "Close",
  viewDetails: "View details",
  toolsUsedLabel: (count) => `${count} tool calls`,
  callout: {
    note: "Note",
    tip: "Tip",
    important: "Important",
    warning: "Warning",
    caution: "Caution",
  },
};

export const DEFAULT_RENDERER_MESSAGES_ZH: AgentRendererMessages = {
  diff: "差异",
  copy: "复制文本",
  copied: "已复制",
  wrap: "换行",
  openInQuery: "在查询中打开",
  sendToTerminal: "发送到终端",
  collapseCode: "收起代码",
  expandCode: (count) => `展开其余 ${count} 行`,
  thinkingStreaming: "正在思考…",
  thoughtFor: (duration) => `已思考 ${duration}`,
  thoughtSummary: "思考过程",
  detailsSummary: "详细信息",
  diagramPreview: "预览",
  diagramSource: "源码",
  diagramTitle: "Mermaid 图表",
  diagramKind: {
    flowchart: "流程图",
    sequence: "时序图",
    er: "ER 图",
    state: "状态图",
  },
  imagePreview: "图片预览",
  enterFullscreen: "全屏",
  close: "关闭",
  viewDetails: "查看详情",
  toolsUsedLabel: (count) => `已执行 ${count} 项工具调用`,
  callout: {
    note: "说明",
    tip: "提示",
    important: "重要",
    warning: "注意",
    caution: "警告",
  },
};

export function DefaultRendererIcon({ name }: { name: RendererIconName }) {
  const props = {
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };

  switch (name) {
    case "copy":
      return (
        <svg {...props}>
          <rect x="5" y="5" width="8" height="8" rx="1.5" />
          <path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" />
        </svg>
      );
    case "check":
      return (
        <svg {...props}>
          <path d="M3.2 8.4 6.5 11.7 12.8 4.8" />
        </svg>
      );
    case "expand":
      return (
        <svg {...props}>
          <path d="M9.5 2.5H13.5V6.5M6.5 13.5H2.5V9.5M13.5 2.5 9.2 6.8M2.5 13.5 6.8 9.2" />
        </svg>
      );
    case "close":
      return (
        <svg {...props}>
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      );
    case "chevronDown":
      return (
        <svg {...props}>
          <path d="M4 6l4 4 4-4" />
        </svg>
      );
    case "codeDocument":
      return (
        <svg {...props}>
          <path d="M4 2h5.5L13 5.5V14H4z" />
          <path d="M9 2v4h4" />
        </svg>
      );
    case "diff":
      return (
        <svg {...props}>
          <rect x="2" y="2" width="12" height="12" rx="2" />
          <path d="M5 6h6M8 3.8v4.4M5 10.8h6" />
        </svg>
      );
    case "github":
      return (
        <svg {...props} viewBox="0 0 24 24">
          <path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.5 5.5 6-.6.6-.6 1.5-.5 2.1V21" />
        </svg>
      );
    case "database":
      return (
        <svg {...props}>
          <ellipse cx="8" cy="4" rx="5" ry="2" />
          <path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4" />
          <path d="M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" />
        </svg>
      );
    case "table":
      return (
        <svg {...props}>
          <rect x="2.2" y="2.5" width="11.6" height="11" rx="1.5" />
          <path d="M2.2 6.2h11.6M6.4 6.2v7.3" />
        </svg>
      );
    case "ai":
      return (
        <svg {...props}>
          <path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6z" />
        </svg>
      );
    case "warning":
      return (
        <svg {...props}>
          <path d="M8 2.5 14 13H2z" />
          <path d="M8 6.5v3M8 11.2h.01" />
        </svg>
      );
    case "error":
      return (
        <svg {...props}>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" />
        </svg>
      );
    case "terminal":
      return (
        <svg {...props}>
          <rect x="2" y="3" width="12" height="10" rx="1.5" />
          <path d="M4.8 6.5 7 8.2 4.8 9.9M8.5 10h2.8" />
        </svg>
      );
    case "info":
    default:
      return (
        <svg {...props}>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M8 7.2v3.6M8 5.1h.01" />
        </svg>
      );
  }
}

export function DefaultToolTraceBar({
  tools,
  running,
  messages,
}: {
  tools: readonly string[];
  running: boolean;
  messages: AgentRendererMessages;
}) {
  if (tools.length === 0) return null;
  return (
    <div className="agent-tool-trace" data-running={running ? "true" : "false"}>
      <span className="agent-tool-trace-label">{messages.toolsUsedLabel(tools.length)}</span>
      <span className="agent-tool-trace-items">
        {tools.slice(0, 6).map((tool, idx) => (
          <code key={`${tool}-${idx}`} className="agent-tool-trace-pill">
            {tool}
          </code>
        ))}
        {tools.length > 6 && <span className="agent-tool-trace-more">+{tools.length - 6}</span>}
      </span>
    </div>
  );
}

type RenderToolTrace = (tools: readonly string[], running: boolean, activities?: readonly AgentToolActivity[]) => ReactNode;

export interface AgentRendererHostAdapter {
  /** Override any UI copy strings; defaults to English (`DEFAULT_RENDERER_MESSAGES_EN`). */
  messages?: Partial<AgentRendererMessages>;
  /** Override built-in SVG icons with your design system's icon component. */
  renderIcon?: (name: RendererIconName) => ReactNode;
  /** Plug in any syntax highlighter (Lezer/CodeMirror, Shiki, Prism, Highlight.js). */
  highlighter?: CodeHighlighterAdapter;
  /** Resolve workspace-local image paths to strict CSP-safe `data:image/*;base64,...` URIs. */
  resolveLocalImage?: (worktreePath: string | null, src: string) => Promise<string>;
  /** Override the default tool activity bar inside `AgentTurnRenderer`. */
  renderToolTrace?: RenderToolTrace;
  /** Open external http(s) links via the host OS (required in desktop webviews where `target="_blank"` is blocked). */
  openExternalUrl?: (url: string) => void;
}

export interface ResolvedAgentRendererHost {
  messages: AgentRendererMessages;
  renderIcon: (name: RendererIconName) => ReactNode;
  highlighter?: CodeHighlighterAdapter;
  resolveLocalImage?: (worktreePath: string | null, src: string) => Promise<string>;
  renderToolTrace: RenderToolTrace;
  openExternalUrl?: (url: string) => void;
}

const DEFAULT_RESOLVED_HOST: ResolvedAgentRendererHost = {
  messages: DEFAULT_RENDERER_MESSAGES_EN,
  renderIcon: (name) => <DefaultRendererIcon name={name} />,
  renderToolTrace: (tools, running, activities) => (
    <DefaultToolTraceBar
      tools={activities?.length ? activities.map((item) => item.label) : tools}
      running={running}
      messages={DEFAULT_RENDERER_MESSAGES_EN}
    />
  ),
};

const AgentRendererHostContext = createContext<ResolvedAgentRendererHost>(DEFAULT_RESOLVED_HOST);

export function AgentRendererProvider({
  adapter,
  children,
}: {
  adapter?: AgentRendererHostAdapter;
  children: ReactNode;
}) {
  const value = useMemo<ResolvedAgentRendererHost>(() => {
    const mergedMessages: AgentRendererMessages = {
      ...DEFAULT_RENDERER_MESSAGES_EN,
      ...adapter?.messages,
      callout: {
        ...DEFAULT_RENDERER_MESSAGES_EN.callout,
        ...adapter?.messages?.callout,
      },
      diagramKind: {
        ...DEFAULT_RENDERER_MESSAGES_EN.diagramKind,
        ...adapter?.messages?.diagramKind,
      },
    };
    return {
      messages: mergedMessages,
      renderIcon: adapter?.renderIcon ?? DEFAULT_RESOLVED_HOST.renderIcon,
      highlighter: adapter?.highlighter,
      resolveLocalImage: adapter?.resolveLocalImage,
      openExternalUrl: adapter?.openExternalUrl,
      renderToolTrace:
        adapter?.renderToolTrace
        ?? ((tools, running, activities) => (
          <DefaultToolTraceBar
            tools={activities?.length ? activities.map((item) => item.label) : tools}
            running={running}
            messages={mergedMessages}
          />
        )),
    };
  }, [adapter]);

  return (
    <AgentRendererHostContext.Provider value={value}>
      {children}
    </AgentRendererHostContext.Provider>
  );
}

export function useAgentRendererHost(): ResolvedAgentRendererHost {
  return useContext(AgentRendererHostContext);
}
```

### Native Top-Layer Dialog (`ModalSurface.tsx`)

```tsx
import { useLayoutEffect, useRef, type ReactNode } from "react";

const FOCUSABLE_SELECTOR =
  'button, input, select, textarea, a[href], summary, [contenteditable="true"], [tabindex]';
const HAS_NATIVE_MODAL =
  typeof HTMLDialogElement !== "undefined"
  && typeof HTMLDialogElement.prototype.showModal === "function";

/**
 * Top-layer dialog using native `<dialog>.showModal()` with Escape isolation,
 * focus trapping, and focus restoration (plus DOM-only fallback for jsdom tests).
 */
export function ModalSurface({
  children,
  label,
  labelledBy,
  describedBy,
  onDismiss,
}: {
  children: ReactNode;
  label?: string;
  labelledBy?: string;
  describedBy?: string;
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement;
    if (HAS_NATIVE_MODAL) dialog.showModal();
    const initial = dialog.querySelector<HTMLElement>("[data-modal-focus]:not(:disabled)");
    if (initial) initial.focus({ preventScroll: true });
    else if (!HAS_NATIVE_MODAL) dialog.focus({ preventScroll: true });
    return () => {
      const restore = dialog.contains(document.activeElement) || document.activeElement === document.body;
      if (HAS_NATIVE_MODAL) dialog.close();
      if (restore && previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="ds-modal-root"
      open={HAS_NATIVE_MODAL ? undefined : true}
      tabIndex={HAS_NATIVE_MODAL ? undefined : -1}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-modal="true"
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
        } else if (!HAS_NATIVE_MODAL && event.key === "Tab") {
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
            .filter(
              (element) =>
                element.tabIndex >= 0
                && !element.matches(":disabled")
                && !element.closest("[hidden], [inert]"),
            );
          const index = controls.indexOf(document.activeElement as HTMLElement);
          const next = event.shiftKey
            ? (index <= 0 ? controls.at(-1) : undefined)
            : (index < 0 || index === controls.length - 1 ? controls[0] : undefined);
          if (next) {
            event.preventDefault();
            next.focus();
          }
        }
      }}
    >
      {children}
    </dialog>
  );
}
```

### Apple HIG Semantic Design Tokens (`tokens-default.css`)

```css
/* ==========================================================================
   Standalone Apple HIG Flat Editorial Design Tokens for @nodalstudio/agent-renderer
   Import this stylesheet in external host apps that do not already define --ds-* tokens.
   ========================================================================== */

:where(:root, .agent-renderer-root) {
  --ds-font-mono: ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace;
  --ds-text-control: 13px;
  --ds-text-caption: 11.5px;
  --ds-weight-medium: 500;
  --ds-weight-emphasis: 600;

  --ds-radius-small: 4px;
  --ds-radius-control: 7px;
  --ds-radius-dialog: 12px;
  --ds-radius-pill: 9999px;
  --ds-motion-fast: 140ms ease;
  --ds-layer-popover: 100;

  --ds-focus-ring: 2px solid var(--ds-accent);
  --ds-focus-inset: -2px;

  /* Light mode semantic tokens (WCAG AA verified) */
  --ds-window: hsl(220deg 14% 96%);
  --ds-surface: hsl(0deg 0% 100%);
  --ds-subtle: hsl(220deg 14% 97%);
  --ds-field: hsl(0deg 0% 100%);
  --ds-hover: hsl(220deg 14% 93%);
  --ds-border: hsl(220deg 12% 82%);
  --ds-separator: hsl(220deg 12% 90%);

  --ds-text: hsl(220deg 18% 12%);
  --ds-secondary: hsl(220deg 10% 38%);
  --ds-tertiary: hsl(220deg 8% 48%);

  --ds-accent: hsl(212deg 92% 42%);
  --ds-accent-fill: hsl(212deg 94% 48%);
  --ds-accent-soft: hsl(212deg 92% 48% / 11%);
  --ds-on-accent: hsl(0deg 0% 100%);

  --ds-positive: hsl(142deg 68% 30%);
  --ds-positive-soft: hsl(142deg 68% 30% / 11%);
  --ds-warning: hsl(34deg 88% 36%);
  --ds-warning-soft: hsl(34deg 88% 36% / 12%);
  --ds-danger: hsl(0deg 76% 44%);
  --ds-danger-soft: hsl(0deg 76% 44% / 11%);

  /* Syntax highlighting tokens */
  --ds-syntax-keyword: hsl(280deg 64% 44%);
  --ds-syntax-string: hsl(142deg 60% 30%);
  --ds-syntax-comment: hsl(220deg 8% 52%);
  --ds-syntax-number: hsl(26deg 82% 40%);
  --ds-syntax-type: hsl(198deg 78% 34%);
  --ds-syntax-function: hsl(214deg 84% 42%);
}

@media (prefers-color-scheme: dark) {
  :where(:root, .agent-renderer-root) {
    --ds-window: hsl(222deg 15% 11%);
    --ds-surface: hsl(222deg 14% 14%);
    --ds-subtle: hsl(222deg 14% 17%);
    --ds-field: hsl(222deg 14% 18%);
    --ds-hover: hsl(222deg 12% 22%);
    --ds-border: hsl(222deg 11% 28%);
    --ds-separator: hsl(222deg 11% 22%);

    --ds-text: hsl(220deg 16% 92%);
    --ds-secondary: hsl(220deg 10% 68%);
    --ds-tertiary: hsl(220deg 8% 56%);

    --ds-accent: hsl(212deg 96% 66%);
    --ds-accent-fill: hsl(212deg 92% 54%);
    --ds-accent-soft: hsl(212deg 96% 66% / 16%);

    --ds-positive: hsl(142deg 64% 58%);
    --ds-positive-soft: hsl(142deg 64% 58% / 16%);
    --ds-warning: hsl(38deg 92% 62%);
    --ds-warning-soft: hsl(38deg 92% 62% / 16%);
    --ds-danger: hsl(0deg 84% 66%);
    --ds-danger-soft: hsl(0deg 84% 66% / 16%);

    --ds-syntax-keyword: hsl(286deg 72% 72%);
    --ds-syntax-string: hsl(142deg 58% 62%);
    --ds-syntax-comment: hsl(220deg 10% 54%);
    --ds-syntax-number: hsl(32deg 88% 68%);
    --ds-syntax-type: hsl(196deg 76% 64%);
    --ds-syntax-function: hsl(212deg 92% 70%);
  }
}

.ds-modal-root {
  padding: 0;
  border: 0;
  max-width: none;
  max-height: none;
  width: 100%;
  height: 100%;
  background: transparent;
  color: inherit;
  overflow: visible;
}

.ds-modal-root::backdrop {
  background: transparent;
}
```

