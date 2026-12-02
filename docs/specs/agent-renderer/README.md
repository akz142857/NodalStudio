# Agent Rendering System Specification (`@nodalstudio/agent-renderer`)

> **Single Source of Truth**: 本规范套件由 NodalStudio 真实生产包 [`packages/agent-renderer/`](../../../packages/agent-renderer/) 驱动。任何外部系统、桌面端、Web 应用或 AI 编程代理均可：
> 1. 直接按分册阅读规范；
> 2. 直接引用单文件自动导出版本 [`AGENT_RENDERER_PORTABLE_SPEC.md`](./AGENT_RENDERER_PORTABLE_SPEC.md)（包含全部规范 + 关键可运行参考源码）；
> 3. 直接拷贝 [`packages/agent-renderer/src/`](../../../packages/agent-renderer/src/) 独立运行（零业务依赖、纯 TypeScript 核心）。

---

## 快速导航

| 章节 | 文件 | 适用读者 |
| :--- | :--- | :--- |
| **01** | [01-PROTOCOL_AND_TYPES.md](./01-PROTOCOL_AND_TYPES.md) | 流式事件协议、`AgentMessageBlock`、`AgentDocBlock`（13 种 AST）与内存/同步上限 |
| **02** | [02-PARSER_AND_INLINE.md](./02-PARSER_AND_INLINE.md) | 流式安全 Markdown 块解析器、行内防误判守卫（数学/引用/路径/内联图）与递归列表树 |
| **03** | [03-DIAGRAM_AND_MEDIA.md](./03-DIAGRAM_AND_MEDIA.md) | 零依赖离线 Mermaid SVG 引擎（Flowchart/Sequence/ER/State）与原生 `<dialog>` Lightbox |
| **04** | [04-HOST_ADAPTER_SPEC.md](./04-HOST_ADAPTER_SPEC.md) | 5 大宿主耦合点解耦接口 + Tauri / Electron / Web / 非 React 接入示例 |
| **05** | [05-DESIGN_TOKENS_HIG.md](./05-DESIGN_TOKENS_HIG.md) | Apple macOS HIG 扁平编辑态规范、22 个语义 CSS Token 与 WCAG AA 对比度约束 |
| **06** | [06-SECURITY_AND_CSP.md](./06-SECURITY_AND_CSP.md) | 严格 CSP（`img-src 'self' data: blob:`）、防路径穿越/软链逃逸/魔数嗅探与 Rust 参考实现 |
| **07** | [07-CONFORMANCE_TESTS.md](./07-CONFORMANCE_TESTS.md) | 25+ 跨系统一致性 Golden Test Vectors |
| **合集** | [AGENT_RENDERER_PORTABLE_SPEC.md](./AGENT_RENDERER_PORTABLE_SPEC.md) | 由 `pnpm docs:export-renderer-spec` 从实时源码一键生成的单文件便携版（可直接喂给其他 AI / 仓库） |

---

## 10 分钟快速接入（React 宿主）

```tsx
import "@nodalstudio/agent-renderer/tokens.css"; // 若宿主未定义 --ds-* 变量
import "@nodalstudio/agent-renderer/styles.css";
import {
  AgentRendererProvider,
  AgentTurnRenderer,
  DEFAULT_RENDERER_MESSAGES_ZH,
  buildTurnMessageBlocks,
} from "@nodalstudio/agent-renderer";

export function ChatTurn({ run, liveTurn }: { run: any; liveTurn: any }) {
  const blocks = buildTurnMessageBlocks(run, liveTurn);
  return (
    <AgentRendererProvider
      adapter={{
        messages: DEFAULT_RENDERER_MESSAGES_ZH,
        resolveLocalImage: async (worktree, src) => myBackendReadImage(worktree, src),
      }}
    >
      <AgentTurnRenderer
        blocks={blocks}
        onCopy={(text) => navigator.clipboard.writeText(text)}
        onOpenFilePath={(target) => openInEditor(target)}
      />
    </AgentRendererProvider>
  );
}
```

## 非 React 系统接入（Vue / Svelte / SwiftUI / 后端）

直接消费纯零依赖入口 `@nodalstudio/agent-renderer/core`（0 React 依赖、0 DOM 依赖）：
- `parseAgentDocument(markdown)` → 13 种强类型 `AgentDocBlock[]`
- `parseMermaidDiagram(code)` → 已完成坐标计算的 `FlowchartDiagramModel | SequenceDiagramModel | ErDiagramModel`
- `buildTurnMessageBlocks(run, liveTurn)` → 有序 `AgentMessageBlock[]`
- `sanitizeShellSnippet(code)` / `stripTerminalControlChars(text)` → 安全的终端命令清洗

---

## 保持文档与代码零漂移

```bash
# 从 packages/agent-renderer/src/ 实时源码重新导出单文件便携规范
pnpm docs:export-renderer-spec

# CI 校验便携规范是否与最新代码同步
pnpm docs:check-renderer-spec
```
