import alBiruniSrc from "../../../assets/agent-avatars/al-biruni.webp";
import archaeopteryxSrc from "../../../assets/agent-avatars/archaeopteryx.webp";
import aryabhataSrc from "../../../assets/agent-avatars/aryabhata.webp";
import benjaminBannekerSrc from "../../../assets/agent-avatars/benjamin-banneker.webp";
import cairoKohlSrc from "../../../assets/agent-avatars/cairo-kohl.webp";
import caramelHalosSrc from "../../../assets/agent-avatars/caramel-halos.webp";
import carolineHerschelSrc from "../../../assets/agent-avatars/caroline-herschel.webp";
import emmyNoetherSrc from "../../../assets/agent-avatars/emmy-noether.webp";
import featheredSerpentSrc from "../../../assets/agent-avatars/feathered-serpent.webp";
import galileoGalileiSrc from "../../../assets/agent-avatars/galileo-galilei.webp";
import hypatiaSrc from "../../../assets/agent-avatars/hypatia.webp";
import ibnAlHaythamSrc from "../../../assets/agent-avatars/ibn-al-haytham.webp";
import jaipurStarSrc from "../../../assets/agent-avatars/jaipur-star.webp";
import joseAntonioDeAlzateSrc from "../../../assets/agent-avatars/jose-antonio-de-alzate.webp";
import legendAdaSrc from "../../../assets/agent-avatars/legend-ada.webp";
import legendConfuciusSrc from "../../../assets/agent-avatars/legend-confucius.webp";
import legendEinsteinSrc from "../../../assets/agent-avatars/legend-einstein.webp";
import legendGaussSrc from "../../../assets/agent-avatars/legend-gauss.webp";
import legendLaoziSrc from "../../../assets/agent-avatars/legend-laozi.webp";
import legendRamanujanSrc from "../../../assets/agent-avatars/legend-ramanujan.webp";
import marieCurieSrc from "../../../assets/agent-avatars/marie-curie.webp";
import nikolaTeslaSrc from "../../../assets/agent-avatars/nikola-tesla.webp";
import nordicMonolithSrc from "../../../assets/agent-avatars/nordic-monolith.webp";
import oaxacaBraidsSrc from "../../../assets/agent-avatars/oaxaca-braids.webp";
import origamiSageSrc from "../../../assets/agent-avatars/origami-sage.webp";
import pabloPicassoSrc from "../../../assets/agent-avatars/pablo-picasso.webp";
import parisCrescentSrc from "../../../assets/agent-avatars/paris-crescent.webp";
import peonyOperaSrc from "../../../assets/agent-avatars/peony-opera.webp";
import qilinSrc from "../../../assets/agent-avatars/qilin.webp";
import sekiTakakazuSrc from "../../../assets/agent-avatars/seki-takakazu.webp";
import seoulPrismSrc from "../../../assets/agent-avatars/seoul-prism.webp";
import simurghSrc from "../../../assets/agent-avatars/simurgh.webp";
import taoistBrowsSrc from "../../../assets/agent-avatars/taoist-brows.webp";
import trilobiteSrc from "../../../assets/agent-avatars/trilobite.webp";
import turbanVirtuosoSrc from "../../../assets/agent-avatars/turban-virtuoso.webp";
import veniceCurlSrc from "../../../assets/agent-avatars/venice-curl.webp";
import woollyMammothSrc from "../../../assets/agent-avatars/woolly-mammoth.webp";
import zhangHengSrc from "../../../assets/agent-avatars/zhang-heng.webp";
import type { StaticMessageKey, Translate } from "../../../i18n/messages";
import { en } from "../../../i18n/messages/en";
import { zhCN } from "../../../i18n/messages/zh-CN";
import type {
  AgentAvatarPortraitId,
  AgentPresetKey,
  AgentRoleRecord,
} from "../../code-view/agents/agent-types";
import { LEAD_AGENT_ID } from "../../code-view/agents/agent-types";

export interface AgentAvatarIdentity {
  portraitId: AgentAvatarPortraitId;
}

interface AvatarPortraitMetadata {
  id: AgentAvatarPortraitId;
  label: string;
  labelKey: StaticMessageKey;
  isHidden?: boolean;
  backgroundColor: `#${string}`;
}

