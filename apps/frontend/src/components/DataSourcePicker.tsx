import { useI18n } from "../i18n";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject, type MouseEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { DataSourceProfile } from "../platform";
import { isServerConnection } from "../platform/database-server";
import { ActionIcon } from "./ActionIcon";
import { ConnectionEnvironmentBadge } from "./ConnectionEnvironmentBadge";
import { anchorMoved, appUiScale, focusMenuItem } from "./popup-layout";

type InitialFocus = "selected" | "first" | "last";

function engine(profile: DataSourceProfile) {
  return profile.databaseType === "sqlite" ? "SQLite" : profile.databaseType === "mySql" ? "MySQL" : "PostgreSQL";
}

function address(profile: DataSourceProfile) {
  if (profile.databaseType === "sqlite") return profile.sqlite?.path ?? profile.database;
  const host = profile.host.includes(":") && !profile.host.startsWith("[") ? `[${profile.host}]` : profile.host;
  return `${host}:${profile.port}`;
}

export function DataSourcePicker({ profiles, activeProfile, disabled, onSelect, onEdit, onManage, onContextMenu }: {
  profiles: DataSourceProfile[];
  activeProfile?: DataSourceProfile;
  disabled: boolean;
  onSelect: (profile: DataSourceProfile) => void;
  onEdit?: (profile: DataSourceProfile) => void;
  onManage?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const { t: bt, locale } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const activeSourceId = activeProfile?.id;
  const [opening, setOpening] = useState<{ sourceId?: string; focus: InitialFocus }>();
  if (opening && (disabled || opening.sourceId !== activeSourceId)) setOpening(undefined);
  const open = Boolean(opening && !disabled && opening.sourceId === activeSourceId);
  const close = useCallback((restoreFocus: boolean) => {
    setOpening(undefined);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }, []);
  function openContextMenu(event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>) {
    if (disabled || !activeProfile || !onContextMenu) return;
    setOpening(undefined);
    onContextMenu(event);
  }
  return <>
    <button ref={trigger} type="button" className="source-navigation-picker" aria-disabled={disabled || undefined}
      aria-label={activeProfile ? bt("serverConnection.selectedConnection", { name: activeProfile.displayName }) : bt("serverConnection.selectConnection")} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      title={activeProfile ? `${activeProfile.displayName} · ${engine(activeProfile)} · ${address(activeProfile)}` : bt("serverConnection.selectConnection")}
      onClick={() => {
        if (disabled) return;
        setOpening(open ? undefined : { sourceId: activeSourceId, focus: "selected" });
      }}
      onContextMenu={openContextMenu}
      onKeyDown={(event) => {
        if (disabled) return;
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { openContextMenu(event); return; }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault(); event.stopPropagation();
        setOpening({ sourceId: activeSourceId, focus: event.key === "ArrowDown" ? "first" : "last" });
      }}>
      <ActionIcon name="database" />
      <span className="source-navigation-label">
        <span className="source-navigation-title-row">
          <strong>{activeProfile?.displayName ?? bt("serverConnection.selectConnection")}</strong>
          {activeProfile ? <ConnectionEnvironmentBadge environment={activeProfile.environment} readOnlyLock={activeProfile.readOnlyLock} compact /> : null}
        </span>
        <span>{activeProfile ? `${engine(activeProfile)} · ${address(activeProfile)}` : bt("business.savedConnection", { value0: profiles.length, value1: locale === "zh-CN" ? "" : (profiles.length === 1 ? "" : "s") })}</span>
      </span>
      <ActionIcon name="chevronDown" />
    </button>
    {open && opening ? <DataSourceMenu id={menuId} trigger={trigger} profiles={profiles} activeSourceId={activeSourceId}
      initialFocus={opening.focus} onClose={close} onSelect={(profile) => {
        close(true);
        if (profile.id !== activeSourceId) onSelect(profile);
      }} onEdit={activeProfile && onEdit ? () => { close(true); onEdit(activeProfile); } : undefined}
      onManage={onManage ? () => { close(true); onManage(); } : undefined} /> : null}
  </>;
}

function DataSourceMenu({ id, trigger, profiles, activeSourceId, initialFocus, onClose, onSelect, onEdit, onManage }: {
  id: string;
  trigger: RefObject<HTMLButtonElement | null>;
  profiles: DataSourceProfile[];
  activeSourceId?: string;
  initialFocus: InitialFocus;
  onClose: (restoreFocus: boolean) => void;
  onSelect: (profile: DataSourceProfile) => void;
  onEdit?: () => void;
  onManage?: () => void;
}) {
  const { t: bt } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const sources = useRef<HTMLDivElement>(null);
  const anchorBounds = useRef<DOMRect>(undefined);
  const typeahead = useRef({ text: "", time: 0 });
  useLayoutEffect(() => {
    const menu = root.current;
    const list = sources.current;
    const anchor = trigger.current;
    if (!menu || !anchor) return;
    const position = () => {
      const scale = appUiScale();
      const bounds = anchor.getBoundingClientRect();
      anchorBounds.current = bounds;
      const viewportWidth = window.innerWidth / scale, viewportHeight = window.innerHeight / scale;
      const width = Math.min(Math.max(bounds.width / scale, 300), viewportWidth - 16);
      menu.style.width = `${width}px`;
      menu.style.left = `${Math.max(8, Math.min(bounds.left / scale, viewportWidth - width - 8))}px`;
      const below = viewportHeight - bounds.bottom / scale - 14;
      const above = bounds.top / scale - 14;
      const upward = below < 280 && above > below;
      menu.style.maxHeight = `${Math.max(0, Math.min(380, upward ? above : below))}px`;
      menu.style.top = upward ? "auto" : `${bounds.bottom / scale + 6}px`;
      menu.style.bottom = upward ? `${viewportHeight - bounds.top / scale + 6}px` : "auto";
    };
    position();
    const items = menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitem"]');
    const selected = menu.querySelector<HTMLButtonElement>('[aria-checked="true"]');
    const first = initialFocus === "last" ? items[items.length - 1] : initialFocus === "selected" ? selected : items[0];
    focusMenuItem(list, first ?? items[0]);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position);
    observer?.observe(anchor);
    observer?.observe(document.body);
    return () => observer?.disconnect();
  }, [initialFocus, trigger]);
  useEffect(() => {
    function outside(event: Event) {
      if (event.target instanceof Node && !root.current?.contains(event.target) && !trigger.current?.contains(event.target)) onClose(false);
    }
    const dismiss = () => onClose(false);
    const scroll = (event: Event) => {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      const anchor = trigger.current;
      if (anchor && anchorBounds.current && anchorMoved(anchor, anchorBounds.current)) dismiss();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", scroll, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", scroll, true);
    };
  }, [onClose, trigger]);
  return createPortal(<div ref={root} id={id} className="data-source-menu" role="menu" aria-label={bt("serverConnection.switchConnection")}
    onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
    onKeyDown={(event) => {
      event.stopPropagation();
      const items = Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitem"]') ?? []);
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "Escape") { event.preventDefault(); onClose(true); }
      // Let Tab advance from the trigger in the sidebar instead of the body portal.
      else if (event.key === "Tab") onClose(true);
      else if (["Enter", " "].includes(event.key)) { event.preventDefault(); items[current]?.click(); }
      else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        focusMenuItem(sources.current, items[next]);
      } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        const now = Date.now();
        const text = (now - typeahead.current.time < 700 ? typeahead.current.text : "") + event.key.toLowerCase();
        typeahead.current = { text, time: now };
        const next = profiles.findIndex((profile) => profile.database.toLowerCase().startsWith(text) || profile.displayName.toLowerCase().startsWith(text));
        focusMenuItem(sources.current, items[next]);
      }
    }}>
    <div className="data-source-menu-heading" aria-hidden="true">{bt("serverConnection.switchConnection")}</div>
    <div ref={sources} className="data-source-menu-list" role="group" aria-label={bt("business.dataSources")}>
      {profiles.map((profile) => <button key={profile.id} type="button" role="menuitemradio" aria-checked={profile.id === activeSourceId}
        title={isServerConnection(profile)
          ? `${profile.displayName} — ${engine(profile)} · ${address(profile)}`
          : `${profile.database} — ${engine(profile)} · ${profile.displayName} · ${address(profile)}`}
        onClick={() => onSelect(profile)}>
        <ActionIcon name="database" />
        <span className="data-source-menu-label">
          <span className="data-source-menu-title-row">
            <strong>{profile.displayName}</strong>
            <ConnectionEnvironmentBadge environment={profile.environment} readOnlyLock={profile.readOnlyLock} compact />
          </span>
          <span>{engine(profile)} · {isServerConnection(profile) ? bt("serverConnection.serverConnection") : profile.database}</span>
          <small>{address(profile)}{profile.connectionSync?.pending ? ` · ${bt("connectionSync.pendingSetup")}` : ""}</small>
        </span>
        <span className="data-source-menu-check" aria-hidden="true">✓</span>
      </button>)}
    </div>
    {onEdit || onManage ? <div className="data-source-menu-actions" role="group" aria-label={bt("business.connectionActions")}>
      {onEdit ? <button type="button" role="menuitem" onClick={onEdit}><ActionIcon name="settings" />{bt("business.editCurrentConnection")}</button> : null}
      {onManage ? <button type="button" role="menuitem" onClick={onManage}><ActionIcon name="sliders" />{bt("business.manageConnections")}</button> : null}
    </div> : null}
  </div>, document.body);
}
