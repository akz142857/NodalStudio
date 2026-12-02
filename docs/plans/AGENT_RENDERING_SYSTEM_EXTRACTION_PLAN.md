# NodalStudio Agent 渲染系统抽离与跨系统复用方案

> **目标**：将 NodalStudio 当前已经验证通过的 **Agent 内容与回合渲染系统（Agent Rendering System）** 抽离为**独立、自包含、可被其他项目或 AI 编程代理直接读取并落地的规范 + 参考代码体系**，覆盖数据结构、流式协议、解析算法、离线 Mermaid SVG 引擎、安全与 CSP 边界、Apple HIG 扁平设计 Token 以及一致性测试向量。

---

## 1. 现状盘点与抽离可行性评估

当前渲染系统位于 `apps/frontend/src/components/agents/renderer/`，共 **12 个文件、5,512 行代码**，并配套 Rust 侧 CLI 事件流与本地图片安全预览接口。经过依赖图分析，**抽离可行性极高**：核心解析与布局引擎已完全零依赖，UI 层仅存在 **5 处轻量宿主耦合点**。

### 1.1 模块耦合度盘点

| 模块文件 | 行数 | 当前外部依赖 | 可移植级别 | 抽离策略 |
| :--- | ---: | :--- | :--- | :--- |
| `block-parser.ts` | 624 | **无（0 外部导入）** | L0 纯算法核 | 直接原样复用 |
| `mermaid-parser.ts` | 857 | **无（0 外部导入）** | L0 纯算法核 | 直接原样复用 |
| `message-blocks.ts` | 109 | 仅 `import type { AgentRunRecord }` | L0 纯算法核 | 替换为独立 `AgentTurnInput` 接口即零依赖 |
| `syntax-highlighter.ts` | 219 | `@codemirror/language`、`@lezer/highlight` | L1 可插拔适配 | 抽象为 `SyntaxHighlighterAdapter`，默认提供纯文本/Lezer，可无缝切换 Shiki/Prism |
| `AgentContentCanvas.tsx` | 876 | `useI18n`、`ActionIcon` | L2 UI 容器 | 改为通过 `AgentRendererProvider` 注入文案与图标 |
| `AgentTurnRenderer.tsx` | 134 | `useI18n`、`ActionIcon`、`TurnToolActivityBar` | L2 UI 容器 | 提供默认工具轨组件 + `renderToolTrace` 插槽 |
| `CodeBlockCard.tsx` | 205 | `useI18n`、`ActionIcon`、`syntax-highlighter` | L2 UI 组件 | 注入文案、图标与高亮器 |
| `DiagramBlockCard.tsx` | 784 | `useI18n`、`ActionIcon`、`ModalSurface` | L2 UI 组件 | 内置 50 行原生 `<dialog>` `ModalSurface` |
| `ImageBlockCard.tsx` | 153 | `useI18n`、`ActionIcon`、`ModalSurface`、`readAgentPreviewImage` | L2 UI 组件 | 抽象 `resolveLocalImage(src) => Promise<string>` 回调 |
| `agent-renderer.css` | 999 | `--ds-*` 设计系统 CSS 变量 | L2 样式契约 | 发布标准 CSS Token 契约 + 浅/深色默认值 |
| `block-parser.test.tsx` | 510 | Vitest + Testing Library | L3 一致性测试 | 提炼为跨平台 Golden Test Vectors |
| 后端安全接口 (`agent_cli_driver.rs`) | ~350 | Tauri + `cap-std` + `rustix` | L3 后端契约 | 沉淀为平台无关的 IPC/HTTP 安全实现规范与 Rust 参考实现 |

### 1.2 5 处宿主耦合点一览

1. **国际化（I18n）**：`useI18n()` 仅使用 24 个文案键 → 改为 `messages?: Partial<AgentRendererMessages>` + 内置中/英文默认词典。
2. **图标系统（Icons）**：`ActionIcon` 仅用到 12 个基础图标（`copy`、`check`、`expand`、`close`、`chevronDown`、`codeDocument`、`table`、`info`、`ai`、`warning`、`error`、`terminal`）→ 内置轻量无依赖 SVG 图标集，支持宿主覆盖。
3. **顶层弹窗（Modal）**：`ModalSurface` 仅 50 行，基于浏览器原生 `<dialog>.showModal()` → 直接随组件内置，零外部依赖，彻底隔离 `Escape` 与焦点陷阱。
4. **本地图片加载（Image IPC）**：`readAgentPreviewImage` 仅 1 个异步函数签名 → 改为 `resolveLocalImage?: (src: string) => Promise<string>`，适配 Tauri / Electron / VS Code Webview / Web 后端。
5. **设计 Token（CSS Variables）**：仅引用 22 个语义 Token → 在样式头部提供 `:where(.agent-renderer-root)` 默认值，宿主只需映射变量名即可换肤。

