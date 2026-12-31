import type { KeyboardEvent, MouseEvent } from "react";
import { useI18n } from "../../../i18n";
import type { HostTunnelRuntime, OpsTag, SshHostProfile } from "../../../platform/ops";
import { IconButton } from "../../IconButton";
import { isTunnelActive, type OpsFilter } from "./ops-store";

export interface OpsActivityRailProps {
  tags: OpsTag[];
  hosts: SshHostProfile[];
  runtimes: Record<string, HostTunnelRuntime>;
  filter: OpsFilter;
  sidebarOpen: boolean;
  onSelectFilter: (filter: OpsFilter) => void;
  onCreateHost?: () => void;
  onImport?: () => void;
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
  onCreateHost,
  onImport,
  onCreateTag,
  onTagContextMenu,
}: OpsActivityRailProps) {
  const { t } = useI18n();

  const activeTunnelHosts = hosts.filter((host) => isTunnelActive(runtimes[host.id])).length;
  const activeTunnelRules = hosts.reduce((total, host) => {
    const rt = runtimes[host.id];
    return total + (rt?.connectedRuleIds?.length ?? (rt?.state === "connected" ? rt.activeRuleIds.length : 0));
  }, 0);

  const isAllSelected = sidebarOpen && filter.kind === "all";
  const isActiveSelected = sidebarOpen && filter.kind === "active";

  return (
    <aside className="ops-activity-rail" aria-label={t("ops.railLabel")}>
      <div className="ops-rail-group">
        <IconButton
          icon="server"
          iconFilled={isAllSelected}
          className="ops-rail-button"
          aria-pressed={isAllSelected}
          label={t("ops.allHostsCount", { value0: hosts.length })}
          onClick={() => onSelectFilter({ kind: "all" })}
        />

        {!sidebarOpen && !hosts.length && onCreateHost && <IconButton
          icon="add" className="ops-rail-button" label={t("ops.addHost")} onClick={onCreateHost} />}
        {!sidebarOpen && !hosts.length && onImport && <IconButton
          icon="import" className="ops-rail-button" label={t("ops.importSshConfig")} onClick={onImport} />}
        <IconButton
          icon="tunnel"
          iconFilled={isActiveSelected}
          className="ops-rail-button"
          data-has-active={activeTunnelHosts > 0 || undefined}
          aria-pressed={isActiveSelected}
          label={t("ops.activeTunnelsCount", { value0: activeTunnelRules })}
          onClick={() => onSelectFilter({ kind: "active" })}
        >
          {activeTunnelRules > 0 && (
            <span className="ops-rail-badge" aria-hidden="true">
              {activeTunnelRules > 99 ? "99+" : activeTunnelRules}
            </span>
          )}
        </IconButton>
      </div>

      <div className="ops-rail-separator" role="separator" />

      <div className="ops-rail-tags" role="group" aria-label={t("ops.tagsGroupLabel")}>
        {tags.map((tag) => {
          const count = hosts.filter((host) => host.tagIds.includes(tag.id)).length;
          const selected = sidebarOpen && filter.kind === "tag" && filter.tagId === tag.id;
          const tooltip = t("ops.tagTooltip", { value0: tag.name, value1: count });
          return (
            <IconButton
              key={tag.id}
              icon={tag.icon}
              iconFilled={selected}
              className="ops-rail-button ops-rail-tag-button"
              data-color={tag.color !== "none" ? tag.color : undefined}
              aria-pressed={selected}
              label={tooltip}
              aria-haspopup="menu"
              aria-keyshortcuts="Shift+F10"
              onClick={() => onSelectFilter({ kind: "tag", tagId: tag.id })}
              onContextMenu={(event) => onTagContextMenu(event, tag)}
              onKeyDown={(event) => {
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                  onTagContextMenu(event, tag);
                }
              }}
            />
          );
        })}

        <IconButton
          icon="add"
          className="ops-rail-button ops-rail-add-button"
          label={t("ops.newTag")}
          onClick={onCreateTag}
        />
      </div>
    </aside>
  );
}
