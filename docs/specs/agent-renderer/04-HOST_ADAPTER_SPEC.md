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