---

## 2. 抽离产物形态对比与推荐方案

单纯把 5,500 行代码硬塞进一个 `.md` 文件会导致两个问题：一是超出很多 LLM/系统单次阅读的最佳上下文窗口；二是随着 NodalStudio 持续迭代，文档和真实代码很快就会产生**漂移（Drift）**。

### 2.1 三种形态对比

| 形态 | 结构 | 优点 | 缺点 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **形态 A：单文件规范包** | 单一 `AGENT_RENDERER_SPEC.md`（约 1,500 行） | 复制 1 个文件即可喂给其他 AI 或团队；跨语言移植（Vue/SwiftUI/Flutter）极快 | 不包含全部 5,500 行实现细节，二次实现需补全边缘分支 | 快速跨技术栈对齐规范、作为 AI System Prompt / Skill |
| **形态 B：多文件便携规范套件** | `docs/specs/agent-renderer/`（架构规范 + 协议 + Token + 参考源码 + 测试向量） | 分层清晰、按需读取；其他 React/TS 系统可直接拷贝参考代码跑通 | 需维护与主工程代码的一致性 | 跨仓库复用、企业内部多产品统一 Agent UI |
| **形态 C：独立包 + 自动生成 MD** | `packages/agent-renderer/` + `scripts/export-renderer-spec.ts` 自动生成规范 MD | **单一事实源（Single Source of Truth）**，NodalStudio 自己直接消费该包，零漂移 | 需要一次小规模重构解耦 5 个耦合点 | **长期演进最佳实践** |

### 2.2 推荐演进路线（两阶段落地）

- **阶段 1（立即交付，1~2 天）**：
  1. 在当前仓库中完成 5 处宿主耦合点的接口解耦（保持 NodalStudio 现有行为 100% 不变）。
  2. 输出**多文件便携规范套件** `docs/specs/agent-renderer/`，并附带一份可直接提供给外部系统/AI 读取的入口总文档 `README.md`（含完整协议、契约、核心参考代码、CSS Token 与一致性测试用例）。
- **阶段 2（演进固化，2~3 天）**：
  1. 将解耦后的前端渲染器提升为 Monorepo 内部包 `packages/agent-renderer/`（零业务依赖、独立 `package.json` 与单元测试）。
  2. 编写生成脚本 `scripts/generate-agent-renderer-spec.ts`，从 `packages/agent-renderer/` 的真实类型、Token 和测试向量自动拼装导出单文件便携版 `AGENT_RENDERER_PORTABLE_SPEC.md`，并在 CI 中校验不漂移。

---

## 3. 便携规范文档的标准目录设计

抽离后的便携规范目录建议采用以下结构，确保**人类工程师**与**其他 AI Agent** 都能按图索骥、零歧义复用：

```text
docs/specs/agent-renderer/
├── README.md                  # 入口总览 + 快速集成指南（10 分钟接入清单）
├── 01-PROTOCOL_AND_TYPES.md   # 事件流协议、MessageBlock 联合类型、13 种 DocBlock AST
├── 02-PARSER_AND_INLINE.md    # 流式安全块解析规范、行内防误判规则（数学/引用/路径）
├── 03-DIAGRAM_AND_MEDIA.md    # 离线 Mermaid SVG 引擎算法规范 + 图片预览/Lightbox 规范
├── 04-HOST_ADAPTER_SPEC.md    # 5 大宿主适配器接口定义 + Tauri/Electron/Web 接入示例
├── 05-DESIGN_TOKENS_HIG.md    # Apple HIG 扁平编辑态视觉规范、WCAG AA 对比度与 CSS Token 表
├── 06-SECURITY_AND_CSP.md     # 严格 CSP、防路径穿越/软链逃逸/魔数校验、同步体量上限
├── 07-CONFORMANCE_TESTS.md    # 25+ Golden Test Vectors（其他系统实现后必须全部通过）
└── reference/                 # 可直接拷贝运行的零依赖参考源码快照
    ├── block-parser.ts
    ├── mermaid-parser.ts
    ├── message-blocks.ts
    ├── modal-surface.tsx
    ├── host-adapter.ts
    └── renderer-tokens.css
```

