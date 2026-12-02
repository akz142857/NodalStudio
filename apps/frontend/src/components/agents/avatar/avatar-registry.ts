import cairoKohlSrc from "../../../assets/agent-avatars/cairo-kohl.webp";
import caramelHalosSrc from "../../../assets/agent-avatars/caramel-halos.webp";
import jaipurStarSrc from "../../../assets/agent-avatars/jaipur-star.webp";
import legendAdaSrc from "../../../assets/agent-avatars/legend-ada.webp";
import legendConfuciusSrc from "../../../assets/agent-avatars/legend-confucius.webp";
import legendEinsteinSrc from "../../../assets/agent-avatars/legend-einstein.webp";
import legendGaussSrc from "../../../assets/agent-avatars/legend-gauss.webp";
import legendLaoziSrc from "../../../assets/agent-avatars/legend-laozi.webp";
import legendRamanujanSrc from "../../../assets/agent-avatars/legend-ramanujan.webp";
import nordicMonolithSrc from "../../../assets/agent-avatars/nordic-monolith.webp";
import oaxacaBraidsSrc from "../../../assets/agent-avatars/oaxaca-braids.webp";
import origamiSageSrc from "../../../assets/agent-avatars/origami-sage.webp";
import parisCrescentSrc from "../../../assets/agent-avatars/paris-crescent.webp";
import peonyOperaSrc from "../../../assets/agent-avatars/peony-opera.webp";
import seoulPrismSrc from "../../../assets/agent-avatars/seoul-prism.webp";
import taoistBrowsSrc from "../../../assets/agent-avatars/taoist-brows.webp";
import turbanVirtuosoSrc from "../../../assets/agent-avatars/turban-virtuoso.webp";
import veniceCurlSrc from "../../../assets/agent-avatars/venice-curl.webp";
import type {
  AgentAvatarPortraitId,
  AgentPresetKey,
  AgentRoleRecord,
} from "../../code-view/agents/agent-types";
import { LEAD_AGENT_ID } from "../../code-view/agents/agent-types";

export interface AgentAvatarIdentity {
  portraitId: AgentAvatarPortraitId;
}

export interface AvatarPortraitSpec {
  id: AgentAvatarPortraitId;
  src: string;
  motionSrc?: string;
  label: string;
  isHidden?: boolean;
}

const HIDDEN_AVATARS_STORAGE_KEY = "nodalstudio:agents:hidden-avatars-unlocked";

/**
 * Standard 12 original global studio portrait avatars.
 * To add a portrait, drop a 256x256 WebP (and optional 256x256 silent MP4) in `assets/agent-avatars/`.
 */
export const AVATAR_PORTRAIT_REGISTRY: readonly AvatarPortraitSpec[] = [
  { id: "taoist-brows", src: taoistBrowsSrc, label: "Taoist Brows" },
  { id: "origami-sage", src: origamiSageSrc, label: "Origami Sage" },
  { id: "turban-virtuoso", src: turbanVirtuosoSrc, label: "Turban Virtuoso" },
  { id: "paris-crescent", src: parisCrescentSrc, label: "Paris Crescent" },
  { id: "nordic-monolith", src: nordicMonolithSrc, label: "Nordic Monolith" },
  { id: "caramel-halos", src: caramelHalosSrc, label: "Caramel Halos" },
  { id: "peony-opera", src: peonyOperaSrc, label: "Peony Opera" },
  { id: "jaipur-star", src: jaipurStarSrc, label: "Jaipur Star" },
  { id: "seoul-prism", src: seoulPrismSrc, label: "Seoul Prism" },
  { id: "oaxaca-braids", src: oaxacaBraidsSrc, label: "Oaxaca Braids" },
  { id: "venice-curl", src: veniceCurlSrc, label: "Venice Curl" },
  { id: "cairo-kohl", src: cairoKohlSrc, label: "Cairo Kohl" },
];

/**
 * 6 unlockable Secret Legend portraits — playful exaggerated homages to iconic thinkers
 * across cultures (unlocked via easter egg in the profile sheet).
 */
export const HIDDEN_AVATAR_PORTRAIT_REGISTRY: readonly AvatarPortraitSpec[] = [
  { id: "legend-einstein", src: legendEinsteinSrc, label: "Relativity Cloud", isHidden: true },
  { id: "legend-gauss", src: legendGaussSrc, label: "Gauss", isHidden: true },
  { id: "legend-laozi", src: legendLaoziSrc, label: "Laozi", isHidden: true },
  { id: "legend-confucius", src: legendConfuciusSrc, label: "Confucius", isHidden: true },
  { id: "legend-ada", src: legendAdaSrc, label: "Ada Lovelace", isHidden: true },
  { id: "legend-ramanujan", src: legendRamanujanSrc, label: "Ramanujan", isHidden: true },
];

export const ALL_AVATAR_PORTRAIT_REGISTRY: readonly AvatarPortraitSpec[] = [
  ...AVATAR_PORTRAIT_REGISTRY,
  ...HIDDEN_AVATAR_PORTRAIT_REGISTRY,
];

