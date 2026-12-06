import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { Button } from "../../design-system/Button";
import "../../design-system/pass-card.css";
import { useI18n } from "../../i18n";
import type {
  NativeAgentModelCatalog,
  NativeAgentToolStatus,
} from "../../platform/agent-tools";
import { ActionIcon } from "../ActionIcon";
import {
  LEAD_AGENT_ID,
  type AgentAvatarPortraitId,
  type AgentNativeTool,
  type AgentRoleRecord,
  type AgentRuntimeConfig,
  type AgentWorkspaceDefaults,
} from "../code-view/agents/agent-types";
import { AgentEnginePicker } from "./AgentEnginePicker";
import { AgentProfileCapabilityFields } from "./model-picker/AgentCapabilityPicker";
import { buildDefaultWorkspaceConfig } from "./model-picker/engine-capabilities";
import {
  AgentAvatar,
  getAvatarPortraitLabel,
  getAvatarPortraitSpec,
  HIDDEN_AVATAR_PORTRAIT_IDS,
  ILLUSTRATED_AVATAR_PORTRAIT_IDS,
  isDefaultOrPortraitAgentLabel,
  isHiddenPortraitId,
  randomizeAgentIdentity,
  resolveAgentIdentity,
  type AgentAvatarIdentity,
} from "./avatar";
import { isReducedMotionPreferred } from "./avatar/avatar-motion-scheduler";

const GUARANTEED_HIDDEN_ROLL_AT = 4;
const RARE_HIDDEN_ROLL_CHANCE = 0.25;
/** Decelerating blind-box slot-reel cadence (ms between frames; ~620ms total). */
const ROLL_STEP_DELAYS_MS = [55, 65, 80, 100, 135, 185] as const;

function buildRollSequence(
  startId: AgentAvatarPortraitId,
  targetId: AgentAvatarPortraitId,
  intermediateCount: number,
): AgentAvatarPortraitId[] {
  const pool = [...ILLUSTRATED_AVATAR_PORTRAIT_IDS, ...HIDDEN_AVATAR_PORTRAIT_IDS].filter(
    (id) => id !== startId && id !== targetId,
  );
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return [...pool.slice(0, intermediateCount), targetId];
}

function formatBadgeSerial(roleId: string, isLead: boolean): string {
  if (isLead) return "NO. 01";
  let hash = 0;
  for (let i = 0; i < roleId.length; i += 1) {
    hash = ((hash << 5) - hash + roleId.charCodeAt(i)) | 0;
  }
  const num = (Math.abs(hash) % 98) + 2;
  return `NO. ${String(num).padStart(2, "0")}`;
}

export interface AgentProfileUpdate {
  label: string;
  mandate: string;
  nativeTool: AgentNativeTool;
  model?: string | null;
  runtime?: AgentRuntimeConfig;
  identity: AgentAvatarIdentity;
  pinned: boolean;
}

export interface AgentProfileSheetProps {
  role: AgentRoleRecord;
  defaultTool: AgentNativeTool;
  workspaceDefaults?: AgentWorkspaceDefaults;
  catalogs?: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>;
  toolLabels: Record<AgentNativeTool, string>;
  nativeTools: readonly NativeAgentToolStatus[];
  onDismiss: () => void;
  onSave: (update: AgentProfileUpdate) => Promise<void> | void;
  onDelete?: (roleId: string) => Promise<void> | void;
}

