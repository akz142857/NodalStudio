import { supportsEnforcedReadOnly } from "../../../platform/agent-engine-registry";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../../i18n";
import {
  isInstalledAgentCli,
  type NativeAgentModelCatalog,
  type NativeAgentToolStatus,
} from "../../../platform/agent-tools";
import { ActionIcon } from "../../ActionIcon";
import { isKeyboardComposing } from "../../keyboard-composition";
import { anchorMoved, appUiScale, focusMenuItem, placeViewportMenu, revealListItem } from "../../popup-layout";
import {
  type AgentCliSandboxMode,
  type AgentNativeTool,
  type AgentReasoningEffort,
  type AgentRuntimeConfig,
  type AgentWorkspaceDefaults,
} from "../../code-view/agents/agent-types";
import { AgentEngineBrandIcon } from "./AgentEngineBrandIcon";
import { AgentReasoningEffortControl } from "./AgentReasoningEffortControl";
import {
  clampEffortForSelection,
  formatModelDisplayName,
  getCatalogForTool,
  getEffortLabel,
  getEffortStopsForSelection,
  getSandboxLabel,
  normalizeEffectiveCliSandbox,
  SANDBOX_DESC_KEYS,
  supportsFastForSelection,
  type ResolvedAgentRuntime,
} from "./engine-capabilities";
import "./model-picker.css";

export interface AgentCapabilityUpdate {
  nativeTool: AgentNativeTool;
  model: string | null;
  runtime: AgentRuntimeConfig;
}

export interface AgentCapabilityPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resolved: ResolvedAgentRuntime;
  workspaceDefaults: AgentWorkspaceDefaults;
  toolLabels: Record<AgentNativeTool, string>;
  nativeTools?: readonly NativeAgentToolStatus[];
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>;
  refreshingTool?: AgentNativeTool | null;
  onRefreshModels?: (tool: AgentNativeTool) => void;
  onRedetectTools?: () => void;
  onChange: (update: AgentCapabilityUpdate) => void;
  placement?: "up" | "down";
  portalHost?: HTMLElement | null;
  triggerLabel?: string;
  disabled?: boolean;
}

const FILTER_THRESHOLD = 10;
const SANDBOX_MODES = ["plan_readonly", "workspace_write", "full_access"] as const;