export const AGENT_AVATAR_PORTRAIT_IDS: readonly AgentAvatarPortraitId[] =
  AVATAR_PORTRAIT_REGISTRY.map((item) => item.id);

export const HIDDEN_AVATAR_PORTRAIT_IDS: readonly AgentAvatarPortraitId[] =
  HIDDEN_AVATAR_PORTRAIT_REGISTRY.map((item) => item.id);

const PORTRAIT_BY_ID = new Map<AgentAvatarPortraitId, AvatarPortraitSpec>(
  ALL_AVATAR_PORTRAIT_REGISTRY.map((item) => [item.id, item]),
);

export function isValidPortraitId(value: unknown): value is AgentAvatarPortraitId {
  return typeof value === "string" && PORTRAIT_BY_ID.has(value as AgentAvatarPortraitId);
}

export function isHiddenPortraitId(value: unknown): boolean {
  return isValidPortraitId(value) && PORTRAIT_BY_ID.get(value)?.isHidden === true;
}

export function isHiddenAvatarsUnlocked(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(HIDDEN_AVATARS_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function unlockHiddenAvatars(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(HIDDEN_AVATARS_STORAGE_KEY, "1");
    }
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

/**
 * Default visual identity for each built-in engineering role preset.
 */
export const PRESET_AVATAR_IDENTITIES: Record<Exclude<AgentPresetKey, "custom">, AgentAvatarIdentity> = {
  lead: { portraitId: "taoist-brows" },
  architect: { portraitId: "origami-sage" },
  developer: { portraitId: "turban-virtuoso" },
  reviewer: { portraitId: "paris-crescent" },
  tester: { portraitId: "nordic-monolith" },
  database: { portraitId: "caramel-halos" },
};

export function getAvatarPortraitSpec(portraitId: AgentAvatarPortraitId): AvatarPortraitSpec {
  return PORTRAIT_BY_ID.get(portraitId) ?? AVATAR_PORTRAIT_REGISTRY[0];
}

function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * Resolves a portrait identity for any agent role, smoothly migrating legacy records
 * without a valid `avatarId` via preset mapping or deterministic ID hashing.
 */
export function resolveAgentIdentity(
  role: Pick<AgentRoleRecord, "id" | "isLead" | "avatarId" | "presetKey">,
): AgentAvatarIdentity {
  if (isValidPortraitId(role.avatarId)) {
    return { portraitId: role.avatarId };
  }
  const isLead = role.id === LEAD_AGENT_ID || role.isLead === true || role.presetKey === "lead";
  if (isLead) {
    return PRESET_AVATAR_IDENTITIES.lead;
  }
  if (role.presetKey && role.presetKey !== "custom") {
    const preset = PRESET_AVATAR_IDENTITIES[role.presetKey];
    if (preset) {
      return preset;
    }
  }
  const nonLeadPool = AGENT_AVATAR_PORTRAIT_IDS.filter((id) => id !== PRESET_AVATAR_IDENTITIES.lead.portraitId);
  const h = hashString(role.id || "agent");
  return {
    portraitId: nonLeadPool[h % nonLeadPool.length] ?? AGENT_AVATAR_PORTRAIT_IDS[0],
  };
}

/**
 * Picks a fresh random portrait that avoids repeating the current portrait (and prefers
 * portraits not yet assigned to other active agents when `usedIds` is provided).
 * Supports `rareHiddenChance` (0..1) for surprise blind-box drops of the 6 Hidden Legends.
 */
export function randomizeAgentIdentity(
  current?: Partial<AgentAvatarIdentity>,
  usedIds?: readonly AgentAvatarPortraitId[],
  options?: { includeHidden?: boolean; hiddenOnly?: boolean; rareHiddenChance?: number },
): AgentAvatarIdentity {
  const triggerHidden =
    options?.hiddenOnly === true ||
    (typeof options?.rareHiddenChance === "number" &&
      options.rareHiddenChance > 0 &&
      Math.random() < options.rareHiddenChance);

  const poolSource = triggerHidden
    ? HIDDEN_AVATAR_PORTRAIT_IDS
    : options?.includeHidden
      ? [...AGENT_AVATAR_PORTRAIT_IDS, ...HIDDEN_AVATAR_PORTRAIT_IDS]
      : AGENT_AVATAR_PORTRAIT_IDS;

  const excluded = new Set<AgentAvatarPortraitId>(usedIds ?? []);
  if (current?.portraitId) {
    excluded.add(current.portraitId);
  }
  const unusedPool = poolSource.filter((id) => !excluded.has(id));
  if (unusedPool.length > 0) {
    return { portraitId: unusedPool[Math.floor(Math.random() * unusedPool.length)] };
  }
  const fallbackPool = current?.portraitId && poolSource.length > 1
    ? poolSource.filter((id) => id !== current.portraitId)
    : poolSource;
  return { portraitId: fallbackPool[Math.floor(Math.random() * fallbackPool.length)] };
}