export type AvatarPortraitSpec = AvatarPortraitMetadata & (
  | { src: string; transparent?: true; motionSrc?: string; placeholder?: never }
  | { src?: never; transparent?: never; motionSrc?: never; placeholder: "historical" | "prehistoric" | "mythic" }
);

const HIDDEN_AVATARS_STORAGE_KEY = "nodalstudio:agents:hidden-avatars-unlocked";

// This order is also the fallback for saved agents created without a portrait ID.
const ORIGINAL_AVATAR_PORTRAITS: readonly AvatarPortraitSpec[] = [
  { id: "taoist-brows", backgroundColor: "#7da491", transparent: true, src: taoistBrowsSrc, label: "Taoist Brows", labelKey: "agentsWorkspace.avatar.taoist-brows" },
  { id: "origami-sage", backgroundColor: "#deb280", transparent: true, src: origamiSageSrc, label: "Origami Sage", labelKey: "agentsWorkspace.avatar.origami-sage" },
  { id: "turban-virtuoso", backgroundColor: "#ccafc6", transparent: true, src: turbanVirtuosoSrc, label: "Turban Virtuoso", labelKey: "agentsWorkspace.avatar.turban-virtuoso" },
  { id: "paris-crescent", backgroundColor: "#bfddde", transparent: true, src: parisCrescentSrc, label: "Paris Crescent", labelKey: "agentsWorkspace.avatar.paris-crescent" },
  { id: "nordic-monolith", backgroundColor: "#c97e73", transparent: true, src: nordicMonolithSrc, label: "Nordic Monolith", labelKey: "agentsWorkspace.avatar.nordic-monolith" },
  { id: "caramel-halos", backgroundColor: "#f4e0aa", transparent: true, src: caramelHalosSrc, label: "Caramel Halos", labelKey: "agentsWorkspace.avatar.caramel-halos" },
  { id: "peony-opera", backgroundColor: "#e8ae9c", transparent: true, src: peonyOperaSrc, label: "Peony Opera", labelKey: "agentsWorkspace.avatar.peony-opera" },
  { id: "jaipur-star", backgroundColor: "#bedac6", transparent: true, src: jaipurStarSrc, label: "Jaipur Star", labelKey: "agentsWorkspace.avatar.jaipur-star" },
  { id: "seoul-prism", backgroundColor: "#f4e3a4", transparent: true, src: seoulPrismSrc, label: "Seoul Prism", labelKey: "agentsWorkspace.avatar.seoul-prism" },
  { id: "oaxaca-braids", backgroundColor: "#90c0d1", transparent: true, src: oaxacaBraidsSrc, label: "Oaxaca Braids", labelKey: "agentsWorkspace.avatar.oaxaca-braids" },
  { id: "venice-curl", backgroundColor: "#cda268", transparent: true, src: veniceCurlSrc, label: "Venice Curl", labelKey: "agentsWorkspace.avatar.venice-curl" },
  { id: "cairo-kohl", backgroundColor: "#b6d4cf", transparent: true, src: cairoKohlSrc, label: "Cairo Kohl", labelKey: "agentsWorkspace.avatar.cairo-kohl" },
];

