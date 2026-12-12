import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { useI18n, type MessageKey } from "../../i18n";
import type { AutonomyLevel, OrchestratorMode } from "../../platform/agent-cli-driver";
import { ActionIcon } from "../ActionIcon";

const MODE_OPTIONS = {
  auto: {
    key: "auto",
    labelKey: "agentsWorkspace.orchestrator.modeAuto",
    summaryKey: "agentsWorkspace.orchestrator.modeAutoShort",
    descKey: "agentsWorkspace.orchestrator.modeAutoDesc",
  },
  orchestrate: {
    key: "orchestrate",
    labelKey: "agentsWorkspace.orchestrator.modeOrchestrate",
    summaryKey: "agentsWorkspace.orchestrator.modeOrchestrateShort",
    descKey: "agentsWorkspace.orchestrator.modeOrchestrateDesc",
  },
  direct: {
    key: "direct",
    labelKey: "agentsWorkspace.orchestrator.modeDirect",
    summaryKey: "agentsWorkspace.orchestrator.modeDirect",
    descKey: "agentsWorkspace.orchestrator.modeDirectDesc",
  },
} as const satisfies Record<OrchestratorMode, {
  key: OrchestratorMode;
  labelKey: MessageKey;
  summaryKey: MessageKey;
  descKey: MessageKey;
}>;

const AUTONOMY_STOPS: ReadonlyArray<{
  level: AutonomyLevel;
  index: number;
  summaryKey: `agentsWorkspace.orchestrator.autonomy${AutonomyLevel}Short`;
  labelKey: `agentsWorkspace.orchestrator.autonomy${AutonomyLevel}Label`;
  descKey: `agentsWorkspace.orchestrator.autonomy${AutonomyLevel}Desc`;
}> = [
  {
    level: "L1",
    index: 0,
    labelKey: "agentsWorkspace.orchestrator.autonomyL1Label",
    summaryKey: "agentsWorkspace.orchestrator.autonomyL1Short",
    descKey: "agentsWorkspace.orchestrator.autonomyL1Desc",
  },
  {
    level: "L2",
    index: 1,
    labelKey: "agentsWorkspace.orchestrator.autonomyL2Label",
    summaryKey: "agentsWorkspace.orchestrator.autonomyL2Short",
    descKey: "agentsWorkspace.orchestrator.autonomyL2Desc",
  },
  {
    level: "L3",
    index: 2,
    labelKey: "agentsWorkspace.orchestrator.autonomyL3Label",
    summaryKey: "agentsWorkspace.orchestrator.autonomyL3Short",
    descKey: "agentsWorkspace.orchestrator.autonomyL3Desc",
  },
  {
    level: "L4",
    index: 3,
    labelKey: "agentsWorkspace.orchestrator.autonomyL4Label",
    summaryKey: "agentsWorkspace.orchestrator.autonomyL4Short",
    descKey: "agentsWorkspace.orchestrator.autonomyL4Desc",
  },
];

export function SingleAgentExecutionStatus({ engine }: { engine: string }) {
  const { t } = useI18n();
  return (
    <span className="agents-composer-direct-status"
      title={t("agentsWorkspace.evidence.engineDirectReason", { engine })}>
      {t(MODE_OPTIONS.direct.labelKey)}
    </span>
  );
}

