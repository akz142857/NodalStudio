import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useI18n } from "../../i18n";
import type { AutonomyLevel, OrchestratorMode } from "../../platform/agent-cli-driver";
import { ActionIcon, type ActionIconName } from "../ActionIcon";

const MODE_OPTIONS: ReadonlyArray<{
  key: OrchestratorMode;
  icon: ActionIconName;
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
    icon: "ai",
    labelKey: "agentsWorkspace.orchestrator.modeAuto",
    descKey: "agentsWorkspace.orchestrator.modeAutoDesc",
  },
  {
    key: "orchestrate",
    icon: "git",
    labelKey: "agentsWorkspace.orchestrator.modeOrchestrate",
    descKey: "agentsWorkspace.orchestrator.modeOrchestrateDesc",
  },
  {
    key: "direct",
    icon: "comment",
    labelKey: "agentsWorkspace.orchestrator.modeDirect",
    descKey: "agentsWorkspace.orchestrator.modeDirectDesc",
  },
];

const AUTONOMY_STOPS: ReadonlyArray<{
  level: AutonomyLevel;
  index: number;
  fillPercent: number;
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
    fillPercent: 10,
    labelKey: "agentsWorkspace.orchestrator.autonomyL1Label",
    descKey: "agentsWorkspace.orchestrator.autonomyL1Desc",
  },
  {
    level: "L2",
    index: 1,
    fillPercent: 55,
    labelKey: "agentsWorkspace.orchestrator.autonomyL2Label",
    descKey: "agentsWorkspace.orchestrator.autonomyL2Desc",
  },
  {
    level: "L3",
    index: 2,
    fillPercent: 100,
    labelKey: "agentsWorkspace.orchestrator.autonomyL3Label",
    descKey: "agentsWorkspace.orchestrator.autonomyL3Desc",
  },
];

export function LeadModeMenuButton({
  value,
  canOrchestrate,
  onChange,
}: {
  value: OrchestratorMode;
  canOrchestrate: boolean;
  onChange: (next: OrchestratorMode) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const activeOption = MODE_OPTIONS.find((opt) => opt.key === value) ?? MODE_OPTIONS[0];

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

  return (
    <div className="agents-composer-popover-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className="agents-composer-mode-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${t("agentsWorkspace.orchestrator.modeToggleLabel")}: ${t(activeOption.labelKey)}`}
        title={!canOrchestrate ? t("agentsWorkspace.orchestrator.requiresReadOnlyEngine") : undefined}
        data-mode={value}
        data-open={open ? "true" : "false"}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ActionIcon name={activeOption.icon} />
        <span>{t(activeOption.labelKey)}</span>
        <ActionIcon name="chevronDown" className="agents-composer-trigger-caret" />
      </button>

      {open && (
        <div
          className="agents-composer-mode-popover"
          role="menu"
          aria-label={t("agentsWorkspace.orchestrator.modeToggleLabel")}
        >
          <span className="agents-composer-menu-heading">
            {t("agentsWorkspace.orchestrator.modeMenuHeading")}
          </span>
          {!canOrchestrate && (
            <p className="agents-composer-menu-note" role="note">
              {t("agentsWorkspace.orchestrator.requiresReadOnlyEngine")}
            </p>
          )}
          {MODE_OPTIONS.map((option) => {
            const selected = option.key === value;
            return (
              <button
                key={option.key}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                disabled={!canOrchestrate && option.key !== "direct"}
                className="agents-composer-mode-item"
                data-selected={selected ? "true" : "false"}
                onClick={() => {
                  onChange(option.key);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                <span className="agents-composer-mode-icon" data-mode={option.key}>
                  <ActionIcon name={option.icon} />
                </span>
                <span className="agents-composer-mode-copy">
                  <strong>{t(option.labelKey)}</strong>
                  <span>{t(option.descKey)}</span>
                </span>
                {selected && (
                  <span className="agents-composer-mode-check" aria-hidden="true">
                    <ActionIcon name="check" />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function AutonomySliderPopover({
  value,
  onChange,
}: {
  value: AutonomyLevel;
  onChange: (next: AutonomyLevel) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);

  const activeStop = AUTONOMY_STOPS.find((s) => s.level === value) ?? AUTONOMY_STOPS[1];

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

  function resolveLevelFromClientX(clientX: number): AutonomyLevel {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return value;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    if (ratio < 0.34) return "L1";
    if (ratio < 0.72) return "L2";
    return "L3";
  }

  function handleTrackPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    draggingRef.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    onChange(resolveLevelFromClientX(event.clientX));
  }

  function handleTrackPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    onChange(resolveLevelFromClientX(event.clientX));
  }

  function handleTrackPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }

  return (
    <div className="agents-composer-popover-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className="agents-composer-autonomy-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${t("agentsWorkspace.orchestrator.autonomyLabel")}: ${t(activeStop.labelKey)} (${activeStop.level})`}
        data-level={value}
        data-open={open ? "true" : "false"}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ActionIcon name={value === "L1" ? "shield" : "bolt"} />
        <span>{t(activeStop.labelKey)}</span>
      </button>

      {open && (
        <div
          className="agents-autonomy-popover"
          role="dialog"
          aria-label={t("agentsWorkspace.orchestrator.autonomyLabel")}
          data-level={value}
        >
          <div className="agents-autonomy-header">
            <strong className="agents-autonomy-title" data-level={value}>
              {t(activeStop.labelKey)}
            </strong>
            <span className="agents-autonomy-subtitle">
              {activeStop.level} · {t(activeStop.descKey)}
            </span>
          </div>

          <div
            ref={trackRef}
            className="agents-autonomy-track"
            role="slider"
            tabIndex={0}
            aria-label={t("agentsWorkspace.orchestrator.autonomyLabel")}
            aria-valuemin={1}
            aria-valuemax={3}
            aria-valuenow={activeStop.index + 1}
            aria-valuetext={`${t(activeStop.labelKey)} (${activeStop.level})`}
            data-level={value}
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={handleTrackPointerUp}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || event.key === "ArrowUp") {
                event.preventDefault();
                const next = AUTONOMY_STOPS[Math.min(2, activeStop.index + 1)];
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
            <div
              className="agents-autonomy-track-fill"
              style={{ width: `${activeStop.fillPercent}%` }}
            >
              <span className="agents-autonomy-thumb" aria-hidden="true" />
            </div>

            <div className="agents-autonomy-dots" aria-hidden="true">
              {AUTONOMY_STOPS.map((stop) => (
                <span
                  key={stop.level}
                  className="agents-autonomy-stop-dot"
                  data-passed={stop.index <= activeStop.index ? "true" : "false"}
                />
              ))}
            </div>
          </div>

          <div className="agents-autonomy-scale">
            {AUTONOMY_STOPS.map((stop) => (
              <button
                key={stop.level}
                type="button"
                className="agents-autonomy-scale-btn"
                data-active={stop.level === value ? "true" : "false"}
                onClick={() => onChange(stop.level)}
              >
                {t(stop.labelKey)}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
