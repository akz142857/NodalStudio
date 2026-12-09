import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { useI18n } from "../../i18n";
import type { AutonomyLevel, OrchestratorMode } from "../../platform/agent-cli-driver";
import { ActionIcon } from "../ActionIcon";

const MODE_OPTIONS: ReadonlyArray<{
  key: OrchestratorMode;
  labelKey:
    | "agentsWorkspace.orchestrator.modeAuto"
    | "agentsWorkspace.orchestrator.modeOrchestrate"
    | "agentsWorkspace.orchestrator.modeDirect";
  descKey:
    | "agentsWorkspace.orchestrator.modeAutoDesc"
    | "agentsWorkspace.orchestrator.modeOrchestrateDesc"
    | "agentsWorkspace.orchestrator.modeDirectDesc";
}> = [
  {
    key: "auto",
    labelKey: "agentsWorkspace.orchestrator.modeAuto",
    descKey: "agentsWorkspace.orchestrator.modeAutoDesc",
  },
  {
    key: "orchestrate",
    labelKey: "agentsWorkspace.orchestrator.modeOrchestrate",
    descKey: "agentsWorkspace.orchestrator.modeOrchestrateDesc",
  },
  {
    key: "direct",
    labelKey: "agentsWorkspace.orchestrator.modeDirect",
    descKey: "agentsWorkspace.orchestrator.modeDirectDesc",
  },
];

const AUTONOMY_STOPS: ReadonlyArray<{
  level: AutonomyLevel;
  index: number;
  labelKey:
    | "agentsWorkspace.orchestrator.autonomyL1Label"
    | "agentsWorkspace.orchestrator.autonomyL2Label"
    | "agentsWorkspace.orchestrator.autonomyL3Label";
  descKey:
    | "agentsWorkspace.orchestrator.autonomyL1Desc"
    | "agentsWorkspace.orchestrator.autonomyL2Desc"
    | "agentsWorkspace.orchestrator.autonomyL3Desc";
}> = [
  {
    level: "L1",
    index: 0,
    labelKey: "agentsWorkspace.orchestrator.autonomyL1Label",
    descKey: "agentsWorkspace.orchestrator.autonomyL1Desc",
  },
  {
    level: "L2",
    index: 1,
    labelKey: "agentsWorkspace.orchestrator.autonomyL2Label",
    descKey: "agentsWorkspace.orchestrator.autonomyL2Desc",
  },
  {
    level: "L3",
    index: 2,
    labelKey: "agentsWorkspace.orchestrator.autonomyL3Label",
    descKey: "agentsWorkspace.orchestrator.autonomyL3Desc",
  },
];

export function LeadModeBadge() {
  const { t } = useI18n();
  return <span className="agents-lead-mode-badge">
    <ActionIcon name="git" />{t("agentsWorkspace.orchestrator.modeOrchestrate")}
  </span>;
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
  const title = t(direct ? "agentsWorkspace.orchestrator.modeDirect" : activeStop.labelKey);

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
        aria-label={direct ? title : `${t("agentsWorkspace.orchestrator.autonomyLabel")}: ${title} (${activeStop.level})`}
        data-level={direct ? undefined : value}
        data-open={open ? "true" : "false"}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ActionIcon name={direct ? "comment" : value === "L3" ? "bolt" : "shield"} />
        <span>{title}</span>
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
              {!direct && value !== "L2" && <button type="button" className="agents-autonomy-reset" onClick={() => {
                trackRef.current?.focus({ preventScroll: true });
                onChange("L2");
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
            aria-valuemax={3}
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
                onChange("L3");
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
            <span className="agents-autonomy-thumb" aria-hidden="true" />
          </div>}

          <details className="agents-execution-assignment">
            <summary ref={disclosureRef} id={`${popoverId}-assignment`}>
              {t("agentsWorkspace.orchestrator.modeMenuHeading")}
              <ActionIcon name="chevronDown" />
            </summary>
            <div className="agents-execution-options" role="radiogroup" aria-labelledby={`${popoverId}-assignment`}>
              {MODE_OPTIONS.map(option => {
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