export function AgentExecutionPopover({
  value,
  onChange,
  mode,
  onModeChange,
}: {
  value: AutonomyLevel;
  onChange: (next: AutonomyLevel) => void;
  mode: OrchestratorMode;
  onModeChange: (next: OrchestratorMode) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const disclosureRef = useRef<HTMLElement>(null);
  const draggingPointer = useRef<number | null>(null);
  const popoverId = useId();

  const activeStop = AUTONOMY_STOPS.find((s) => s.level === value) ?? AUTONOMY_STOPS[1];
  const lastStop = AUTONOMY_STOPS.length - 1;
  const direct = mode === "direct";
  const modeOption = MODE_OPTIONS[mode];
  const modeLabel = t(modeOption.labelKey);
  const title = direct ? modeLabel : t(activeStop.labelKey);
  const summary = direct ? modeLabel : t("agentsWorkspace.orchestrator.executionSummary", {
    policy: t(activeStop.summaryKey),
    mode: t(modeOption.summaryKey),
  });

  useLayoutEffect(() => {
    if (open) (trackRef.current ?? disclosureRef.current)?.focus({ preventScroll: true });
    else draggingPointer.current = null;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchorRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function changeLevelFromPointer(event: ReactPointerEvent<HTMLDivElement>) {
    const track = event.currentTarget;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const position = getComputedStyle(track).direction === "rtl" ? 1 - ratio : ratio;
    onChange(AUTONOMY_STOPS[Math.round(position * lastStop)].level);
  }

  function handleTrackPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || draggingPointer.current !== null) return;
    draggingPointer.current = event.pointerId;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    changeLevelFromPointer(event);
  }

  function finishTrackPointer(event: ReactPointerEvent<HTMLDivElement>) {
    if (draggingPointer.current === event.pointerId) draggingPointer.current = null;
  }

  return (
    <div className="agents-composer-popover-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className="agents-composer-autonomy-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={direct ? undefined : t("agentsWorkspace.orchestrator.executionSummary", { policy: title, mode: modeLabel })}
        data-level={direct ? undefined : value}
        data-open={open ? "true" : "false"}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ActionIcon name={direct ? "comment" : value === "L3" || value === "L4" ? "bolt" : "shield"} />
        <span>{summary}</span>
      </button>

      {open && (
        <div
          id={popoverId}
          className="agents-autonomy-popover"
          role="dialog"
          aria-label={t("agentsWorkspace.orchestrator.executionSettings")}
        >
          <div className="agents-autonomy-header">
            <div className="agents-autonomy-title-row">
              <strong className="agents-autonomy-title">{title}</strong>
              {!direct && value !== "L4" && <button type="button" className="agents-autonomy-reset" onClick={() => {
                trackRef.current?.focus({ preventScroll: true });
                onChange("L4");
              }}>{t("agentsWorkspace.orchestrator.autonomyReset")}</button>}
            </div>
            <span id={`${popoverId}-description`} className="agents-autonomy-subtitle">
              {t(direct ? "agentsWorkspace.orchestrator.modeDirectDesc" : activeStop.descKey)}
            </span>
          </div>

          {!direct && <div
            ref={trackRef}
            className="agents-autonomy-track"
            role="slider"
            tabIndex={0}
            aria-label={t("agentsWorkspace.orchestrator.autonomyLabel")}
            aria-describedby={`${popoverId}-description`}
            aria-valuemin={1}
            aria-valuemax={AUTONOMY_STOPS.length}
            aria-valuenow={activeStop.index + 1}
            aria-valuetext={`${t(activeStop.labelKey)} (${activeStop.level})`}
            style={{ "--agents-autonomy-position": activeStop.index / lastStop } as CSSProperties}
            onPointerDown={handleTrackPointerDown}
            onPointerMove={(event) => { if (draggingPointer.current === event.pointerId) changeLevelFromPointer(event); }}
            onPointerUp={finishTrackPointer}
            onPointerCancel={finishTrackPointer}
            onLostPointerCapture={finishTrackPointer}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || event.key === "ArrowUp") {
                event.preventDefault();
                const next = AUTONOMY_STOPS[Math.min(lastStop, activeStop.index + 1)];
                if (next) onChange(next.level);
              } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
                event.preventDefault();
                const prev = AUTONOMY_STOPS[Math.max(0, activeStop.index - 1)];
                if (prev) onChange(prev.level);
              } else if (event.key === "Home") {
                event.preventDefault();
                onChange("L1");
              } else if (event.key === "End") {
                event.preventDefault();
                onChange(AUTONOMY_STOPS[lastStop].level);
              }
            }}
          >
            <span className="agents-autonomy-track-fill" aria-hidden="true" />
            <div className="agents-autonomy-dots" aria-hidden="true">
              {AUTONOMY_STOPS.map((stop) => (
                <span
                  key={stop.level}
                  className="agents-autonomy-stop-dot"
                  data-filled={stop.index < activeStop.index ? "true" : undefined}
                />
              ))}
            </div>
            <span className="agents-autonomy-thumb-travel" aria-hidden="true">
              <span className="agents-autonomy-thumb" />
            </span>
          </div>}

          <details className="agents-execution-assignment">
            <summary ref={disclosureRef} id={`${popoverId}-assignment`}>
              {t("agentsWorkspace.orchestrator.modeMenuHeading")}
              <ActionIcon name="chevronDown" />
            </summary>
            <div className="agents-execution-options" role="radiogroup" aria-labelledby={`${popoverId}-assignment`}>
              {Object.values(MODE_OPTIONS).map(option => {
                const id = `${popoverId}-${option.key}`;
                return <label key={option.key} className="agents-execution-option">
                  <input type="radio" name={`${popoverId}-mode`} value={option.key} checked={option.key === mode}
                    aria-labelledby={id} aria-describedby={`${id}-description`} onChange={() => onModeChange(option.key)} />
                  <span>
                    <span id={id}>{t(option.labelKey)}</span>
                    <small id={`${id}-description`}>{t(option.descKey)}</small>
                  </span>
                </label>;
              })}
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
