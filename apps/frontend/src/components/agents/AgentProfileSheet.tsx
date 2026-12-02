import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { NativeAgentToolStatus } from "../../platform/agent-tools";
import { ActionIcon } from "../ActionIcon";
import {
  LEAD_AGENT_ID,
  type AgentAvatarPortraitId,
  type AgentNativeTool,
  type AgentRoleRecord,
} from "../code-view/agents/agent-types";
import { AgentEnginePicker } from "./AgentEnginePicker";
import {
  AgentAvatar,
  ALL_AVATAR_PORTRAIT_REGISTRY,
  getAvatarPortraitSpec,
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
  const pool = ALL_AVATAR_PORTRAIT_REGISTRY.map((item) => item.id).filter(
    (id) => id !== startId && id !== targetId,
  );
  // Fisher-Yates shuffle for varied, non-repeating preview frames
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return [...pool.slice(0, intermediateCount), targetId];
}

export interface AgentProfileUpdate {
  label: string;
  mandate: string;
  nativeTool: AgentNativeTool;
  identity: AgentAvatarIdentity;
  pinned: boolean;
}

export interface AgentProfileSheetProps {
  role: AgentRoleRecord;
  defaultTool: AgentNativeTool;
  toolLabels: Record<AgentNativeTool, string>;
  nativeTools: readonly NativeAgentToolStatus[];
  onDismiss: () => void;
  onSave: (update: AgentProfileUpdate) => Promise<void> | void;
  onDelete?: (roleId: string) => Promise<void> | void;
}

export function AgentProfileSheet({
  role,
  defaultTool,
  toolLabels,
  nativeTools,
  onDismiss,
  onSave,
  onDelete,
}: AgentProfileSheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const isLead = role.id === LEAD_AGENT_ID || role.isLead === true;

  const [label, setLabel] = useState(role.label);
  const [mandate, setMandate] = useState(role.mandate ?? "");
  const [nativeTool, setNativeTool] = useState<AgentNativeTool>(role.nativeTool ?? defaultTool);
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

  const clearRollTimers = useCallback(() => {
    for (const timerId of rollTimersRef.current) {
      window.clearTimeout(timerId);
    }
    rollTimersRef.current = [];
  }, []);

  useEffect(() => clearRollTimers, [clearRollTimers]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    clearRollTimers();
    setBusy(true);
    try {
      await onSave({
        label: label.trim() || role.label,
        mandate: mandate.trim(),
        nativeTool,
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
    // Commit target identity immediately so clicking Done mid-roll saves the exact chosen portrait
    setIdentity(next);

    if (isReducedMotionPreferred()) {
      setIsRolling(false);
      setDisplayPortraitId(next.portraitId);
      setLandedKind(nextIsHidden ? "hidden" : "normal");
      return;
    }

    const sequence = buildRollSequence(
      displayPortraitId,
      next.portraitId,
      ROLL_STEP_DELAYS_MS.length,
    );

    // Pre-warm local WebP images so rapid 55ms ticks render with zero flash
    for (const id of sequence) {
      const img = new Image();
      img.src = getAvatarPortraitSpec(id).src;
    }

    setLandedKind(null);
    setIsRolling(true);

    // Step 0 immediately on click for crisp tactile response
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
          setIsRolling(false);
          setLandedKind(nextIsHidden ? "hidden" : "normal");
          const settleTimer = window.setTimeout(() => {
            setLandedKind(null);
          }, 520);
          rollTimersRef.current.push(settleTimer);
        }
      }, elapsed);
      rollTimersRef.current.push(timerId);
    }
  }

  return (
    <ModalSurface labelledBy={titleId} onDismiss={() => { if (!busy) onDismiss(); }}>
      <form
        className="agent-profile-sheet ds-surface"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <header className="agent-profile-sheet-header">
          <h2 id={titleId}>{t("agentsWorkspace.rosterEditAgent")}</h2>
          <button
            type="button"
            className="agent-profile-sheet-close"
            aria-label={t("agentsWorkspace.rosterClose")}
            disabled={busy}
            onClick={onDismiss}
          >
            <ActionIcon name="close" />
          </button>
        </header>

        <div className="agent-profile-sheet-body">
          {/* Large centered Squircle portrait — decelerating blind-box roll on click */}
          <div className="agent-profile-hero">
            <button
              type="button"
              className="agent-profile-hero-trigger"
              data-rolling={isRolling ? "true" : "false"}
              data-landed={landedKind ?? "none"}
              onClick={handleRandomizeAvatar}
            >
              <span className="agent-profile-hero-avatar-ring">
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

          <section className="agent-profile-sheet-group">
            <label className="agent-profile-sheet-row">
              <span className="agent-profile-sheet-row-label">{t("agentsWorkspace.sheetFieldName")}</span>
              <input
                type="text"
                data-modal-focus
                value={label}
                maxLength={60}
                onChange={(event) => setLabel(event.currentTarget.value)}
                placeholder={t("agentsWorkspace.agentNamePlaceholder")}
              />
            </label>

            <label className="agent-profile-sheet-row agent-profile-sheet-row--multiline">
              <span className="agent-profile-sheet-row-label">{t("agentsWorkspace.sheetFieldMandate")}</span>
              <textarea
                rows={2}
                value={mandate}
                maxLength={400}
                onChange={(event) => setMandate(event.currentTarget.value)}
                placeholder={t("agentsWorkspace.sheetMandatePlaceholder")}
                aria-label={t("agentsWorkspace.sheetFieldMandate")}
              />
            </label>

            {!isLead && (
              <label className="agent-profile-sheet-row agent-profile-sheet-row--toggle">
                <span className="agent-profile-sheet-row-label">{t("agentsWorkspace.rosterPinAgent")}</span>
                <input
                  type="checkbox"
                  className="ds-switch"
                  checked={pinned}
                  onChange={(event) => setPinned(event.currentTarget.checked)}
                />
              </label>
            )}
          </section>

          <section className="agent-profile-engine-section">
            <span className="agent-profile-engine-heading">{t("agentsWorkspace.sheetFieldTool")}</span>
            <AgentEnginePicker
              value={nativeTool}
              toolLabels={toolLabels}
              nativeTools={nativeTools}
              onChange={setNativeTool}
            />
          </section>
        </div>

        <footer className="agent-profile-sheet-footer">
          <div className="agent-profile-sheet-footer-left">
            {!isLead && onDelete && (
              <Button
                type="button"
                variant="danger"
                size="small"
                disabled={busy}
                onClick={() => void handleDelete()}
              >
                {t("agentsWorkspace.removeAgent")}
              </Button>
            )}
          </div>
          <div className="agent-profile-sheet-footer-right">
            <Button type="button" disabled={busy} onClick={onDismiss}>
              {t("agentsWorkspace.rosterCancel")}
            </Button>
            <Button type="submit" variant="primary" busy={busy}>
              {t("agentsWorkspace.rosterDone")}
            </Button>
          </div>
        </footer>
      </form>
    </ModalSurface>
  );
}
