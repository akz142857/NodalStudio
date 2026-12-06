import type { AgentNativeTool } from "../../code-view/agents/agent-types";

export function AgentEngineBrandIcon({
  tool,
  className = "",
}: {
  tool: AgentNativeTool;
  className?: string;
}) {
  switch (tool) {
    case "claude_code":
      return (
        <svg
          className={`agent-engine-brand-icon ${className}`.trim()}
          data-engine="claude_code"
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M12 2.5v19M3.8 7.25l16.4 9.5M20.2 7.25l-16.4 9.5M6.2 4.2l11.6 15.6M17.8 4.2L6.2 19.8M2.5 12h19"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
          />
        </svg>
      );
    case "codex":
      return (
        <svg
          className={`agent-engine-brand-icon ${className}`.trim()}
          data-engine="codex"
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="4.2" stroke="currentColor" strokeWidth="1.75" />
          <path
            d="M12 3.2c2.8 0 5 1.8 5.4 4.4M20.2 9.4c1.3 2.5.4 5.5-1.8 6.9M16.8 19.8c-2.4 1.4-5.5.8-7.1-1.4M6.8 18.8c-2.4-1.3-3.5-4.2-2.4-6.7M4.4 9.2c1.2-2.6 4.1-3.9 6.8-3.2"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
      );
    case "antigravity":
      return (
        <svg
          className={`agent-engine-brand-icon ${className}`.trim()}
          data-engine="antigravity"
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4.5 19.5C7.6 11.2 9.8 5 12 5s4.4 6.2 7.5 14.5"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            d="M7.6 15.2c1.6-1.1 3-1.6 4.4-1.6s2.8.5 4.4 1.6"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );
    case "opencode":
      return (
        <svg
          className={`agent-engine-brand-icon ${className}`.trim()}
          data-engine="opencode"
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          aria-hidden="true"
        >
          <rect
            x="4"
            y="4"
            width="16"
            height="16"
            rx="3.5"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path
            d="m9 9.5 3 2.5-3 2.5M13.5 14.5H16"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}