// Replace a placeholder with the approved WebP URL to make it eligible for random selection.
export const AVATAR_PORTRAIT_GROUPS: readonly {
  id: "original" | "historical" | "prehistoric" | "mythic";
  labelKey: StaticMessageKey;
  portraits: readonly AvatarPortraitSpec[];
}[] = [
  { id: "original", labelKey: "agentsWorkspace.avatar.group.original", portraits: ORIGINAL_AVATAR_PORTRAITS },
  {
    id: "historical",
    labelKey: "agentsWorkspace.avatar.group.historical",
    portraits: [
      { id: "zhang-heng", backgroundColor: "#8bb0a4", transparent: true, src: zhangHengSrc, label: "Zhang Heng", labelKey: "agentsWorkspace.avatar.zhang-heng" },
      { id: "seki-takakazu", backgroundColor: "#c7b7d2", transparent: true, src: sekiTakakazuSrc, label: "Seki Takakazu", labelKey: "agentsWorkspace.avatar.seki-takakazu" },
      { id: "aryabhata", backgroundColor: "#e2bc81", transparent: true, src: aryabhataSrc, label: "Aryabhata", labelKey: "agentsWorkspace.avatar.aryabhata" },
      { id: "ibn-al-haytham", backgroundColor: "#b9cbd4", transparent: true, src: ibnAlHaythamSrc, label: "Ibn al-Haytham", labelKey: "agentsWorkspace.avatar.ibn-al-haytham" },
      { id: "al-biruni", backgroundColor: "#98b3cc", transparent: true, src: alBiruniSrc, label: "Al-Biruni", labelKey: "agentsWorkspace.avatar.al-biruni" },
      { id: "hypatia", backgroundColor: "#a4c6c4", transparent: true, src: hypatiaSrc, label: "Hypatia", labelKey: "agentsWorkspace.avatar.hypatia" },
      { id: "galileo-galilei", backgroundColor: "#b4c4bb", transparent: true, src: galileoGalileiSrc, label: "Galileo Galilei", labelKey: "agentsWorkspace.avatar.galileo-galilei" },
      { id: "marie-curie", backgroundColor: "#a8c3d6", transparent: true, src: marieCurieSrc, label: "Marie Curie", labelKey: "agentsWorkspace.avatar.marie-curie" },
      { id: "emmy-noether", backgroundColor: "#c9aac1", transparent: true, src: emmyNoetherSrc, label: "Emmy Noether", labelKey: "agentsWorkspace.avatar.emmy-noether" },
      { id: "caroline-herschel", backgroundColor: "#bcc7da", transparent: true, src: carolineHerschelSrc, label: "Caroline Herschel", labelKey: "agentsWorkspace.avatar.caroline-herschel" },
      { id: "benjamin-banneker", backgroundColor: "#c4aa92", transparent: true, src: benjaminBannekerSrc, label: "Benjamin Banneker", labelKey: "agentsWorkspace.avatar.benjamin-banneker" },
      { id: "jose-antonio-de-alzate", backgroundColor: "#aebc9c", transparent: true, src: joseAntonioDeAlzateSrc, label: "José Antonio de Alzate", labelKey: "agentsWorkspace.avatar.jose-antonio-de-alzate" },
      { id: "nikola-tesla", backgroundColor: "#9fc4c6", transparent: true, src: nikolaTeslaSrc, label: "Nikola Tesla", labelKey: "agentsWorkspace.avatar.nikola-tesla" },
      { id: "pablo-picasso", backgroundColor: "#cbb7d3", transparent: true, src: pabloPicassoSrc, label: "Pablo Picasso", labelKey: "agentsWorkspace.avatar.pablo-picasso" },
    ],
  },
  {
    id: "prehistoric",
    labelKey: "agentsWorkspace.avatar.group.prehistoric",
    portraits: [
      { id: "archaeopteryx", backgroundColor: "#c8b48d", transparent: true, src: archaeopteryxSrc, label: "Archaeopteryx", labelKey: "agentsWorkspace.avatar.archaeopteryx" },
      { id: "woolly-mammoth", backgroundColor: "#a5bec9", transparent: true, src: woollyMammothSrc, label: "Woolly Mammoth", labelKey: "agentsWorkspace.avatar.woolly-mammoth" },
      { id: "trilobite", backgroundColor: "#c7a68b", transparent: true, src: trilobiteSrc, label: "Trilobite", labelKey: "agentsWorkspace.avatar.trilobite" },
    ],
  },
  {
    id: "mythic",
    labelKey: "agentsWorkspace.avatar.group.mythic",
    portraits: [
      { id: "qilin", backgroundColor: "#9dbda9", transparent: true, src: qilinSrc, label: "Qilin", labelKey: "agentsWorkspace.avatar.qilin" },
      { id: "simurgh", backgroundColor: "#c0afd0", transparent: true, src: simurghSrc, label: "Simurgh", labelKey: "agentsWorkspace.avatar.simurgh" },
      { id: "feathered-serpent", backgroundColor: "#a5cdbb", transparent: true, src: featheredSerpentSrc, label: "Feathered Serpent", labelKey: "agentsWorkspace.avatar.feathered-serpent" },
    ],
  },
];

export const AVATAR_PORTRAIT_REGISTRY: readonly AvatarPortraitSpec[] =
  AVATAR_PORTRAIT_GROUPS.flatMap((group) => group.portraits);

/**
 * 6 unlockable Secret Legend portraits — playful exaggerated homages to iconic thinkers
 * across cultures (unlocked via easter egg in the profile sheet).
 */