---

## 4. 核心规范与参考代码蓝图（可直接供其他系统读取）

以下章节本身即构成规范的**最小可执行内核**，其他系统读取本节即可直接建立类型契约、宿主适配器、解析防线、原生模态层、安全读取边界与视觉 Token。

### 4.1 统一数据与流式协议契约（Layer 1）

对标 Anthropic Content Blocks、OpenAI Responses Items 与 Apple HIG 渐进式披露，所有 Agent 输出统一收敛为两层模型：

1. **回合级块模型（`AgentMessageBlock`）**：控制单轮对话中 `thinking` → `tool_trace` → `markdown` → `error` 的稳定渲染顺序。
2. **文档级块 AST（`AgentDocBlock`）**：将 Markdown 文本流式解析为 13 种强类型块节点，禁止使用 `dangerouslySetInnerHTML`。

```ts
// === Layer 1A: Unified Turn Message Blocks ===
export type AgentMessageBlock =
  | { type: "thinking"; text: string; streaming: boolean; durationMs: number | null }
  | { type: "tool_trace"; tools: string[]; running: boolean }
  | { type: "markdown"; text: string; streaming: boolean }
  | { type: "error"; message: string };

export interface AgentTurnRunInput {
  responseText?: string | null;
  thinkingText?: string | null;
  toolsUsed?: readonly string[] | null;
  durationMs?: number | null;
  errorMessage?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface LiveTurnSnapshot {
  text: string;
  thinkingText: string;
  toolsUsed: readonly string[];
  startedAtMs: number;
}

// === Layer 1B: Streaming-Safe Document AST (13 Block Types) ===
export type CalloutKind = "note" | "tip" | "important" | "warning" | "caution";

export interface ListItemNode {
  text: string;
  checked?: boolean;
  depth?: number;    // 0..4 relative nesting depth
  ordered?: boolean; // present on nested items to support mixed OL/UL trees
}

export type AgentDocBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "paragraph"; lines: string[] }
  | { type: "code"; language: string; code: string; unclosed: boolean }
  | { type: "diff"; code: string; unclosed: boolean }
  | { type: "diagram"; kind: "mermaid"; code: string; unclosed: boolean }
  | { type: "image"; alt: string; src: string }
  | { type: "math"; expression: string; unclosed: boolean }
  | { type: "disclosure"; summary: string; body: string; kind: "thinking" | "details"; unclosed: boolean }
  | { type: "callout"; kind: CalloutKind; lines: string[] }
  | { type: "blockquote"; lines: string[] }
  | { type: "list"; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: "table"; headers: string[]; alignments: Array<"left" | "center" | "right">; rows: string[][] }
  | { type: "hr" };

// === Layer 1C: Provider-Agnostic Streaming Event Contract ===
export interface AgentStreamEvent {
  requestId: string;
  kind: "session" | "thinking" | "tool" | "delta" | "done" | "error";
  text?: string | null;
  toolName?: string | null;
  providerSessionId?: string | null;
}
```

**关键状态不变式（State Invariants）**：
- **稳定 React Key**：渲染 `AgentMessageBlock[]` 时必须使用**按类型计数键**（如 `thinking-0`、`tool_trace-0`、`markdown-0`），严禁使用数组下标 `${block.type}-${index}`，否则流式过程中插入 `tool_trace` 会导致 `markdown` 整棵子树卸载重挂载。
- **有界内存与同步隔离**：流式与本地持久化 `thinkingText` 硬上限为 **24,000 字符**，`toolsUsed` 去重后上限为 **20 项**；跨设备同步出站时剔除 `thinkingText`（保持推理链路仅本地留存，避免击穿同步分片上限）。
- **纯空白守卫**：`replyText.trim()` 为空时不生成 `markdown` 块，也不渲染“复制/转发”动作栏。
- **并发与迟到事件守卫**：流式事件写入前必须校验 `requestId` 仍在活跃表内；持久化初始化写操作必须位于 `try...finally` 内，确保异常不锁死会话。

---

### 4.2 宿主适配器契约（Layer 2 — 解耦核心）

任何 React 宿主系统只需实现以下可选接口，即可在 10 分钟内接入整套渲染器；所有字段均有开箱即用的默认实现：

