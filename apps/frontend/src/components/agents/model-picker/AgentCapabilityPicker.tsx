import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useI18n, type Translate } from "../../../i18n";
import type {
  NativeAgentModelCatalog,
  NativeAgentToolStatus,
} from "../../../platform/agent-tools";
import { ActionIcon } from "../../ActionIcon";
import {
  AGENT_NATIVE_TOOLS,
  type AgentCliSandboxMode,
  type AgentNativeTool,
  type AgentReasoningEffort,
  type AgentRuntimeConfig,
  type AgentWorkspaceDefaults,
} from "../../code-view/agents/agent-types";
import { AgentEngineBrandIcon } from "./AgentEngineBrandIcon";
import {
  clampEffortForSelection,
  formatModelDisplayName,
  getCatalogForTool,
  getEffortLabel,
  getEffortStopsForSelection,
  getSandboxLabel,
  resolveEffectiveAgentRuntime,
  SANDBOX_DESC_KEYS,
  searchAllEnginesAndModels,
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
  nativeTools: readonly NativeAgentToolStatus[];
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>;
  refreshingTool?: AgentNativeTool | null;
  onRefreshModels?: (tool: AgentNativeTool) => void;
  onRedetectTools?: () => void;
  onChange: (update: AgentCapabilityUpdate) => void;
  onSetWorkspaceDefault?: (defaults: AgentWorkspaceDefaults) => void;
  placement?: "up" | "down";
}