export const HIDDEN_AVATAR_PORTRAIT_REGISTRY: readonly AvatarPortraitSpec[] = [
  { id: "legend-einstein", backgroundColor: "#7f7bb4", src: legendEinsteinSrc, label: "Einstein", labelKey: "agentsWorkspace.avatar.legend-einstein", isHidden: true },
  { id: "legend-gauss", backgroundColor: "#abcebb", src: legendGaussSrc, label: "Gauss", labelKey: "agentsWorkspace.avatar.legend-gauss", isHidden: true },
  { id: "legend-laozi", backgroundColor: "#a494b4", src: legendLaoziSrc, label: "Laozi", labelKey: "agentsWorkspace.avatar.legend-laozi", isHidden: true },
  { id: "legend-confucius", backgroundColor: "#d26e47", src: legendConfuciusSrc, label: "Confucius", labelKey: "agentsWorkspace.avatar.legend-confucius", isHidden: true },
  { id: "legend-ada", backgroundColor: "#d19d99", src: legendAdaSrc, label: "Ada Lovelace", labelKey: "agentsWorkspace.avatar.legend-ada", isHidden: true },
  { id: "legend-ramanujan", backgroundColor: "#d4a544", src: legendRamanujanSrc, label: "Ramanujan", labelKey: "agentsWorkspace.avatar.legend-ramanujan", isHidden: true },
];

export const ALL_AVATAR_PORTRAIT_REGISTRY: readonly AvatarPortraitSpec[] = [
  ...AVATAR_PORTRAIT_REGISTRY,
  ...HIDDEN_AVATAR_PORTRAIT_REGISTRY,
];

export const AGENT_AVATAR_PORTRAIT_IDS: readonly AgentAvatarPortraitId[] =
  AVATAR_PORTRAIT_REGISTRY.map((item) => item.id);

export const ILLUSTRATED_AVATAR_PORTRAIT_IDS: readonly AgentAvatarPortraitId[] =
  AVATAR_PORTRAIT_REGISTRY.filter((item) => Boolean(item.src)).map((item) => item.id);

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

const LEGACY_RANDOM_PORTRAITS = ORIGINAL_AVATAR_PORTRAITS.filter(
  ({ id }) => id !== PRESET_AVATAR_IDENTITIES.lead.portraitId,
);

export function getAvatarPortraitSpec(portraitId: AgentAvatarPortraitId): AvatarPortraitSpec {
  return PORTRAIT_BY_ID.get(portraitId) ?? AVATAR_PORTRAIT_REGISTRY[0];
}

export function getAvatarPortraitLabel(
  portraitId: AgentAvatarPortraitId,
  t?: Translate,
): string {
  const spec = getAvatarPortraitSpec(portraitId);
  return t ? t(spec.labelKey) : spec.label;
}

const DEFAULT_OR_PORTRAIT_AGENT_LABELS = new Set<string>([
  en["agentsWorkspace.leadAgent"],
  zhCN["agentsWorkspace.leadAgent"],
  en["agentsWorkspace.newAgentName"],
  zhCN["agentsWorkspace.newAgentName"],
  "Relativity Cloud",
  ...ALL_AVATAR_PORTRAIT_REGISTRY.flatMap((item) => [
    item.label,
    en[item.labelKey],
    zhCN[item.labelKey],
  ]),
]);

/**
 * Returns true when an agent's current label is empty, a built-in default placeholder
 * (e.g. "Lead Agent" / "主智能体" / "New Agent" / "新智能体"), or any avatar portrait name.
 * Used to sync the agent's name automatically when rolling/changing avatars without
 * overwriting custom user-entered names.
 */
export function isDefaultOrPortraitAgentLabel(label: string | null | undefined): boolean {
  const trimmed = (label ?? "").trim();
  return trimmed.length === 0 || DEFAULT_OR_PORTRAIT_AGENT_LABELS.has(trimmed);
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
  const h = hashString(role.id || "agent");
  return {
    portraitId: LEGACY_RANDOM_PORTRAITS[h % LEGACY_RANDOM_PORTRAITS.length].id,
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
      ? [...ILLUSTRATED_AVATAR_PORTRAIT_IDS, ...HIDDEN_AVATAR_PORTRAIT_IDS]
      : ILLUSTRATED_AVATAR_PORTRAIT_IDS;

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