```tsx
import type { ReactNode } from "react";

export type RendererIconName =
  | "copy" | "check" | "expand" | "close" | "chevronDown"
  | "codeDocument" | "table" | "info" | "ai" | "warning" | "error" | "terminal";

export interface AgentRendererMessages {
  copy: string;
  copied: string;
  wrapLines: string;
  unwrapLines: string;
  collapseCode: string;
  expandCode: (count: number) => string;
  openInQuery: string;
  sendToTerminal: string;
  thinkingStreaming: string;
  thoughtFor: (duration: string) => string;
  thoughtSummary: string;
  detailsSummary: string;
  diagramPreview: string;
  diagramSource: string;
  diagramTitle: string;
  diagramKind: Record<"flowchart" | "sequence" | "er" | "state", string>;
  imagePreview: string;
  enterFullscreen: string;
  close: string;
  viewDetails: string;
  callout: Record<"note" | "tip" | "important" | "warning" | "caution", string>;
}

export interface HighlightTokenSpan {
  text: string;
  tokenClass?: string; // e.g. "tok-keyword" | "tok-string" | "tok-comment" | "tok-number" | "tok-type" | "tok-function"
}

export interface AgentRendererHostAdapter {
  /** 可选：覆盖任意文案键（内置 EN / ZH 默认词典） */
  messages?: Partial<AgentRendererMessages>;
  /** 可选：自定义图标渲染器（内置零依赖 SVG 图标） */
  renderIcon?: (name: RendererIconName) => ReactNode;
  /** 可选：自定义语法高亮器（可对接 Lezer / Shiki / Prism / Highlight.js） */
  highlightLine?: (code: string, language: string) => Promise<HighlightTokenSpan[][] | null>;
  /** 可选：本地图片解析器（Tauri IPC / Electron IPC / Web API），必须返回安全 data:image/* URI */
  resolveLocalImage?: (src: string, worktreePath?: string | null) => Promise<string>;
  /** 可选：自定义工具执行轨迹条 */
  renderToolTrace?: (tools: readonly string[], running: boolean) => ReactNode;
  /** 可选：剪贴板复制回调（默认降级 navigator.clipboard.writeText） */
  onCopy?: (text: string) => void;
  /** 可选：文件引用跳转 */
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }) => void;
  /** 可选：SQL/终端快捷动作 */
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
}
```

---

### 4.3 解析防线与算法规范（Layer 3）

#### A. 行内语法防误判规则（Inline Guardrails）
实测中 Agent 回复高频包含 Shell 变量、价格区间、数组下标和 Markdown 引用定义，解析器必须满足以下精确边界契约：

```ts
// 1. 反斜杠转义必须包含 `$`，保证 `\$100` 渲染为字面 `$100`
const ESCAPABLE_CHAR_RE = /[\\`*_{}[\]()#+\-.!~|$]/;

