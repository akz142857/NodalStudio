import type { KeyboardEvent, MouseEvent } from "react";
import { useI18n } from "../../../i18n";
import type { HostTunnelRuntime, OpsTag, SshHostProfile } from "../../../platform/ops";
import { ActionIcon } from "../../ActionIcon";
import { isTunnelActive, type OpsFilter } from "./ops-store";

export interface OpsActivityRailProps {
  tags: OpsTag[];
  hosts: SshHostProfile[];
  runtimes: Record<string, HostTunnelRuntime>;
  filter: OpsFilter;
  sidebarOpen: boolean;
  onSelectFilter: (filter: OpsFilter) => void;
  onCreateTag: () => void;
  onTagContextMenu: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, tag: OpsTag) => void;
}

export function OpsActivityRail({
  tags,
  hosts,
  runtimes,
  filter,
  sidebarOpen,
  onSelectFilter,
  onCreateTag,
  onTagContextMenu,
}: OpsActivityRailProps) {
  const { t } = useI18n();

  const activeTunnelHosts = hosts.filter((host) => isTunnelActive(runtimes[host.id])).length;
  const activeTunnelRules = hosts.reduce((total, host) => {
    const rt = runtimes[host.id];
    return rt?.state === "connected" ? total + rt.activeRuleIds.length : total;
  }, 0);

  const isAllSelected = sidebarOpen && filter.kind === "all";
  const isActiveSelected = sidebarOpen && filter.kind === "active";

  return (
    <aside className="ops-activity-rail" aria-label={t("ops.railLabel")}>
      <div className="ops-rail-group">
        <button
          type="button"
          className="ops-rail-button"
          aria-pressed={isAllSelected}
          aria-label={t("ops.allHostsCount", { value0: hosts.length })}
          onClick={() => onSelectFilter({ kind: "all" })}
        >
          <ActionIcon name="server" filled={isAllSelected} />
          <span className="ops-rail-tooltip" role="tooltip">
            {t("ops.allHostsCount", { value0: hosts.length })}
          </span>
        </button>

        <button
          type="button"
          className="ops-rail-button"
          data-has-active={activeTunnelHosts > 0 || undefined}
          aria-pressed={isActiveSelected}
          aria-label={t("ops.activeTunnelsCount", { value0: activeTunnelRules })}
          onClick={() => onSelectFilter({ kind: "active" })}
        >
          <ActionIcon name="tunnel" filled={isActiveSelected} />
          {activeTunnelRules > 0 && (
            <span className="ops-rail-badge" aria-hidden="true">
              {activeTunnelRules > 99 ? "99+" : activeTunnelRules}
            </span>
          )}
          <span className="ops-rail-tooltip" role="tooltip">
            {t("ops.activeTunnelsCount", { value0: activeTunnelRules })}
          </span>
        </button>
      </div>

      <div className="ops-rail-separator" role="separator" />

      <div className="ops-rail-tags" role="group" aria-label={t("ops.tagsGroupLabel")}>
        {tags.map((tag) => {
          const count = hosts.filter((host) => host.tagIds.includes(tag.id)).length;
          const selected = sidebarOpen && filter.kind === "tag" && filter.tagId === tag.id;
          const tooltip = t("ops.tagTooltip", { value0: tag.name, value1: count });
          return (
            <button
              key={tag.id}
              type="button"
              className="ops-rail-button ops-rail-tag-button"
              data-color={tag.color !== "none" ? tag.color : undefined}
              aria-pressed={selected}
              aria-label={tooltip}
              aria-haspopup="menu"
              onClick={() => onSelectFilter({ kind: "tag", tagId: tag.id })}
              onContextMenu={(event) => onTagContextMenu(event, tag)}
              onKeyDown={(event) => {
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                  onTagContextMenu(event, tag);
                }
              }}
            >
              <ActionIcon name={tag.icon} filled={selected} />
              <span className="ops-rail-tooltip" role="tooltip">
                {tooltip}
              </span>
            </button>
          );
        })}

        <button
          type="button"
          className="ops-rail-button ops-rail-add-button"
          aria-label={t("ops.newTag")}
          onClick={onCreateTag}
        >
          <ActionIcon name="add" />
          <span className="ops-rail-tooltip" role="tooltip">
            {t("ops.newTag")}
          </span>
        </button>
      </div>
    </aside>
  );
}
