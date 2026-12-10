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