export function AgentProfileSheet({
  role,
  defaultTool,
  workspaceDefaults,
  catalogs = {},
  toolLabels,
  nativeTools,
  onDismiss,
  onSave,
  onDelete,
}: AgentProfileSheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const isLead = role.id === LEAD_AGENT_ID || role.isLead === true;

  const effectiveWorkspaceDefaults = useMemo(
    () => buildDefaultWorkspaceConfig(defaultTool, workspaceDefaults),
    [defaultTool, workspaceDefaults],
  );

  const [label, setLabel] = useState(role.label);
  const [mandate, setMandate] = useState(role.mandate ?? "");
  const [nativeTool, setNativeTool] = useState<AgentNativeTool>(role.nativeTool ?? defaultTool);
  const [model, setModel] = useState<string | null>(role.runtime?.model ?? role.model ?? null);
  const [runtime, setRuntime] = useState<AgentRuntimeConfig>(() => ({
    ...(role.runtime ?? {}),
  }));
  const [identity, setIdentity] = useState<AgentAvatarIdentity>(() => resolveAgentIdentity(role));
  const [displayPortraitId, setDisplayPortraitId] = useState<AgentAvatarPortraitId>(
    () => resolveAgentIdentity(role).portraitId,
  );
  const [rollTick, setRollTick] = useState(0);
  const [isRolling, setIsRolling] = useState(false);
  const [landedKind, setLandedKind] = useState<"normal" | "hidden" | null>(null);
  const [rollCount, setRollCount] = useState(0);
  const [seenHidden, setSeenHidden] = useState<boolean>(() => isHiddenPortraitId(role.avatarId));
  const [pinned, setPinned] = useState<boolean>(isLead ? true : Boolean(role.pinned));
  const [busy, setBusy] = useState(false);

  const rollTimersRef = useRef<number[]>([]);
  const pendingAutoLabelRef = useRef<string | null>(null);
  const initialPortraitIdRef = useRef<AgentAvatarPortraitId>(identity.portraitId);
  const drawerRef = useRef<HTMLFormElement | null>(null);

  const displayedPortrait = getAvatarPortraitSpec(displayPortraitId);
  const isDisplayedLegend = displayedPortrait.isHidden === true;
  const badgeSerial = useMemo(
    () => formatBadgeSerial(role.id, isLead),
    [role.id, isLead],
  );

  const clearRollTimers = useCallback(() => {
    for (const timerId of rollTimersRef.current) {
      window.clearTimeout(timerId);
    }
    rollTimersRef.current = [];
  }, []);

  useEffect(() => clearRollTimers, [clearRollTimers]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, onDismiss]);

  useEffect(() => {
    drawerRef.current?.focus({ preventScroll: true });
  }, []);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    clearRollTimers();
    const pendingAutoLabel = pendingAutoLabelRef.current;
    pendingAutoLabelRef.current = null;
    const resolvedLabel =
      pendingAutoLabel
      ?? (label.trim()
        || (identity.portraitId !== initialPortraitIdRef.current
          ? getAvatarPortraitLabel(identity.portraitId, t)
          : role.label));
    setBusy(true);
    try {
      await onSave({
        label: resolvedLabel,
        mandate: mandate.trim(),
        nativeTool,
        model,
        runtime: {
          ...runtime,
          model,
        },
        identity,
        pinned: isLead ? true : pinned,
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (isLead || !onDelete || busy) return;
    clearRollTimers();
    setBusy(true);
    try {
      await onDelete(role.id);
    } finally {
      setBusy(false);
    }
  }

  function handleRandomizeAvatar() {
    clearRollTimers();
    const nextRoll = rollCount + 1;
    setRollCount(nextRoll);
    const forceHidden = !seenHidden && nextRoll === GUARANTEED_HIDDEN_ROLL_AT;
    const next = randomizeAgentIdentity(identity, undefined, {
      hiddenOnly: forceHidden,
      rareHiddenChance: RARE_HIDDEN_ROLL_CHANCE,
    });
    const nextIsHidden = isHiddenPortraitId(next.portraitId);
    if (nextIsHidden) {
      setSeenHidden(true);
    }
    const shouldSyncLabel = pendingAutoLabelRef.current !== null || isDefaultOrPortraitAgentLabel(label);
    const nextPortraitLabel = getAvatarPortraitLabel(next.portraitId, t);

    // Commit target identity immediately so clicking Done mid-roll saves the exact chosen portrait
    setIdentity(next);

    if (isReducedMotionPreferred()) {
      pendingAutoLabelRef.current = null;
      if (shouldSyncLabel) {
        setLabel(nextPortraitLabel);
      }
      setIsRolling(false);
      setDisplayPortraitId(next.portraitId);
      setLandedKind(nextIsHidden ? "hidden" : "normal");
      return;
    }

    pendingAutoLabelRef.current = shouldSyncLabel ? nextPortraitLabel : null;

    const sequence = buildRollSequence(
      displayPortraitId,
      next.portraitId,
      ROLL_STEP_DELAYS_MS.length,
    );

    for (const id of sequence) {
      const { src } = getAvatarPortraitSpec(id);
      if (src) {
        const img = new Image();
        img.src = src;
      }
    }

    setLandedKind(null);
    setIsRolling(true);

    setDisplayPortraitId(sequence[0]);
    setRollTick((tick) => tick + 1);

    let elapsed = 0;
    for (let step = 1; step < sequence.length; step += 1) {
      elapsed += ROLL_STEP_DELAYS_MS[step - 1];
      const portraitId = sequence[step];
      const isFinalStep = step === sequence.length - 1;
      const timerId = window.setTimeout(() => {
        setDisplayPortraitId(portraitId);
        setRollTick((tick) => tick + 1);
        if (isFinalStep) {
          if (pendingAutoLabelRef.current !== null) {
            setLabel(pendingAutoLabelRef.current);
            pendingAutoLabelRef.current = null;
          }
          setIsRolling(false);
          setLandedKind(nextIsHidden ? "hidden" : "normal");
          const settleTimer = window.setTimeout(() => {
            setLandedKind(null);
          }, 720);
          rollTimersRef.current.push(settleTimer);
        }
      }, elapsed);
      rollTimersRef.current.push(timerId);
    }
  }

  return (
    <div
      className="agent-profile-drawer-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) {
          onDismiss();
        }
      }}
    >
      <div
        className="agent-badge-assembly"
        data-legend={isDisplayedLegend ? "true" : "false"}
      >
        {/* Minimalist lanyard strap & brushed metallic clasp emerging from toolbar seam */}
        <div className="agent-badge-lanyard" aria-hidden="true">
          <span className="pass-card-strap" />
          <span className="pass-card-clasp" />
        </div>

        <form
          ref={drawerRef}
          role="dialog"
          tabIndex={-1}
          aria-labelledby={titleId}
          className="agent-profile-sheet agent-badge-card pass-card ds-surface"
          data-legend={isDisplayedLegend ? "true" : "false"}
          data-landed={landedKind ?? "none"}
          onSubmit={(event) => void handleSubmit(event)}
        >
          {/* Die-cut elliptical lanyard slot punch */}
          <div className="agent-badge-punch-row" aria-hidden="true">
            <span className="pass-card-slot" />
          </div>

          <header className="agent-badge-header">
            <div className="pass-card-brand">
              <span className="pass-card-dot" aria-hidden="true" />
              <h2 id={titleId} className="pass-card-title">
                NODAL STUDIO · PASS
              </h2>
            </div>
            <div className="agent-badge-header-right">
              <span className="agent-badge-serial">
                {isDisplayedLegend ? "★ LEGEND" : badgeSerial}
              </span>
              <button
                type="button"
                className="agent-profile-sheet-close"
                aria-label={t("agentsWorkspace.rosterClose")}
                disabled={busy}
                onClick={onDismiss}
              >
                <ActionIcon name="close" />
              </button>
            </div>
          </header>

          <div className="agent-profile-sheet-body agent-badge-body">
            {/* ID Photo Portrait + 1-click blind-box roll */}
            <div className="agent-profile-hero">
              <button
                type="button"
                className="agent-profile-hero-trigger"
                data-rolling={isRolling ? "true" : "false"}
                data-landed={landedKind ?? "none"}
                disabled={busy}
                onClick={handleRandomizeAvatar}
              >
                <span className="agent-profile-hero-avatar-ring" title={t(displayedPortrait.labelKey)}
                  style={displayedPortrait.workPassOffset ? { "--agent-profile-portrait-offset": displayedPortrait.workPassOffset } as CSSProperties : undefined}>
                  <AgentAvatar
                    portraitId={displayPortraitId}
                    size="xxl"
                    ambient={!isRolling}
                    rollTick={rollTick}
                    badge={isLead || pinned ? "star" : null}
                  />
                </span>
                <span className="agent-profile-hero-link">
                  <ActionIcon name="refresh" />
                  <span>{t("agentsWorkspace.rosterChangeAvatar")}</span>
                </span>
              </button>
            </div>

            {/* Printed inline-editable Name & Role Title directly on the badge face */}
            <div className="agent-badge-identity">
              <input
                type="text"
                className="agent-badge-name-input"
                value={label}
                maxLength={60}
                onChange={(event) => {
                  pendingAutoLabelRef.current = null;
                  setLabel(event.currentTarget.value);
                }}
                placeholder={t("agentsWorkspace.agentNamePlaceholder")}
                aria-label={t("agentsWorkspace.sheetFieldName")}
              />
              <textarea
                rows={2}
                className="agent-badge-mandate-input"
                value={mandate}
                maxLength={400}
                onChange={(event) => setMandate(event.currentTarget.value)}
                placeholder={t("agentsWorkspace.sheetMandatePlaceholder")}
                aria-label={t("agentsWorkspace.sheetFieldMandate")}
              />
            </div>

            {/* Perforated badge divider + Engine chip clearance */}
            <section className="agent-badge-engine-section">
              <div className="agent-badge-section-bar">
                <span className="agent-profile-engine-heading">{t("agentsWorkspace.sheetFieldTool")}</span>
                {!isLead && (
                  <label className="agent-badge-pin-inline">
                    <span>{t("agentsWorkspace.rosterPinAgent")}</span>
                    <input
                      type="checkbox"
                      className="ds-switch"
                      checked={pinned}
                      onChange={(event) => setPinned(event.currentTarget.checked)}
                    />
                  </label>
                )}
              </div>
              <AgentEnginePicker
                value={nativeTool}
                toolLabels={toolLabels}
                nativeTools={nativeTools}
                onChange={(nextTool) => {
                  setNativeTool(nextTool);
                  setModel(null);
                  setRuntime((prev) => ({
                    ...prev,
                    useWorkspaceDefault: false,
                    model: null,
                  }));
                }}
              />
              <AgentProfileCapabilityFields
                tool={nativeTool}
                model={model}
                runtime={runtime}
                workspaceDefaults={effectiveWorkspaceDefaults}
                toolLabels={toolLabels}
                nativeTools={nativeTools}
                catalogs={catalogs}
                onChange={(update) => {
                  setNativeTool(update.nativeTool);
                  setModel(update.model);
                  setRuntime(update.runtime);
                }}
              />
            </section>
          </div>

          <footer className="pass-card-footer">
            <div className="agent-profile-sheet-footer-left">
              {!isLead && onDelete ? (
                <Button
                  type="button"
                  variant="danger"
                  size="small"
                  disabled={busy}
                  onClick={() => void handleDelete()}
                >
                  {t("agentsWorkspace.removeAgent")}
                </Button>
              ) : (
                <span className="pass-card-barcode" aria-hidden="true" />
              )}
            </div>
            <div className="agent-profile-sheet-footer-right">
              <Button type="button" size="small" disabled={busy} onClick={onDismiss}>
                {t("agentsWorkspace.rosterCancel")}
              </Button>
              <Button type="submit" variant="primary" size="small" busy={busy}>
                {t("agentsWorkspace.rosterDone")}
              </Button>
            </div>
          </footer>
        </form>
      </div>
    </div>
  );
}