function ReasoningEffortSlider({
  stops,
  value,
  onChange,
  t,
}: {
  stops: readonly AgentReasoningEffort[];
  value: AgentReasoningEffort;
  onChange: (next: AgentReasoningEffort) => void;
  t: Translate;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const clamped = clampEffortForSelection(value, stops);
  const activeIndex = Math.max(0, stops.indexOf(clamped));
  const maxIndex = Math.max(1, stops.length - 1);
  const fillPercent = stops.length <= 1 ? 0 : (activeIndex / maxIndex) * 100;

  function resolveStopFromClientX(clientX: number): AgentReasoningEffort {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || stops.length <= 1) return clamped;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (stops.length - 1));
    return stops[idx] ?? clamped;
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    draggingRef.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    onChange(resolveStopFromClientX(event.clientX));
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    onChange(resolveStopFromClientX(event.clientX));
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }

  return (
    <div className="agent-cap-effort-control">
      <span className="agent-cap-effort-value" data-active={clamped !== "default" ? "true" : "false"}>
        {getEffortLabel(clamped, t)}
      </span>
      <div
        ref={trackRef}
        className="agent-cap-effort-track"
        role="slider"
        tabIndex={0}
        aria-label={t("agentsWorkspace.modelPicker.effortLabel")}
        aria-valuemin={0}
        aria-valuemax={stops.length - 1}
        aria-valuenow={activeIndex}
        aria-valuetext={getEffortLabel(clamped, t)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight" || event.key === "ArrowUp") {
            event.preventDefault();
            const next = stops[Math.min(stops.length - 1, activeIndex + 1)];
            if (next) onChange(next);
          } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
            event.preventDefault();
            const prev = stops[Math.max(0, activeIndex - 1)];
            if (prev) onChange(prev);
          } else if (event.key === "Home") {
            event.preventDefault();
            if (stops[0]) onChange(stops[0]);
          } else if (event.key === "End") {
            event.preventDefault();
            const last = stops[stops.length - 1];
            if (last) onChange(last);
          }
        }}
      >
        <div
          className="agent-cap-effort-fill"
          style={{ width: `${fillPercent}%` }}
        />
        <span
          className="agent-cap-effort-thumb"
          style={{ left: `${fillPercent}%` }}
          aria-hidden="true"
        />
        <div className="agent-cap-effort-dots" aria-hidden="true">
          {stops.map((stop, idx) => (
            <span
              key={stop}
              className="agent-cap-effort-dot"
              data-passed={idx <= activeIndex ? "true" : "false"}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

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
  onSetWorkspaceDefault,
  placement = "up",
}: AgentCapabilityPickerProps) {
  const { t } = useI18n();
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [previewToolOverride, setPreviewToolOverride] = useState<AgentNativeTool | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [showMoreByTool, setShowMoreByTool] = useState<Partial<Record<AgentNativeTool, boolean>>>({});
  const [sandboxExpanded, setSandboxExpanded] = useState(false);
  const previewTool = previewToolOverride ?? resolved.tool;

  const activeToolStatus = useMemo(
    () => nativeTools.find((item) => item.id === resolved.tool),
    [nativeTools, resolved.tool],
  );
  const activeToolAvailable = activeToolStatus ? activeToolStatus.available : true;

  // Focus search input when popover opens.
  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  function handleOpenChange(nextOpen: boolean) {
    if (nextOpen) {
      setPreviewToolOverride(null);
      setSearchQuery("");
      setSandboxExpanded(false);
    }
    onOpenChange(nextOpen);
  }

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchorRef.current?.contains(event.target)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (sandboxExpanded) {
          setSandboxExpanded(false);
          return;
        }
        onOpenChange(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onOpenChange, open, sandboxExpanded]);

  const previewCatalog = useMemo(
    () => getCatalogForTool(catalogs, previewTool),
    [catalogs, previewTool],
  );
  const previewToolStatus = useMemo(
    () => nativeTools.find((item) => item.id === previewTool),
    [nativeTools, previewTool],
  );
  const previewToolAvailable = previewToolStatus ? previewToolStatus.available : true;

  const primaryModels = useMemo(
    () => previewCatalog.models.filter((m) => m.tier === "primary"),
    [previewCatalog.models],
  );
  const moreModels = useMemo(
    () => previewCatalog.models.filter((m) => m.tier !== "primary"),
    [previewCatalog.models],
  );

  const searchHits = useMemo(
    () => searchAllEnginesAndModels(searchQuery, catalogs, toolLabels),
    [catalogs, searchQuery, toolLabels],
  );

  // Capability strip adapts to previewed tool (using committed model when previewing active tool, else primary model).
  const capabilityModelId = previewTool === resolved.tool
    ? resolved.model
    : (primaryModels[0]?.id ?? null);
  const effortStops = useMemo(
    () => getEffortStopsForSelection(catalogs, previewTool, capabilityModelId),
    [capabilityModelId, catalogs, previewTool],
  );
  const supportsFast = useMemo(
    () => supportsFastForSelection(catalogs, previewTool, capabilityModelId),
    [capabilityModelId, catalogs, previewTool],
  );
  const displayedEffort = clampEffortForSelection(resolved.reasoningEffort, effortStops);

  const defaultSummary = useMemo(() => {
    const defToolLabel = toolLabels[workspaceDefaults.nativeTool];
    const defModelName = formatModelDisplayName(
      catalogs,
      workspaceDefaults.nativeTool,
      workspaceDefaults.model,
    );
    return defModelName ? `${defToolLabel} · ${defModelName}` : defToolLabel;
  }, [catalogs, toolLabels, workspaceDefaults.model, workspaceDefaults.nativeTool]);

  const activeModelName = formatModelDisplayName(catalogs, resolved.tool, resolved.model);

  const triggerPrimaryText = resolved.isUsingWorkspaceDefault
    ? t("agentsWorkspace.modelPicker.chatDefault")
    : activeModelName
      ? `${toolLabels[resolved.tool]} · ${activeModelName}`
      : toolLabels[resolved.tool];

  const triggerTooltipParts = [
    resolved.isUsingWorkspaceDefault
      ? `${t("agentsWorkspace.modelPicker.chatDefault")} (${defaultSummary})`
      : `${toolLabels[resolved.tool]}${activeModelName ? ` · ${activeModelName}` : ""}`,
  ];
  if (resolved.reasoningEffort !== "default") {
    triggerTooltipParts.push(`${t("agentsWorkspace.modelPicker.effortLabel")}: ${getEffortLabel(resolved.reasoningEffort, t)}`);
  }
  if (resolved.fastMode) {
    triggerTooltipParts.push(t("agentsWorkspace.modelPicker.fastMode"));
  }
  triggerTooltipParts.push(`${t("agentsWorkspace.modelPicker.cliSandboxLabel")}: ${getSandboxLabel(resolved.cliSandbox, t)}`);

  function commitSelection(nextTool: AgentNativeTool, nextModel: string | null) {
    const nextStops = getEffortStopsForSelection(catalogs, nextTool, nextModel);
    const nextEffort = clampEffortForSelection(resolved.reasoningEffort, nextStops);
    const nextFast = supportsFastForSelection(catalogs, nextTool, nextModel)
      ? resolved.fastMode
      : false;
    onChange({
      nativeTool: nextTool,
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

  function handleSelectWorkspaceDefault() {
    onChange({
      nativeTool: workspaceDefaults.nativeTool,
      model: workspaceDefaults.model,
      runtime: {
        useWorkspaceDefault: true,
        model: workspaceDefaults.model,
        reasoningEffort: workspaceDefaults.reasoningEffort,
        fastMode: workspaceDefaults.fastMode,
        cliSandbox: resolved.rawCliSandbox,
      },
    });
    onOpenChange(false);
    triggerRef.current?.focus();
  }

  function handleEffortChange(nextEffort: AgentReasoningEffort) {
    const targetTool = previewTool;
    const targetModel = targetTool === resolved.tool ? resolved.model : capabilityModelId;
    onChange({
      nativeTool: targetTool,
      model: targetModel,
      runtime: {
        useWorkspaceDefault: false,
        model: targetModel,
        reasoningEffort: nextEffort,
        fastMode: supportsFastForSelection(catalogs, targetTool, targetModel)
          ? resolved.fastMode
          : false,
        cliSandbox: resolved.rawCliSandbox,
      },
    });
  }

  function handleToggleFast() {
    const targetTool = previewTool;
    const targetModel = targetTool === resolved.tool ? resolved.model : capabilityModelId;
    onChange({
      nativeTool: targetTool,
      model: targetModel,
      runtime: {
        useWorkspaceDefault: false,
        model: targetModel,
        reasoningEffort: displayedEffort,
        fastMode: !resolved.fastMode,
        cliSandbox: resolved.rawCliSandbox,
      },
    });
  }

  function handleSelectSandbox(nextSandbox: AgentCliSandboxMode) {
    onChange({
      nativeTool: resolved.tool,
      model: resolved.model,
      runtime: {
        useWorkspaceDefault: resolved.isUsingWorkspaceDefault,
        model: resolved.model,
        reasoningEffort: resolved.reasoningEffort,
        fastMode: resolved.fastMode,
        cliSandbox: nextSandbox,
      },
    });
    setSandboxExpanded(false);
  }

  const sandboxButtonText = resolved.isInheritingSandbox
    ? `${t("agentsWorkspace.modelPicker.sandboxInheritPrefix")} · ${getSandboxLabel(resolved.cliSandbox, t)}`
    : getSandboxLabel(resolved.cliSandbox, t);

  const isMoreExpanded = Boolean(showMoreByTool[previewTool]);

  return (
    <div
      className="agent-cap-picker-anchor"
      ref={anchorRef}
      data-placement={placement}
    >
      <button
        ref={triggerRef}
        type="button"
        className="agent-cap-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${t("agentsWorkspace.sheetFieldTool")}: ${toolLabels[resolved.tool]}${activeModelName ? ` · ${activeModelName}` : ""}`}
        title={triggerTooltipParts.join(" · ")}
        data-open={open ? "true" : "false"}
        data-available={activeToolAvailable ? "true" : "false"}
        data-default={resolved.isUsingWorkspaceDefault ? "true" : "false"}
        data-sandbox={resolved.cliSandbox}
        onClick={() => handleOpenChange(!open)}
      >
        {resolved.isUsingWorkspaceDefault ? (
          <span className="agent-cap-trigger-default-dot" aria-hidden="true" />
        ) : (
          <AgentEngineBrandIcon tool={resolved.tool} className="agent-cap-trigger-icon" />
        )}
        <span className="agent-cap-trigger-label">{triggerPrimaryText}</span>
        {resolved.reasoningEffort !== "default" && !resolved.isUsingWorkspaceDefault && (
          <span className="agent-cap-trigger-effort-pill">
            {getEffortLabel(resolved.reasoningEffort, t)}
          </span>
        )}
        {resolved.fastMode && (
          <span className="agent-cap-trigger-fast-dot" aria-hidden="true">
            <ActionIcon name="bolt" />
          </span>
        )}
        {resolved.cliSandbox === "full_access" && (
          <span className="agent-cap-trigger-risk-dot" aria-hidden="true">
            <ActionIcon name="warning" />
          </span>
        )}
        <ActionIcon name="chevronDown" className="agent-cap-trigger-caret" />
      </button>

      {open && (
        <div
          className="agent-cap-popover"
          role="dialog"
          aria-label={t("agentsWorkspace.sheetFieldTool")}
          data-placement={placement}
        >
          {/* Zone 1: Workspace Default Scope Row */}
          <div className="agent-cap-zone-default">
            <button
              type="button"
              className="agent-cap-default-row"
              data-selected={resolved.isUsingWorkspaceDefault ? "true" : "false"}
              onClick={handleSelectWorkspaceDefault}
            >
              <span className="agent-cap-default-dot" aria-hidden="true" />
              <span className="agent-cap-default-copy">
                <span className="agent-cap-default-title">
                  {t("agentsWorkspace.modelPicker.chatDefault")}
                </span>
                <span className="agent-cap-default-summary">{defaultSummary}</span>
              </span>
              {resolved.isUsingWorkspaceDefault && (
                <ActionIcon name="check" className="agent-cap-check-icon" />
              )}
            </button>
            {!resolved.isUsingWorkspaceDefault && onSetWorkspaceDefault && (
              <button
                type="button"
                className="agent-cap-save-default-btn"
                onClick={() => {
                  onSetWorkspaceDefault({
                    nativeTool: resolved.tool,
                    model: resolved.model,
                    reasoningEffort: resolved.reasoningEffort,
                    fastMode: resolved.fastMode,
                    cliSandbox: resolved.cliSandbox,
                  });
                }}
              >
                {t("agentsWorkspace.modelPicker.setAsDefault")}
              </button>
            )}
          </div>

          {/* Zone 2: Global Search + Conditional Dynamic Refresh */}
          <div className="agent-cap-zone-search">
            <div className="agent-cap-search-box">
              <ActionIcon name="search" className="agent-cap-search-icon" />
              <input
                ref={searchInputRef}
                type="text"
                className="agent-cap-search-input"
                value={searchQuery}
                placeholder={t("agentsWorkspace.modelPicker.searchPlaceholder")}
                aria-label={t("agentsWorkspace.modelPicker.searchPlaceholder")}
                onChange={(event) => setSearchQuery(event.currentTarget.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="agent-cap-search-clear"
                  aria-label={t("navigation.clear")}
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <ActionIcon name="close" />
                </button>
              )}
              {!searchQuery && previewCatalog.supportsRefresh && onRefreshModels && (
                <button
                  type="button"
                  className="agent-cap-refresh-btn"
                  data-spinning={refreshingTool === previewTool ? "true" : "false"}
                  aria-label={t("agentsWorkspace.modelPicker.refreshModels")}
                  title={t("agentsWorkspace.modelPicker.refreshModels")}
                  disabled={refreshingTool === previewTool}
                  onClick={() => onRefreshModels(previewTool)}
                >
                  <ActionIcon name="refresh" />
                </button>
              )}
            </div>
          </div>

          {/* Zone 3: Master-Detail Split (Engine Rail + Model List) */}
          <div className="agent-cap-zone-split">
            <div
              className="agent-cap-engine-rail"
              role="tablist"
              aria-orientation="vertical"
              aria-label={t("agentsWorkspace.sheetFieldTool")}
            >
              {AGENT_NATIVE_TOOLS.map((toolId) => {
                const status = nativeTools.find((item) => item.id === toolId);
                const available = status ? status.available : true;
                const isActiveRail = !searchQuery.trim() && previewTool === toolId;
                const isCommittedTool = !resolved.isUsingWorkspaceDefault && resolved.tool === toolId;
                return (
                  <button
                    key={toolId}
                    type="button"
                    role="tab"
                    aria-selected={isActiveRail}
                    aria-label={`${toolLabels[toolId]} (${available ? t("agentsWorkspace.installedBadge") : t("agentsWorkspace.notDetectedBadge")})`}
                    title={`${toolLabels[toolId]} · ${available ? t("agentsWorkspace.installedBadge") : t("agentsWorkspace.notDetectedBadge")}`}
                    className="agent-cap-rail-item"
                    data-active={isActiveRail ? "true" : "false"}
                    data-committed={isCommittedTool ? "true" : "false"}
                    data-available={available ? "true" : "false"}
                    onClick={() => {
                      setSearchQuery("");
                      setPreviewToolOverride(toolId);
                    }}
                  >
                    <AgentEngineBrandIcon tool={toolId} />
                    <span
                      className="agent-cap-rail-status-dot"
                      data-available={available ? "true" : "false"}
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </div>

            <div className="agent-cap-model-panel" role="tabpanel">
              {searchQuery.trim() ? (
                searchHits.length > 0 ? (
                  <div className="agent-cap-model-list" role="listbox">
                    {searchHits.map((hit) => {
                      const selected = !resolved.isUsingWorkspaceDefault
                        && resolved.tool === hit.tool
                        && resolved.model === hit.model.id;
                      return (
                        <button
                          key={`${hit.tool}:${hit.model.id}`}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className="agent-cap-model-row"
                          data-selected={selected ? "true" : "false"}
                          onClick={() => commitSelection(hit.tool, hit.model.id)}
                        >
                          <AgentEngineBrandIcon tool={hit.tool} className="agent-cap-model-hit-icon" />
                          <span className="agent-cap-model-hit-copy">
                            <span className="agent-cap-model-name">{hit.model.displayName}</span>
                            <span className="agent-cap-model-engine-tag">{hit.toolLabel}</span>
                          </span>
                          {selected && <ActionIcon name="check" className="agent-cap-check-icon" />}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="agent-cap-empty-state">
                    {t("agentsWorkspace.modelPicker.noMatches")}
                  </div>
                )
              ) : (
                <div className="agent-cap-model-list" role="listbox" aria-label={toolLabels[previewTool]}>
                  {!previewToolAvailable && (
                    <div className="agent-cap-missing-banner">
                      <div className="agent-cap-missing-copy">
                        <strong>
                          {t("agentsWorkspace.modelPicker.notDetectedTitle", {
                            tool: toolLabels[previewTool],
                          })}
                        </strong>
                        <span>
                          {t("agentsWorkspace.modelPicker.notDetectedHint", {
                            binary: previewToolStatus?.binaryName ?? previewTool,
                          })}
                        </span>
                      </div>
                      {onRedetectTools && (
                        <button
                          type="button"
                          className="agent-cap-redetect-btn"
                          onClick={onRedetectTools}
                        >
                          {t("agentsWorkspace.modelPicker.redetect")}
                        </button>
                      )}
                    </div>
                  )}

                  {/* Engine default model option (zero --model override) */}
                  <button
                    type="button"
                    role="option"
                    aria-selected={
                      !resolved.isUsingWorkspaceDefault
                      && resolved.tool === previewTool
                      && !resolved.model
                    }
                    className="agent-cap-model-row agent-cap-model-row-engine-default"
                    data-selected={
                      !resolved.isUsingWorkspaceDefault
                      && resolved.tool === previewTool
                      && !resolved.model
                        ? "true"
                        : "false"
                    }
                    onClick={() => commitSelection(previewTool, null)}
                  >
                    <span className="agent-cap-model-name">
                      {toolLabels[previewTool]} · {t("agentsWorkspace.modelPicker.engineDefaultModel")}
                    </span>
                    {!resolved.isUsingWorkspaceDefault
                      && resolved.tool === previewTool
                      && !resolved.model && (
                        <ActionIcon name="check" className="agent-cap-check-icon" />
                      )}
                  </button>

                  {primaryModels.map((model) => {
                    const selected = !resolved.isUsingWorkspaceDefault
                      && resolved.tool === previewTool
                      && resolved.model === model.id;
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className="agent-cap-model-row"
                        data-selected={selected ? "true" : "false"}
                        onClick={() => commitSelection(previewTool, model.id)}
                      >
                        <span className="agent-cap-model-name">{model.displayName}</span>
                        {selected && <ActionIcon name="check" className="agent-cap-check-icon" />}
                      </button>
                    );
                  })}

                  {moreModels.length > 0 && (
                    <>
                      <button
                        type="button"
                        className="agent-cap-more-toggle"
                        aria-expanded={isMoreExpanded}
                        onClick={() => {
                          setShowMoreByTool((prev) => ({
                            ...prev,
                            [previewTool]: !prev[previewTool],
                          }));
                        }}
                      >
                        <span>
                          {isMoreExpanded
                            ? t("agentsWorkspace.modelPicker.lessModels")
                            : t("agentsWorkspace.modelPicker.moreModels", { count: moreModels.length })}
                        </span>
                        <ActionIcon name={isMoreExpanded ? "chevronDown" : "chevronRight"} />
                      </button>
                      {isMoreExpanded && moreModels.map((model) => {
                        const selected = !resolved.isUsingWorkspaceDefault
                          && resolved.tool === previewTool
                          && resolved.model === model.id;
                        return (
                          <button
                            key={model.id}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className="agent-cap-model-row"
                            data-selected={selected ? "true" : "false"}
                            onClick={() => commitSelection(previewTool, model.id)}
                          >
                            <span className="agent-cap-model-name">{model.displayName}</span>
                            {selected && <ActionIcon name="check" className="agent-cap-check-icon" />}
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Zone 4: Capability-Driven Reasoning Effort + Conditional Fast Mode */}
          {(effortStops.length > 1 || supportsFast) && (
            <div className="agent-cap-zone-capability">
              {effortStops.length > 1 && (
                <ReasoningEffortSlider
                  stops={effortStops}
                  value={displayedEffort}
                  onChange={handleEffortChange}
                  t={t}
                />
              )}
              {supportsFast && (
                <button
                  type="button"
                  className="agent-cap-fast-toggle"
                  aria-pressed={resolved.fastMode}
                  data-active={resolved.fastMode ? "true" : "false"}
                  onClick={handleToggleFast}
                >
                  <ActionIcon name="bolt" />
                  <span>{t("agentsWorkspace.modelPicker.fastMode")}</span>
                </button>
              )}
            </div>
          )}

          {/* Zone 5: CLI Sandbox Footer (Single-Layer Inline Accordion, Zero Nested Popover) */}
          <div className="agent-cap-zone-sandbox">
            <div className="agent-cap-sandbox-bar">
              <span className="agent-cap-sandbox-heading">
                {t("agentsWorkspace.modelPicker.cliSandboxLabel")}
              </span>
              <button
                type="button"
                className="agent-cap-sandbox-trigger"
                aria-expanded={sandboxExpanded}
                data-sandbox={resolved.cliSandbox}
                onClick={() => setSandboxExpanded((prev) => !prev)}
              >
                <ActionIcon
                  name={resolved.cliSandbox === "full_access" ? "warning" : "shield"}
                  className="agent-cap-sandbox-icon"
                />
                <span>{sandboxButtonText}</span>
                <ActionIcon
                  name={sandboxExpanded ? "chevronUp" : "chevronDown"}
                  className="agent-cap-sandbox-caret"
                />
              </button>
            </div>

            {sandboxExpanded && (
              <div
                className="agent-cap-sandbox-options"
                role="radiogroup"
                aria-label={t("agentsWorkspace.modelPicker.cliSandboxLabel")}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={resolved.rawCliSandbox === "inherit"}
                  className="agent-cap-sandbox-option"
                  data-selected={resolved.rawCliSandbox === "inherit" ? "true" : "false"}
                  onClick={() => handleSelectSandbox("inherit")}
                >
                  <span className="agent-cap-sandbox-option-copy">
                    <strong>{t("agentsWorkspace.modelPicker.sandboxInherit")}</strong>
                    <span>{getSandboxLabel(workspaceDefaults.cliSandbox, t)}</span>
                  </span>
                  {resolved.rawCliSandbox === "inherit" && (
                    <ActionIcon name="check" className="agent-cap-check-icon" />
                  )}
                </button>
                {(["plan_readonly", "workspace_write", "full_access"] as const).map((sandboxMode) => {
                  const selected = resolved.rawCliSandbox === sandboxMode;
                  return (
                    <button
                      key={sandboxMode}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className="agent-cap-sandbox-option"
                      data-sandbox={sandboxMode}
                      data-selected={selected ? "true" : "false"}
                      onClick={() => handleSelectSandbox(sandboxMode)}
                    >
                      <span className="agent-cap-sandbox-option-copy">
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
      )}
    </div>
  );
}

/** Compact inline engine + model + effort + sandbox editor for AgentProfileSheet (zero nested popover). */
export function AgentProfileCapabilityFields({
  tool,
  model,
  runtime,
  workspaceDefaults,
  toolLabels,
  nativeTools,
  catalogs,
  onChange,
}: {
  tool: AgentNativeTool;
  model: string | null;
  runtime: AgentRuntimeConfig;
  workspaceDefaults: AgentWorkspaceDefaults;
  toolLabels: Record<AgentNativeTool, string>;
  nativeTools: readonly NativeAgentToolStatus[];
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>;
  onChange: (update: AgentCapabilityUpdate) => void;
}) {
  const { t } = useI18n();
  const resolved = resolveEffectiveAgentRuntime(
    { nativeTool: tool, model, runtime },
    workspaceDefaults,
    tool,
  );
  const catalog = getCatalogForTool(catalogs, resolved.tool);
  const effortStops = getEffortStopsForSelection(catalogs, resolved.tool, resolved.model);
  const supportsFast = supportsFastForSelection(catalogs, resolved.tool, resolved.model);
  const effectiveEffort = clampEffortForSelection(resolved.reasoningEffort, effortStops);

  return (
    <div className="agent-profile-cap-fields">
      <div className="agent-profile-cap-row">
        <label className="agent-profile-cap-field">
          <span>{t("agentsWorkspace.modelPicker.modelField")}</span>
          <select
            value={resolved.model ?? ""}
            onChange={(event) => {
              const nextModel = event.currentTarget.value || null;
              const nextStops = getEffortStopsForSelection(catalogs, resolved.tool, nextModel);
              onChange({
                nativeTool: resolved.tool,
                model: nextModel,
                runtime: {
                  ...runtime,
                  useWorkspaceDefault: false,
                  model: nextModel,
                  reasoningEffort: clampEffortForSelection(effectiveEffort, nextStops),
                  fastMode: supportsFastForSelection(catalogs, resolved.tool, nextModel)
                    ? Boolean(runtime.fastMode)
                    : false,
                },
              });
            }}
          >
            <option value="">{t("agentsWorkspace.modelPicker.engineDefaultModel")}</option>
            {catalog.models.map((item) => (
              <option key={item.id} value={item.id}>
                {item.displayName}
              </option>
            ))}
          </select>
        </label>

        {effortStops.length > 1 && (
          <label className="agent-profile-cap-field">
            <span>{t("agentsWorkspace.modelPicker.effortLabel")}</span>
            <select
              value={effectiveEffort}
              onChange={(event) => {
                onChange({
                  nativeTool: resolved.tool,
                  model: resolved.model,
                  runtime: {
                    ...runtime,
                    useWorkspaceDefault: false,
                    model: resolved.model,
                    reasoningEffort: event.currentTarget.value as AgentReasoningEffort,
                  },
                });
              }}
            >
              {effortStops.map((stop) => (
                <option key={stop} value={stop}>
                  {getEffortLabel(stop, t)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <div className="agent-profile-cap-row">
        <label className="agent-profile-cap-field">
          <span>{t("agentsWorkspace.modelPicker.cliSandboxLabel")}</span>
          <select
            value={resolved.rawCliSandbox}
            onChange={(event) => {
              onChange({
                nativeTool: resolved.tool,
                model: resolved.model,
                runtime: {
                  ...runtime,
                  cliSandbox: event.currentTarget.value as AgentCliSandboxMode,
                },
              });
            }}
          >
            <option value="inherit">
              {t("agentsWorkspace.modelPicker.sandboxInherit")} ({getSandboxLabel(workspaceDefaults.cliSandbox, t)})
            </option>
            <option value="plan_readonly">{getSandboxLabel("plan_readonly", t)}</option>
            <option value="workspace_write">{getSandboxLabel("workspace_write", t)}</option>
            <option value="full_access">{getSandboxLabel("full_access", t)}</option>
          </select>
        </label>

        {supportsFast && (
          <label className="agent-profile-cap-fast-toggle">
            <input
              type="checkbox"
              className="ds-switch"
              checked={Boolean(runtime.fastMode)}
              onChange={(event) => {
                onChange({
                  nativeTool: resolved.tool,
                  model: resolved.model,
                  runtime: {
                    ...runtime,
                    useWorkspaceDefault: false,
                    fastMode: event.currentTarget.checked,
                  },
                });
              }}
            />
            <span>{t("agentsWorkspace.modelPicker.fastMode")}</span>
          </label>
        )}
      </div>
      <span className="visually-hidden">
        {toolLabels[resolved.tool]} · {nativeTools.find((n) => n.id === resolved.tool)?.available ? "available" : "unavailable"}
      </span>
    </div>
  );
}
