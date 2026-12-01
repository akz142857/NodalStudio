import type {
  AgentAvatarColor,
  AgentAvatarExpression,
  AgentAvatarShape,
  AgentPresetKey,
  AgentRoleRecord,
} from "../../code-view/agents/agent-types";
import { LEAD_AGENT_ID } from "../../code-view/agents/agent-types";

export interface AgentAvatarIdentity {
  shape: AgentAvatarShape;
  color: AgentAvatarColor;
  expression: AgentAvatarExpression;
}

export interface AvatarShapeSpec {
  id: AgentAvatarShape;
  /** Per-shape anchor offset so eyes sit visually centered on asymmetric silhouettes. */
  eyeOffsetX: number;
  eyeOffsetY: number;
  eyeRotateDeg: number;
}

export interface AvatarColorSpec {
  id: AgentAvatarColor;
  tokenClass: string;
}

export interface AvatarExpressionSpec {
  id: AgentAvatarExpression;
}

/**
 * Central registry for all agent silhouettes.
 * To add or tune a shape, update this table and `renderAvatarSilhouette` in `AgentAvatar.tsx`.
 */
export const AVATAR_SHAPE_REGISTRY: readonly AvatarShapeSpec[] = [
  { id: "circle", eyeOffsetX: 0, eyeOffsetY: 0, eyeRotateDeg: -10 },
  { id: "squircle", eyeOffsetX: 0, eyeOffsetY: 0, eyeRotateDeg: -8 },
  { id: "diamond", eyeOffsetX: 0, eyeOffsetY: 0, eyeRotateDeg: -6 },
  { id: "clover", eyeOffsetX: 0, eyeOffsetY: 0.4, eyeRotateDeg: -8 },
  { id: "triangle", eyeOffsetX: 0.2, eyeOffsetY: 2.2, eyeRotateDeg: -4 },
  { id: "pill", eyeOffsetX: 0, eyeOffsetY: 0, eyeRotateDeg: -12 },
];

/**
 * Central registry for avatar color palettes (styled via HSL CSS custom properties in `agent-avatar.css`).
 */
export const AVATAR_COLOR_REGISTRY: readonly AvatarColorSpec[] = [
  { id: "violet", tokenClass: "agent-avatar--violet" },
  { id: "blue", tokenClass: "agent-avatar--blue" },
  { id: "teal", tokenClass: "agent-avatar--teal" },
  { id: "pink", tokenClass: "agent-avatar--pink" },
  { id: "amber", tokenClass: "agent-avatar--amber" },
  { id: "coral", tokenClass: "agent-avatar--coral" },
  { id: "slate", tokenClass: "agent-avatar--slate" },
];

/**
 * Central registry for facial expressions.
 */
export const AVATAR_EXPRESSION_REGISTRY: readonly AvatarExpressionSpec[] = [
  { id: "calm" },
  { id: "happy" },
  { id: "focused" },
  { id: "wink" },
  { id: "curious" },
];

export const AGENT_AVATAR_SHAPES: readonly AgentAvatarShape[] = AVATAR_SHAPE_REGISTRY.map((s) => s.id);
export const AGENT_AVATAR_COLORS: readonly AgentAvatarColor[] = AVATAR_COLOR_REGISTRY.map((c) => c.id);
export const AGENT_AVATAR_EXPRESSIONS: readonly AgentAvatarExpression[] = AVATAR_EXPRESSION_REGISTRY.map((e) => e.id);

/**
 * Default visual identity for each built-in engineering role preset.
 */
export const PRESET_AVATAR_IDENTITIES: Record<Exclude<AgentPresetKey, "custom">, AgentAvatarIdentity> = {
  lead: { shape: "circle", color: "violet", expression: "calm" },
  architect: { shape: "clover", color: "teal", expression: "curious" },
  developer: { shape: "circle", color: "blue", expression: "focused" },
  reviewer: { shape: "diamond", color: "pink", expression: "wink" },
  tester: { shape: "squircle", color: "amber", expression: "happy" },
  database: { shape: "triangle", color: "coral", expression: "focused" },
};

export function getAvatarShapeSpec(shape: AgentAvatarShape): AvatarShapeSpec {
  return AVATAR_SHAPE_REGISTRY.find((item) => item.id === shape) ?? AVATAR_SHAPE_REGISTRY[0];
}

function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * Resolves a complete visual identity (shape + color + expression) for any agent role.
 */
export function resolveAgentIdentity(
  role: Pick<AgentRoleRecord, "id" | "isLead" | "avatarShape" | "avatarColor" | "avatarExpression" | "presetKey">,
): AgentAvatarIdentity {
  const isLead = role.id === LEAD_AGENT_ID || role.isLead === true || role.presetKey === "lead";
  if (isLead) {
    return {
      shape: role.avatarShape ?? PRESET_AVATAR_IDENTITIES.lead.shape,
      color: role.avatarColor ?? PRESET_AVATAR_IDENTITIES.lead.color,
      expression: role.avatarExpression ?? PRESET_AVATAR_IDENTITIES.lead.expression,
    };
  }
  if (role.presetKey && role.presetKey !== "custom") {
    const preset = PRESET_AVATAR_IDENTITIES[role.presetKey];
    if (preset) {
      return {
        shape: role.avatarShape ?? preset.shape,
        color: role.avatarColor ?? preset.color,
        expression: role.avatarExpression ?? preset.expression,
      };
    }
  }
  const h = hashString(role.id || "agent");
  return {
    shape: role.avatarShape ?? AGENT_AVATAR_SHAPES[(h + 1) % AGENT_AVATAR_SHAPES.length],
    color: role.avatarColor ?? AGENT_AVATAR_COLORS[(h + 2) % AGENT_AVATAR_COLORS.length],
    expression: role.avatarExpression ?? AGENT_AVATAR_EXPRESSIONS[h % AGENT_AVATAR_EXPRESSIONS.length],
  };
}

/**
 * Generates a fresh random identity that avoids repeating the current combination.
 */
export function randomizeAgentIdentity(current?: Partial<AgentAvatarIdentity>): AgentAvatarIdentity {
  const pick = <T,>(items: readonly T[], exclude?: T): T => {
    const pool = exclude !== undefined && items.length > 1
      ? items.filter((item) => item !== exclude)
      : items;
    return pool[Math.floor(Math.random() * pool.length)];
  };
  return {
    shape: pick(AGENT_AVATAR_SHAPES, current?.shape),
    color: pick(AGENT_AVATAR_COLORS, current?.color),
    expression: pick(AGENT_AVATAR_EXPRESSIONS, current?.expression),
  };
}