export function AgentCapabilityPicker({
  open,
  onOpenChange,
  resolved,
  workspaceDefaults,
  toolLabels,
  nativeTools,
  catalogs,
  refreshingTool = null,
  onRefreshModels,
  onRedetectTools,
  onChange,
  placement = "up",
  portalHost,
  triggerLabel,
  disabled,
}: AgentCapabilityPickerProps) {
  const { t } = useI18n();
  const anchorRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const modelListRef = useRef<HTMLDivElement>(null);
  const popupId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);

  const [filterQuery, setFilterQuery] = useState("");
  const [showMore, setShowMore] = useState(false);
  const [sandboxExpanded, setSandboxExpanded] = useState(false);

  const boundTool = resolved.tool;
  const catalog = useMemo(
    () => getCatalogForTool(catalogs, boundTool),
    [boundTool, catalogs],
  );
  const toolStatus = useMemo(
    () => nativeTools?.find((item) => item.id === boundTool),
    [boundTool, nativeTools],
  );
  const toolAvailable = isInstalledAgentCli(toolStatus);
  const showFilterInput = catalog.models.length > FILTER_THRESHOLD;

  const primaryModels = useMemo(
    () => catalog.models.filter((m) => m.tier === "primary"),
    [catalog.models],
  );
  const moreModels = useMemo(
    () => catalog.models.filter((m) => m.tier !== "primary"),
    [catalog.models],
  );
  const filteredModels = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return null;
    return catalog.models.filter(
      (m) => m.displayName.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
    );
  }, [catalog.models, filterQuery]);

  const effortStops = useMemo(
    () => getEffortStopsForSelection(catalogs, boundTool, resolved.model),
    [boundTool, catalogs, resolved.model],
  );
  const supportsFast = useMemo(
    () => supportsFastForSelection(catalogs, boundTool, resolved.model),
    [boundTool, catalogs, resolved.model],
  );
  const displayedEffort = clampEffortForSelection(resolved.reasoningEffort, effortStops);
  const normalizedSandbox = normalizeEffectiveCliSandbox(
    resolved.cliSandbox,
    normalizeEffectiveCliSandbox(workspaceDefaults.cliSandbox),
  );

  const prevOpenRef = useRef(open);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    setFilterQuery("");
    setSandboxExpanded(false);
    const activeInMore = Boolean(resolved.model && moreModels.some((m) => m.id === resolved.model));
    setShowMore(activeInMore);
  }, [moreModels, open, resolved.model]);

  const onOpenChangeRef = useRef(onOpenChange);
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);

  function handleOpenChange(nextOpen: boolean) {
    onOpenChange(nextOpen);
  }

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    let origin = trigger.getBoundingClientRect();
    const position = () => {
      origin = trigger.getBoundingClientRect();
      const scale = appUiScale();
      if (portalHost) {
        const alignRight = getComputedStyle(trigger).direction !== "rtl";
        placeViewportMenu(menu, {
          x: alignRight ? origin.right : origin.left,
          y: origin.bottom + 6 * scale,
          above: origin.top - 6 * scale,
          inset: 12,
          alignRight,
        }, scale);
      } else {
        const space = placement === "up" ? origin.top : window.innerHeight - origin.bottom;
        menu.style.setProperty("--agent-cap-available-height", `${Math.max(0, space / scale - 20)}px`);
        menu.style.removeProperty("--agent-cap-inline-offset");
        const bounds = menu.getBoundingClientRect();
        const margin = 12 * scale;
        const left = Math.max(margin, Math.min(bounds.left, window.innerWidth - margin - bounds.width));
        menu.style.setProperty("--agent-cap-inline-offset", `${(left - bounds.left) / scale}px`);
      }
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      if (anchorMoved(trigger, origin)) onOpenChangeRef.current(false);
    };

    position();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    observer?.observe(menu);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, placement, portalHost]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      const menu = menuRef.current;
      const first = showFilterInput ? filterInputRef.current
        : menu?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
          ?? menu?.querySelector<HTMLElement>(".agent-cap-model-row-default");
      focusMenuItem(showFilterInput ? menu : modelListRef.current, first ?? undefined);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, portalHost, showFilterInput]);

  useLayoutEffect(() => {
    if (!open || !sandboxExpanded) return;
    const menu = menuRef.current;
    revealListItem(menu, menu?.querySelector(".agent-cap-sandbox-list"));
  }, [open, sandboxExpanded]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchorRef.current?.contains(event.target) && !menuRef.current?.contains(event.target)) {
        onOpenChangeRef.current(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape" || isKeyboardComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (sandboxExpanded) {
        setSandboxExpanded(false);
        if (portalHost) {
          menuRef.current?.querySelector<HTMLButtonElement>(".agent-cap-sandbox-row")?.focus({ preventScroll: true });
        }
        return;
      }
      onOpenChangeRef.current(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onPointerDown);
    // Use capture phase when hosted in a portal inside a ModalSurface so Escape always
    // dismisses this popover before the parent dialog's Escape/cancel handler fires.
    document.addEventListener("keydown", onKeyDown, Boolean(portalHost));
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, Boolean(portalHost));
    };
  }, [open, portalHost, sandboxExpanded]);

  function handleFloatingKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!open || !portalHost || event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (sandboxExpanded) {
        setSandboxExpanded(false);
        menuRef.current?.querySelector<HTMLButtonElement>(".agent-cap-sandbox-row")?.focus();
      } else {
        onOpenChange(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    }
  }

  const activeModelName = formatModelDisplayName(catalogs, boundTool, resolved.model);
  const defaultModelLabel = t("agentsWorkspace.modelPicker.engineDefaultModel");
  const triggerText = activeModelName ?? (triggerLabel ? defaultModelLabel : toolLabels[boundTool]);

  const triggerTooltipParts = [
    activeModelName ? `${toolLabels[boundTool]} · ${activeModelName}` : `${toolLabels[boundTool]} · ${t("agentsWorkspace.modelPicker.engineDefaultModel")}`,
  ];
  if (displayedEffort !== "default") {
    triggerTooltipParts.push(`${t("agentsWorkspace.modelPicker.effortLabel")}: ${getEffortLabel(displayedEffort, t)}`);
  }
  if (resolved.fastMode && supportsFast) {
    triggerTooltipParts.push(t("agentsWorkspace.modelPicker.fastMode"));
  }
  triggerTooltipParts.push(`${t("agentsWorkspace.modelPicker.cliSandboxLabel")}: ${getSandboxLabel(normalizedSandbox, t)}`);

  function commitModel(nextModel: string | null) {
    const nextStops = getEffortStopsForSelection(catalogs, boundTool, nextModel);
    const nextEffort = clampEffortForSelection(resolved.reasoningEffort, nextStops);
    const nextFast = supportsFastForSelection(catalogs, boundTool, nextModel)
      ? resolved.fastMode
      : false;
    onChange({
      nativeTool: boundTool,
      model: nextModel,
      runtime: {
        useWorkspaceDefault: false,
        model: nextModel,
        reasoningEffort: nextEffort,
        fastMode: nextFast,
        cliSandbox: resolved.rawCliSandbox,
      },
    });
    onOpenChange(false);
    triggerRef.current?.focus();
  }

  function commitEffort(nextEffort: AgentReasoningEffort) {
    onChange({
      nativeTool: boundTool,
      model: resolved.model,
      runtime: {
        useWorkspaceDefault: false,
        model: resolved.model,
        reasoningEffort: nextEffort,
        fastMode: supportsFast ? resolved.fastMode : false,
        cliSandbox: resolved.rawCliSandbox,
      },
    });
  }

  function commitFast(nextFast: boolean) {
    onChange({
      nativeTool: boundTool,
      model: resolved.model,
      runtime: {
        useWorkspaceDefault: false,
        model: resolved.model,
        reasoningEffort: displayedEffort,
        fastMode: nextFast,
        cliSandbox: resolved.rawCliSandbox,
      },
    });
  }

  function commitSandbox(nextSandbox: AgentCliSandboxMode) {
    onChange({
      nativeTool: boundTool,
      model: resolved.model,
      runtime: {
        useWorkspaceDefault: false,
        model: resolved.model,
        reasoningEffort: displayedEffort,
        fastMode: supportsFast ? resolved.fastMode : false,
        cliSandbox: nextSandbox,
      },
    });
    setSandboxExpanded(false);
    if (portalHost) menuRef.current?.querySelector<HTMLButtonElement>(".agent-cap-sandbox-row")?.focus({ preventScroll: true });
  }

  const sandboxModes =
    triggerLabel && !supportsEnforcedReadOnly(boundTool) && normalizedSandbox !== "plan_readonly"
      ? SANDBOX_MODES.filter((mode) => mode !== "plan_readonly")
      : SANDBOX_MODES;

  const popup = open ? (
    <div
      className="agent-cap-menu ds-surface"
      id={popupId}
      ref={menuRef}
      role="dialog"
      data-floating={portalHost ? true : undefined}
      aria-label={`${toolLabels[boundTool]} · ${t("agentsWorkspace.modelPicker.modelField")}`}
      data-placement={placement}
    >
      {/* Minimal Single-Engine Header */}
      <div className="agent-cap-menu-header">
        <span className="agent-cap-menu-engine">
          <AgentEngineBrandIcon tool={boundTool} className="agent-cap-menu-engine-icon" />
          <span>{toolLabels[boundTool]}</span>
        </span>
        <span className="agent-cap-menu-header-actions">
          {catalog.supportsRefresh && onRefreshModels && (
            <button
              type="button"
              className="agent-cap-icon-action"
              data-spinning={refreshingTool === boundTool ? "true" : "false"}
              aria-label={t("agentsWorkspace.modelPicker.refreshModels")}
              title={t("agentsWorkspace.modelPicker.refreshModels")}
              disabled={refreshingTool === boundTool}
              onClick={() => onRefreshModels(boundTool)}
            >
              <ActionIcon name="refresh" />
            </button>
          )}
        </span>
      </div>

      {!toolAvailable && (
        <div className="agent-cap-missing-inline">
          <span>
            {t("agentsWorkspace.modelPicker.notDetectedTitle", { tool: toolLabels[boundTool] })}
          </span>
          {onRedetectTools && (
            <button
              type="button"
              className="agent-cap-link-action"
              onClick={onRedetectTools}
            >
              {t("agentsWorkspace.modelPicker.redetect")}
            </button>
          )}
        </div>
      )}

      {catalog.source === "local_cache" && <p className="agents-task-meta">
        {t(resolved.model && !catalog.models.some(model => model.id === resolved.model)
          ? "agentPipeline.cacheMissing" : "agentPipeline.cacheSource")}
      </p>}

      {/* Conditional Lightweight Filter (only for large dynamic catalogs like OpenCode) */}
      {showFilterInput && (
        <div className="agent-cap-filter-row">
          <ActionIcon name="search" className="agent-cap-filter-icon" />
          <input
            ref={filterInputRef}
            type="text"
            className="agent-cap-filter-input"
            value={filterQuery}
            placeholder={t("agentsWorkspace.modelPicker.filterModelsPlaceholder")}
            aria-label={t("agentsWorkspace.modelPicker.filterModelsPlaceholder")}
            onChange={(event) => setFilterQuery(event.currentTarget.value)}
          />
          {filterQuery && (
            <button
              type="button"
              className="agent-cap-icon-action"
              aria-label={t("navigation.clear")}
              onClick={() => {
                setFilterQuery("");
                filterInputRef.current?.focus();
              }}
            >
              <ActionIcon name="close" />
            </button>
          )}
        </div>
      )}

      {/* Flat Single-Surface Model List */}
      <div
        ref={modelListRef}
        className="agent-cap-model-list"
        role="listbox"
        aria-label={toolLabels[boundTool]}
      >
        {filteredModels ? (
          filteredModels.length > 0 ? (
            filteredModels.map((model) => {
              const selected = resolved.model === model.id;
              return (
                <button
                  key={model.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="agent-cap-model-row"
                  data-selected={selected ? "true" : "false"}
                  onClick={() => commitModel(model.id)}
                >
                  <span className="agent-cap-model-name">{model.displayName}</span>
                  {selected && <ActionIcon name="check" className="agent-cap-check-icon" />}
                </button>
              );
            })
          ) : (
            <div className="agent-cap-empty-state">
              {t("agentsWorkspace.modelPicker.noMatches")}
            </div>
          )
        ) : (
          <>
            <button
              type="button"
              role="option"
              aria-selected={!resolved.model}
              className="agent-cap-model-row agent-cap-model-row-default"
              data-selected={!resolved.model ? "true" : "false"}
              onClick={() => commitModel(null)}
            >
              <span className="agent-cap-model-name">
                {t("agentsWorkspace.modelPicker.engineDefaultModel")}
              </span>
              {!resolved.model && <ActionIcon name="check" className="agent-cap-check-icon" />}
            </button>

            {resolved.model && !catalog.models.some(({ id }) => id === resolved.model) && (
              <button type="button" role="option" aria-selected="true" data-selected="true" className="agent-cap-model-row"
                onClick={() => { onOpenChange(false); triggerRef.current?.focus({ preventScroll: true }); }}>
                <span className="agent-cap-model-name">{resolved.model}</span>
                <ActionIcon name="check" className="agent-cap-check-icon" />
              </button>
            )}

            {primaryModels.map((model) => {
              const selected = resolved.model === model.id;
              return (
                <button
                  key={model.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="agent-cap-model-row"
                  data-selected={selected ? "true" : "false"}
                  onClick={() => commitModel(model.id)}
                >
                  <span className="agent-cap-model-name">{model.displayName}</span>
                  {selected && <ActionIcon name="check" className="agent-cap-check-icon" />}
                </button>
              );
            })}

            {showMore && moreModels.map((model) => {
              const selected = resolved.model === model.id;
              return (
                <button
                  key={model.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="agent-cap-model-row"
                  data-selected={selected ? "true" : "false"}
                  onClick={() => commitModel(model.id)}
                >
                  <span className="agent-cap-model-name">{model.displayName}</span>
                  {selected && <ActionIcon name="check" className="agent-cap-check-icon" />}
                </button>
              );
            })}
          </>
        )}
      </div>

      {!filteredModels && moreModels.length > 0 && (
        <button type="button" className="agent-cap-more-toggle" aria-expanded={showMore}
          onClick={() => setShowMore((prev) => !prev)}>
          <span>{showMore ? t("agentsWorkspace.modelPicker.lessModels")
            : t("agentsWorkspace.modelPicker.moreModels", { count: moreModels.length })}</span>
          <ActionIcon name={showMore ? "chevronDown" : "chevronRight"} />
        </button>
      )}

      {effortStops.length > 1 && (
        <div className="agent-cap-section">
          <AgentReasoningEffortControl stops={effortStops} value={displayedEffort} onChange={commitEffort} />
        </div>
      )}

      {/* Compact Runtime Options: Fast Switch + Inline CLI Sandbox */}
      <div className="agent-cap-section agent-cap-options-section">
        {supportsFast && (
          <label className="agent-cap-option-row">
            <span className="agent-cap-option-label">
              <ActionIcon name="bolt" className="agent-cap-option-icon" />
              <span>{t("agentsWorkspace.modelPicker.fastMode")}</span>
            </span>
            <input
              type="checkbox"
              className="ds-switch"
              checked={resolved.fastMode}
              onChange={(event) => commitFast(event.currentTarget.checked)}
            />
          </label>
        )}

        <button
          type="button"
          className="agent-cap-option-row agent-cap-sandbox-row"
          aria-expanded={sandboxExpanded}
          data-sandbox={normalizedSandbox}
          onClick={() => setSandboxExpanded((prev) => !prev)}
        >
          <span className="agent-cap-option-label">
            <ActionIcon
              name={normalizedSandbox === "full_access" ? "warning" : "shield"}
              className="agent-cap-option-icon"
            />
            <span>{t("agentsWorkspace.modelPicker.cliSandboxLabel")}</span>
          </span>
          <span className="agent-cap-sandbox-value">
            <span>{getSandboxLabel(normalizedSandbox, t)}</span>
            <ActionIcon
              name={sandboxExpanded ? "chevronUp" : "chevronDown"}
              className="agent-cap-sandbox-caret"
            />
          </span>
        </button>

        {sandboxExpanded && (
          <div
            className="agent-cap-sandbox-list"
            role="radiogroup"
            aria-label={t("agentsWorkspace.modelPicker.cliSandboxLabel")}
          >
            {sandboxModes.map((sandboxMode) => {
              const selected = normalizedSandbox === sandboxMode;
              return (
                <button
                  key={sandboxMode}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className="agent-cap-sandbox-choice"
                  data-sandbox={sandboxMode}
                  data-selected={selected ? "true" : "false"}
                  onClick={() => commitSandbox(sandboxMode)}
                >
                  <span className="agent-cap-sandbox-choice-copy">
                    <strong>{getSandboxLabel(sandboxMode, t)}</strong>
                    <span>{t(SANDBOX_DESC_KEYS[sandboxMode])}</span>
                  </span>
                  {selected && <ActionIcon name="check" className="agent-cap-check-icon" />}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div
      className="agent-cap-picker-anchor"
      ref={anchorRef}
      data-placement={placement}
      data-compare={triggerLabel ? true : undefined}
      onKeyDown={handleFloatingKeyDown}
      onBlur={(event) => {
        const target = event.relatedTarget;
        if (open && portalHost && target instanceof Node
          && !anchorRef.current?.contains(target) && !menuRef.current?.contains(target)) onOpenChange(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="agent-cap-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        aria-label={triggerLabel ?? `${t("agentsWorkspace.sheetFieldTool")}: ${toolLabels[boundTool]}${activeModelName ? ` · ${activeModelName}` : ""}`}
        disabled={disabled}
        title={triggerTooltipParts.join(" · ")}
        data-open={open ? "true" : "false"}
        data-available={toolAvailable ? "true" : "false"}
        data-sandbox={normalizedSandbox}
        onClick={() => handleOpenChange(!open)}
      >
        {!triggerLabel && <AgentEngineBrandIcon tool={boundTool} className="agent-cap-trigger-icon" />}
        <span className="agent-cap-trigger-label">{triggerText}</span>
        {displayedEffort !== "default" && (
          <span className="agent-cap-trigger-effort-pill">
            {getEffortLabel(displayedEffort, t)}
          </span>
        )}
        {resolved.fastMode && supportsFast && (
          <span className="agent-cap-trigger-fast-dot" aria-hidden="true">
            <ActionIcon name="bolt" />
          </span>
        )}
        {normalizedSandbox === "full_access" && (
          <span className="agent-cap-trigger-risk-dot" aria-hidden="true">
            <ActionIcon name="warning" />
          </span>
        )}
        <ActionIcon name="chevronDown" className="agent-cap-trigger-caret" />
      </button>

      {portalHost && popup ? createPortal(popup, portalHost) : popup}
    </div>
  );
}