// 2. 单美元行内数学 `$...$` 边界规则：
//    - 开 `$` 前不能是 `[A-Za-z0-9\\]`，后不能是 `$` 或空格
//    - 扫描闭 `$` 时跳过 `\$` 且禁止跨行
//    - 闭 `$` 前不能是空格，后不能是 `[A-Za-z0-9_{$]`
//    - 排除模板 `{...}` 与货币区间/带单位数字 `^\d[\d,.]*(?:[kKmMbB%]|[-–~/,+(]|$)`
export function isSafeInlineMath(
  text: string,
  openIdx: number,
  closeIdx: number,
): boolean {
  const prev = openIdx > 0 ? text[openIdx - 1] : "";
  const next = text[closeIdx + 1] ?? "";
  if (/[A-Za-z0-9\\]/.test(prev) || /[A-Za-z0-9_{$]/.test(next)) return false;
  if (text[openIdx + 1] === " " || text[closeIdx - 1] === " ") return false;
  const inner = text.slice(openIdx + 1, closeIdx);
  if (!inner || inner.startsWith("{") || inner.includes("\n")) return false;
  return !/^\d[\d,.]*(?:[kKmMbB%]|[-–~/,+(]|$)/.test(inner);
}

// 3. 数字引用角标 `[1]` 边界规则：
//    - 仅接受 1..99（拒绝 `[0]`）
//    - 前字符不能是 `[A-Za-z0-9_$\])]`（拒绝 `arr[1]`、`matrix[0][1]`、`fn()[1]`、`[see][1]`）
//    - 后方否定前瞻 `(?!\(|\[|:|\.[A-Za-z_]|[A-Za-z0-9_=])`（拒绝链接/引用定义/属性访问，保留句末 `[1].`）
export const CITATION_RE = /^\[([1-9]\d?)\](?!\(|\[|:|\.[A-Za-z_]|[A-Za-z0-9_=])/;
```

#### B. 块级流式解析关键规则
- **流式未闭合宽容**：未闭合的代码围栏（```` ``` ````）、Mermaid 块、公式块（`$$`）、`<thinking>`/`<details>` 均标记 `unclosed: true` 正常产出 AST 节点；Mermaid 在 `unclosed: true` 或暂不可解析时自动优雅降级为高亮代码块，闭合后无缝切换 SVG。
- **围栏感知的标签扫描**：扫描 `</thinking>` / `</details>` 时追踪内部代码围栏状态，防止示例代码中出现 `const s = "</details>"` 提前截断披露块；闭合标签同行若残留正文（如 `<thinking>ok</thinking>答案如下`），必须将剩余正文重新放回行队列继续解析。
- **递归嵌套列表树**：通过相对缩进列栈（`indentStack`）归一化 2/3/4 空格与 Tab 缩进，并记录子项 `ordered` 类型，渲染层将扁平列表构造成真正的嵌套 `<ol>` / `<ul>` DOM 树，避免 `1. Step\n   - Detail\n2. Step` 编号错乱。
- **平衡括号图片目标**：支持 `![alt](./a.png "Title")`、`![alt](<dir/my shot.png>)`、`![alt](dir/page_(1).png)`；段落内联图片 `![alt](src)` 渲染为轻量行内文件/链接芯片，不泄露裸 `!` 或 Base64 原文。

#### C. 离线零依赖 Mermaid SVG 引擎规范
- **支持图表**：Flowchart（`TD`/`TB`/`BT`/`LR`/`RL`）、State（`stateDiagram-v2` 含 `direction`）、Sequence（含 `->>+`/`-->>-` 激活后缀、`alt`/`else`/`opt`/`loop`/`Note` 分隔带）、ER（含基数 `1`/`0..1`/`1..*`/`0..*` 与属性类型）。
- **核心算法约束**：
  1. Flowchart 语句按顶层 `;` 切分，支持链式边（`A --> B -->|ok| C`）、`&` 扇出/扇入、`:::class` 简写、含连字符行内标签与 `---`/`-.-` 无箭头边。
  2. 分层布局前先执行 **DFS 回边检测（Back-Edge Detection）** 破环，防止循环依赖把所有节点压塌在同一层；回边与自环（`A --> A`）走外侧贝塞尔弧线，双向/并行边做垂直法向偏移。
  3. 文本测量采用 **CJK 感知宽度估算**（ASCII `~7.4px` / 等宽 `7.6px`，CJK `~13px`），所有节点与边标签超宽时按预算截断加 `…` 并附 `<title>` 悬浮提示；每个 SVG 实例用 `useId()` 生成唯一 `<marker id>`，杜绝同页多图箭头 ID 冲突。

#### D. 原生顶层模态层（零 Esc 冲突 / 自动焦点陷阱）
```tsx
import { useLayoutEffect, useRef, type ReactNode } from "react";

const FOCUSABLE = 'button, input, select, textarea, a[href], summary, [contenteditable="true"], [tabindex]';
const HAS_NATIVE_MODAL = typeof HTMLDialogElement !== "undefined"
  && typeof HTMLDialogElement.prototype.showModal === "function";

export function ModalSurface({
  children, label, onDismiss,
}: { children: ReactNode; label?: string; onDismiss: () => void }) {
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
      const shouldRestore = dialog.contains(document.activeElement) || document.activeElement === document.body;
      if (HAS_NATIVE_MODAL) dialog.close();
      if (shouldRestore && previous instanceof HTMLElement && previous.isConnected) {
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
      aria-modal="true"
      onCancel={(e) => { e.preventDefault(); onDismiss(); }}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing) return;
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onDismiss(); }
        else if (!HAS_NATIVE_MODAL && e.key === "Tab") {
          const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE))
            .filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[hidden], [inert]"));
          const i = items.indexOf(document.activeElement as HTMLElement);
          const next = e.shiftKey ? (i <= 0 ? items.at(-1) : undefined) : (i < 0 || i === items.length - 1 ? items[0] : undefined);
          if (next) { e.preventDefault(); next.focus(); }
        }
      }}
    >
      {children}
    </dialog>
  );
}
```

---

### 4.4 安全与严格 CSP 边界规范（Layer 4）

其他桌面端（Tauri / Electron）或 Web 端系统若支持渲染本地图片或工作区预览，必须强制执行以下 7 条安全红线：

1. **禁止 `dangerouslySetInnerHTML` 与内联 SVG 脚本**：所有 Markdown/SVG 标签仅作为转义文本节点渲染；图片预览严格禁止 `data:image/svg+xml` 与 `.svg` 作为 `<img>` 数据源，防止 SVG 脚本注入。
2. **严格 CSP 兼容**：在 `img-src 'self' data: blob:` 下不加载任意远程 `http(s)://` 图片（优雅降级为安全文件/链接卡片），本地图片通过后端接口转为 `data:<sniffed_mime>;base64,...`。
3. **服务端白名单根目录校验**：绝不信任前端传入的任意 `worktreePath`，必须与后端已注册/用户显式授权的工作区列表做规范路径前缀比对，**绝不放行 `/tmp` 或 `TMPDIR`**。
4. **消除存在性侧信道与 Windows NTLM 泄漏**：先拒绝 UNC（`\\` / `//`）及远程 `file://` authority，再在纯词法层面剥离根目录并拒绝越界 `..`，越界路径在不触碰磁盘的情况下统一返回 `permission_denied`。
5. **防 TOCTOU 软链逃逸与 FIFO 挂死**：基于目录句柄（`cap-std::fs::Dir`）逐级 `FollowSymlinks::No` 打开，Unix 侧附加 `OFlags::NONBLOCK`，校验 `fd.metadata().is_file()` 后以 `file.take(MAX_BYTES + 1)` 有界读取（默认上限 8 MiB），且在后台线程池执行（不阻塞主 IPC 线程）。
6. **魔数嗅探而非仅信扩展名**：读取后必须核对文件头魔数（PNG `\x89PNG\r\n\x1a\n`、JPEG `\xFF\xD8\xFF`、GIF `GIF87a`/`GIF89a`、WebP `RIFF....WEBP`），以嗅探结果作为返回的 MIME。
7. **RFC 3986 全量解码**：仅对 `file://` URI（忽略大小写，支持 `file:///` 与 `file://localhost/`）执行 UTF-8 percent-decode，拒绝 `%00` 空字节，并在路径匹配前剥离 `?query` 与 `#fragment`。

---

### 4.5 Apple HIG 扁平编辑态视觉与 CSS Token 契约（Layer 5）

为保证任何宿主系统直接引入 `agent-renderer.css` 后都能获得一致的 Apple macOS 扁平编辑态质感与 **WCAG AA（文本 ≥ 4.5:1，图形 ≥ 3:1）** 对比度，样式层仅依赖以下 22 个语义 Token（**严禁将 `*-fill` 按钮底色 Token 用作前景色**）：

```css
:where(.agent-renderer-root) {
  /* Typography */
  --ds-font-mono: ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace;
  --ds-text-control: 13px;
  --ds-text-caption: 11.5px;
  --ds-weight-medium: 500;
  --ds-weight-emphasis: 600;

  /* Radius & Motion */
  --ds-radius-small: 4px;
  --ds-radius-control: 7px;
  --ds-radius-dialog: 12px;
  --ds-radius-pill: 9999px;
  --ds-motion-fast: 140ms ease;

  /* Focus Ring (accessible & inset-safe inside overflow:hidden cards) */
  --ds-focus-ring: 2px solid var(--ds-accent);
  --ds-focus-inset: -2px;

  /* Light Theme Semantic Colors (WCAG AA Verified) */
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

  --ds-accent: hsl(212deg 92% 42%);       /* Foreground text/icon (AA) */
  --ds-accent-fill: hsl(212deg 94% 48%);  /* Solid fill behind --ds-on-accent */
  --ds-accent-soft: hsl(212deg 92% 48% / 11%);
  --ds-on-accent: hsl(0deg 0% 100%);

  --ds-positive: hsl(142deg 68% 30%);
  --ds-warning: hsl(34deg 88% 36%);
  --ds-danger: hsl(0deg 76% 44%);
}
```

**视觉与无障碍铁律**：
- 助手回复区无外层卡片框与投影，直接落于画布之上；代码块、表格、图表仅用 `1px solid var(--ds-separator)` 细线收口。
- `overflow: hidden` 圆角容器内的满宽交互按钮必须使用 `outline-offset: var(--ds-focus-inset)` 防止键盘焦点环被裁切。
- 滚动容器内的大尺寸居中内容（Lightbox、宽 Mermaid 图）必须对子元素使用 `margin: auto`，严禁在滚动父容器上写 `justify-content: center; align-items: center`（会导致顶部/左侧溢出后无法滚动）。
- 所有脉冲/闪烁动画必须同时响应 `@media (prefers-reduced-motion: reduce)` 与应用级 `:root[data-reduce-motion="true"]`。

---

### 4.6 跨系统一致性测试向量（Layer 6 — Conformance Checklist）

其他系统基于本规范实现或移植后，应通过以下 5 组核心回归向量：

1. **流式容错**：未闭合 ```` ```ts ````、未闭合 ```` ```mermaid ````（先降级代码，闭合后切 SVG）、未闭合 `$$`、未闭合 `<thinking>`。
2. **行内防误判**：`$HOME/$USER`、`PATH=$HOME/bin:$PATH`、`$10-$20`、`awk '$1+$2'`、`${a}/${b}`、`\$100` 均**不**触发数学；`$$E = mc^2$$` 与 `$O(n \log n)$` 正确渲染；`arr[0]`、`items[1]`、`rows[12].id`、`[1]: https://...` **不**触发引用，句末 `[1].` 正确渲染为角标 `1`。
3. **块嵌套与图片**：`<thinking>A</thinking>后续正文` 不丢字；`<details>` 内嵌套代码块含 `</details>` 不早截断；`1. Step\n   - Sub\n2. Next` 保持 `<ol>` 仅 2 个顶层项；带标题/`<...>`/括号的图片目标正确解析；切换 `src` 时状态零残留。
4. **Mermaid 高级语法**：链式边 `A[Start]:::c --> B[Mid] -->|ok| C`、连字符边标签 `A -- non-blocking --> B`、无箭头 `C --- D`、环路 `A -> B -> A -> C` 不塌缩、`B -->|retry| B` 自环可见、Sequence `->>+`/`alt` 与 State `direction LR`。
5. **安全与无障碍**：Lightbox 内按 `Esc` 仅关闭最顶层弹窗不关闭外层抽屉；关闭后焦点回到触发按钮；越界路径、软链逃逸、伪造 `.png` 文本、UNC 路径、远程 `file://` 全部被后端拒绝。

---

## 5. 具体实施步骤与工作量估算

若确认按此方案落地抽离，建议分 4 步执行：

| 步骤 | 目标与产出 | 涉及范围 | 预计工作量 |
| :--- | :--- | :--- | :--- |
| **Step 1：解耦 5 处宿主耦合点** | 新增 `AgentRendererProvider` 与 `AgentRendererHostAdapter`，内置默认 EN/ZH 文案与轻量 SVG 图标集，NodalStudio 通过薄适配层挂载 | `apps/frontend/src/components/agents/renderer/` | ~0.5 天 |
| **Step 2：沉淀多文件规范套件** | 在 `docs/specs/agent-renderer/` 生成完整 8 份分册文档与 `reference/` 快照，同步给出 Tauri/Electron/Web 三端接入示例 | `docs/specs/agent-renderer/` | ~0.5 天 |
| **Step 3：提升独立包（可选）** | 将渲染器移至 `packages/agent-renderer/`，配置独立 `package.json`、exports、TS 构建与 Vitest 套件，NodalStudio 直接依赖 `@nodalstudio/agent-renderer` | `packages/agent-renderer/`、`pnpm-workspace.yaml` | ~1 天 |
| **Step 4：防漂移导出脚本** | 新增 `scripts/export-renderer-spec.ts`，一键生成单文件便携版 `AGENT_RENDERER_PORTABLE_SPEC.md` 供外部系统或 AI 直接读取 | `scripts/` | ~0.5 天 |

> **下一步确认**：如果你认可这个方案，可以直接告诉我选择 **仅落地 Step 1 + Step 2（生成便携规范 + 参考代码文档套件）**，还是 **一步到位做到 Step 3 + Step 4（独立包 + 自动导出单文件便携 MD）**，我即可按计划开始实施。
