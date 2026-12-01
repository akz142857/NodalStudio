import type {
  AgentAvatarColor,
  AgentAvatarExpression,
  AgentAvatarShape,
} from "../../code-view/agents/agent-types";
import { getAvatarShapeSpec } from "./avatar-registry";
import "./agent-avatar.css";

export type AgentAvatarSize = "xs" | "sm" | "md" | "lg" | "xl";
export type AgentAvatarBadge = "star" | "running" | "unread" | "error" | null;

export interface AgentAvatarProps {
  shape: AgentAvatarShape;
  color: AgentAvatarColor;
  expression?: AgentAvatarExpression;
  size?: AgentAvatarSize;
  badge?: AgentAvatarBadge;
  className?: string;
}

function renderAvatarSilhouette(shape: AgentAvatarShape) {
  switch (shape) {
    case "squircle":
      return (
        <rect
          x="5"
          y="5"
          width="26"
          height="26"
          rx="8"
          transform="rotate(-8 18 18)"
        />
      );
    case "diamond":
      return (
        <path d="M18 3.2C20.2 3.2 22.8 8.4 25.2 10.8C27.6 13.2 32.8 15.8 32.8 18C32.8 20.2 27.6 22.8 25.2 25.2C22.8 27.6 20.2 32.8 18 32.8C15.8 32.8 13.2 27.6 10.8 25.2C8.4 22.8 3.2 20.2 3.2 18C3.2 15.8 8.4 13.2 10.8 10.8C13.2 8.4 15.8 3.2 18 3.2Z" />
      );
    case "clover":
      return (
        <path d="M18 4.8C22 4.8 24.4 7.1 24.6 10.1C28.1 10.4 31.2 13.1 31.2 17.1C31.2 20.2 29.4 22.6 26.8 23.6C26.5 27.9 23.3 31.2 18.8 31.2C16.2 31.2 14 30.1 12.6 28.4C8.4 28.3 5 25.2 5 20.7C5 18 6.4 15.7 8.4 14.3C8.5 9.1 12.5 4.8 18 4.8Z" />
      );
    case "triangle":
      return (
        <path d="M15.8 5.2C17.4 3.5 20.3 4.1 21.6 6.2L31.4 22.8C32.9 25.4 31.1 28.8 28.1 29.1L10.3 30.6C7.2 30.9 4.9 28.1 5.6 25.1L9.6 10.1C10.1 8.1 14.2 6.9 15.8 5.2Z" />
      );
    case "pill":
      return (
        <rect
          x="4"
          y="9"
          width="28"
          height="18"
          rx="9"
          transform="rotate(-12 18 18)"
        />
      );
    case "circle":
    default:
      return <circle cx="18" cy="18" r="14.2" />;
  }
}

function renderAvatarExpression(expression: AgentAvatarExpression) {
  switch (expression) {
    case "happy":
      return (
        <>
          <path d="M13.3 17.4C14.1 15.3 16.5 15.3 17.3 17.4" className="agent-avatar-eye-stroke" />
          <path d="M19.1 17.4C19.9 15.3 22.3 15.3 23.1 17.4" className="agent-avatar-eye-stroke" />
        </>
      );
    case "focused":
      return (
        <>
          <rect x="13.8" y="14.9" width="3.2" height="3.2" rx="1.6" />
          <rect x="19.2" y="14.9" width="3.2" height="3.2" rx="1.6" />
          <path d="M13.5 13.4L17.2 14.2" className="agent-avatar-brow-stroke" />
          <path d="M22.7 13.4L19.0 14.2" className="agent-avatar-brow-stroke" />
        </>
      );
    case "wink":
      return (
        <>
          <rect x="14.1" y="13.6" width="2.5" height="5.4" rx="1.25" />
          <path d="M19.2 16.5C20.0 14.8 22.1 14.8 22.9 16.5" className="agent-avatar-eye-stroke" />
        </>
      );
    case "curious":
      return (
        <>
          <circle cx="15.3" cy="16.2" r="2.1" />
          <circle cx="21.0" cy="15.4" r="1.45" />
        </>
      );
    case "calm":
    default:
      return (
        <>
          <rect x="14.3" y="13.5" width="2.5" height="5.5" rx="1.25" />
          <rect x="19.5" y="13.5" width="2.5" height="5.5" rx="1.25" />
        </>
      );
  }
}

export function AgentAvatar({
  shape,
  color,
  expression = "calm",
  size = "md",
  badge = null,
  className = "",
}: AgentAvatarProps) {
  const shapeSpec = getAvatarShapeSpec(shape);
  const eyeTransform = `translate(${shapeSpec.eyeOffsetX} ${shapeSpec.eyeOffsetY}) rotate(${shapeSpec.eyeRotateDeg} 18 16.5)`;
  const effectiveExpression: AgentAvatarExpression = badge === "running" ? "curious" : expression;

  return (
    <span
      className={`agent-avatar agent-avatar--${size} agent-avatar--${color} ${badge === "running" ? "agent-avatar--is-running" : ""} ${className}`.trim()}
      aria-hidden="true"
    >
      <svg viewBox="0 0 36 36" className="agent-avatar-svg" focusable="false">
        <g className="agent-avatar-body">{renderAvatarSilhouette(shape)}</g>
        <g className="agent-avatar-eyes" transform={eyeTransform}>
          {renderAvatarExpression(effectiveExpression)}
        </g>
      </svg>
      {badge === "star" && (
        <span className="agent-avatar-badge agent-avatar-badge--star">
          <svg viewBox="0 0 12 12" focusable="false">
            <path d="M6 1.2L7.45 4.14L10.7 4.61L8.35 6.9L8.9 10.14L6 8.61L3.1 10.14L3.65 6.9L1.3 4.61L4.55 4.14L6 1.2Z" />
          </svg>
        </span>
      )}
      {badge === "running" && (
        <span className="agent-avatar-badge agent-avatar-badge--running" />
      )}
      {badge === "unread" && (
        <span className="agent-avatar-badge agent-avatar-badge--unread" />
      )}
      {badge === "error" && (
        <span className="agent-avatar-badge agent-avatar-badge--error" />
      )}
    </span>
  );
}
