import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { isUntitledConversation, sessionListKey } from "./use-project-conversations";
import { useI18n } from "../../i18n";
import { listArchivedAgentSessions, listLocalAgentSessions, type LocalAgentSession, type LocalSessionEngine, type LocalSessionState } from "../../platform/local-agent-sessions";
import type { AgentRoleRecord } from "../code-view/agents/agent-types";
import type { CompareRunRecord } from "./compare/compare-run";
import { NATIVE_TOOL_SHORT_LABELS } from "./agent-presets";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { ActionIcon } from "../ActionIcon";
import { SchemaObjectMenu } from "../SchemaObjectMenu";

interface Props {
  roles: AgentRoleRecord[];
  pipelineRows?: ReactNode;
  renderRole: (role: AgentRoleRecord, disclosure: { expanded: boolean; controls: string; toggle: () => void }, onClick: () => void) => ReactNode;
  onOpenRole: (role: AgentRoleRecord) => void;
  canCreate: (role: AgentRoleRecord) => boolean;
  onCreate: (role: AgentRoleRecord) => void;
  sessions: LocalAgentSession[];
  comparisons: CompareRunRecord[];
  root: string;
  excludedEngines?: readonly LocalSessionEngine[];
  currentPath: string;
  currentBranch?: string | null;
  all: boolean;
  onScopeChange: (all: boolean) => void;
  selectedRoleId?: string;
  selectedId?: string;
  locatedId?: string;
  compareId: string | null;
  taskTitles: Map<string, string>;
  getDraft: (id: string) => string | undefined;
  runningSessionIds?: ReadonlySet<string>;
  pendingTaskIds: Set<string>;
  onSelect: (session: LocalAgentSession) => void;
  canManage: (id: string) => boolean;
  onChangeState: (id: string, state: LocalSessionState) => Promise<void>;
  onCompare: (id: string) => void;
  more?: () => void;
  moreArchived?: () => void;
  refreshArchive?: () => void;
  onArchiveOpenChange?: (open: boolean) => void;
  syncingArchive: boolean;
  busy: boolean;
  localUnavailable: boolean;
  historyUnavailable: boolean;
  limit: number;
  onExpand: () => void;
}

interface ConversationRow {
  id: string;
  group: string;
  title: string;
  engine: string;
  detail: string;
  hasDraft?: boolean;
  branchTag?: string;
  time: number;
  session?: LocalAgentSession;
  select: () => void;
}

function RelativeAge({ time, absolute }: { time: number; absolute: string }) {
  const { t, formatNumber } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const minutes = Math.floor((now - time) / 60_000);
  const label = minutes < 1
    ? t("agentsWorkspace.sessions.justNow")
    : (() => {
      const unit = minutes < 60 ? "minute" : minutes < 1440 ? "hour" : "day";
      const age = unit === "minute" ? minutes : Math.floor(minutes / (unit === "hour" ? 60 : 1440));
      return formatNumber(age, { style: "unit", unit, unitDisplay: "narrow" });
    })();
  return <time dateTime={new Date(time).toISOString()} title={absolute}>{label}</time>;
}

function isSyncedCodexSession(session?: LocalAgentSession) {
  return Boolean(session && session.engine === "codex" && session.providerSessionId && session.source !== "history");
}

interface SessionMenuTarget {
  row: ConversationRow;
  archived: boolean;
  origin: HTMLButtonElement;
  point?: { x: number; y: number };
}

export function ConversationList(p: Props) {
  const { t, locale } = useI18n();
  const groupId = useId();
  const deleteTitleId = useId();
  const [expansion, setExpansion] = useState<Record<string, { open: boolean; selection?: string }>>({});
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [menu, setMenu] = useState<SessionMenuTarget>();
  const [confirmDelete, setConfirmDelete] = useState<ConversationRow>();
  const [stateError, setStateError] = useState<{ kind: "local" | "codex"; root: string; path: string | null }>();
  const [changing, setChanging] = useState(false);
  const changingRef = useRef(false);
  const archiveToggleRef = useRef<HTMLButtonElement>(null);
  const archivePath = p.all ? null : p.currentPath;
  if (stateError && (stateError.root !== p.root || stateError.path !== archivePath)) {
    setStateError(undefined);
  }
  const timeFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }),
    [locale],
  );
  const archivedSessions = useInfiniteQuery({
    queryKey: [...sessionListKey(p.root), archivePath, "archived"],
    queryFn: ({ pageParam }) => listArchivedAgentSessions(p.root, archivePath, pageParam),
    initialPageParam: 0,
    getNextPageParam: (page, _pages, offset) => page.length === 50 ? offset + 50 : undefined,
    enabled: archiveOpen, networkMode: "always", retry: false,
  });
  async function changeState(row: ConversationRow, next: LocalSessionState, origin?: HTMLElement) {
    if (changingRef.current) return;
    changingRef.current = true;
    setChanging(true);
    setStateError(undefined);
    const listItem = origin?.closest("li");
    const fallbackFocus = (listItem?.nextElementSibling?.querySelector<HTMLElement>("button:not(:disabled)")
      ?? listItem?.previousElementSibling?.querySelector<HTMLElement>("button:not(:disabled)")
      ?? (origin?.closest(".agents-session-section")?.querySelector<HTMLElement>(":scope > button"))
      ?? archiveToggleRef.current) ?? undefined;
    try {
      await p.onChangeState(row.id, next);
      setConfirmDelete(undefined);
      if (fallbackFocus?.isConnected) {
        window.requestAnimationFrame(() => {
          if (fallbackFocus.isConnected) fallbackFocus.focus({ preventScroll: true });
        });
      }
    } catch {
      setStateError({
        kind: next !== "deleted" && isSyncedCodexSession(row.session) ? "codex" : "local",
        root: p.root,
        path: archivePath,
      });
    } finally {
      changingRef.current = false;
      setChanging(false);
    }
  }
  const roleGroup = (id: string) => "role:" + id;
  const roleIds = new Set(p.roles.map(role => role.id));
  const candidateIds = new Set(p.comparisons.flatMap(run => run.candidates.map(c => c.sessionId)));
  const selectedId = p.compareId ?? p.selectedId;
  function sessionRow(session: LocalAgentSession): ConversationRow {
    const draft = p.getDraft(session.localSessionId)?.trim();
    const taskTitle = session.taskId ? p.taskTitles.get(session.taskId) : undefined;
    const untitled = isUntitledConversation(session);
    const draftTitle = draft && session.source === "nodal" && !session.providerSessionId && !session.taskId
      && untitled ? draft.split("\n")[0].slice(0, 120) : undefined;
    const title = (untitled && taskTitle) || draftTitle || (untitled && session.source === "nodal"
      ? t("agentsWorkspace.sessions.untitled") : session.title || t("agentsWorkspace.sessions.history"));
    const branchTag = p.all ? (session.branch || session.worktreePath?.split(/[/\\]/).filter(Boolean).at(-1)) : undefined;
    return { id: session.localSessionId, group: session.roleId && roleIds.has(session.roleId) ? roleGroup(session.roleId) : "other",
      title, time: session.updatedAt, session, hasDraft: Boolean(draft), branchTag,
      engine: session.engine === "model_api" ? "API" : NATIVE_TOOL_SHORT_LABELS[session.engine],
      detail: [draft && t("agentsWorkspace.sessions.draft"), p.all && (session.branch || session.worktreePath), taskTitle !== title && taskTitle,
        session.taskId && p.pendingTaskIds.has(session.taskId) && t("agentsWorkspace.sessions.pending")].filter(Boolean).join(" · "),
      select: () => p.onSelect(session) };
  }
  const rows = p.sessions.filter(s => !s.compareRunId && !(s.roleId && candidateIds.has(s.roleId) && !roleIds.has(s.roleId))).map(sessionRow);
  for (const run of p.comparisons) {
    if (!p.all && !(p.currentBranch && run.baseBranch === p.currentBranch) && !run.candidates.some(c => c.worktreePath === p.currentPath)) continue;
    rows.push({ id: run.id, group: "compare", time: Date.parse(run.updatedAt), title: run.prompt,
      engine: "Compare", detail: run.candidates.map(c => c.worktreeName).join(" · "), select: () => p.onCompare(run.id) });
  }
  const selectedGroup = rows.find(row => row.id === selectedId)?.group ?? (p.selectedRoleId && roleGroup(p.selectedRoleId));
  rows.sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
  const groups = new Map<string, ConversationRow[]>();
  for (const [index, row] of rows.entries()) {
    if (index >= p.limit && row.id !== selectedId) continue;
    const group = groups.get(row.group);
    if (group) group.push(row);
    else groups.set(row.group, [row]);
  }
  const selection = selectedId ?? p.selectedRoleId;
  function isExpanded(key: string) {
    const saved = expansion[key];
    if (selectedId && key === selectedGroup && saved?.selection !== selection) return true;
    return saved?.open ?? Boolean(selectedId && key === selectedGroup);
  }
  function toggle(key: string, open: boolean, nextSelection = selection) {
    setExpansion(prev => ({ ...prev, [key]: { open, selection: nextSelection } }));
  }
  function renderRows(items?: ConversationRow[], archived = false, listLabel?: string) {
    if (!items?.length) return null;
    const tabStop = items.some(row => row.id === selectedId) ? selectedId : items[0].id;
    return <ul className="agents-session-children" role={archived ? undefined : "tablist"}
      aria-orientation={archived ? undefined : "vertical"}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        const selector = archived ? "li > button.agents-session-child-primary" : 'button[role="tab"]';
        const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(selector));
        const index = tabs.indexOf(event.target as HTMLButtonElement);
        if (index < 0) return;
        const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : tabs.length - 1)) % tabs.length;
        event.preventDefault();
        tabs[next]?.focus();
      }}
      aria-label={listLabel ?? t(archived ? "agentsWorkspace.sessions.archived" : "agentsWorkspace.sessions.title")}>
      {items.map(row => {
        const compact = Boolean(row.session);
        const running = Boolean(p.runningSessionIds?.has(row.id));
        const showEngine = archived || !row.group.startsWith("role:");
        const hasTime = Number.isFinite(row.time) && row.time > 0;
        const absoluteTime = hasTime ? timeFormat.format(row.time) : "";
        const time = hasTime && (
          compact ? <RelativeAge time={row.time} absolute={absoluteTime} />
            : <time dateTime={new Date(row.time).toISOString()} title={absoluteTime}>{absoluteTime}</time>
        );
        const description = [running && t("agentsWorkspace.rosterRunning"), showEngine && row.engine, row.detail, absoluteTime].filter(Boolean).join(" · ");
        const meta = [row.engine, row.detail].filter(Boolean).join(" · ");
        return <li key={row.id} className="agents-session-child-row" data-selected={selectedId === row.id} data-running={running || undefined}>
          <button type="button" role={archived ? undefined : "tab"} aria-selected={archived ? undefined : selectedId === row.id}
            data-local-conversation={archived ? undefined : row.session?.localSessionId}
            className={compact ? "agents-session-child-primary agents-session-child--compact" : "agents-session-child-primary"}
            tabIndex={archived ? undefined : row.id === tabStop ? 0 : -1}
            aria-haspopup={archived && row.session ? "menu" : undefined}
            aria-label={compact ? row.title : undefined}
            aria-description={compact ? description || undefined : undefined}
            title={compact && description ? `${row.title}\n${description}` : row.title}
            onClick={event => archived ? setMenu({ row, archived, origin: event.currentTarget }) : row.select()}
            onContextMenu={row.session ? event => {
              event.preventDefault();
              event.stopPropagation();
              setMenu({ row, archived, origin: event.currentTarget, point: { x: event.clientX, y: event.clientY } });
            } : undefined}
            onKeyDown={row.session ? event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229 || (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))) return;
              event.preventDefault();
              event.stopPropagation();
              setMenu({ row, archived, origin: event.currentTarget });
            } : undefined}>
            <span className="agents-session-child-title-wrap">
              {running && <span className="agents-session-running-dot" aria-hidden="true" />}
              <span className="agents-session-child-title">{row.title}</span>
              {compact && row.hasDraft && <span className="agents-session-child-badge">{t("agentsWorkspace.sessions.draft")}</span>}
              {compact && row.branchTag && <span className="agents-session-child-badge agents-session-child-badge--branch">{row.branchTag}</span>}
            </span>
            {compact ? (
              <span className="agents-session-child-trailing">
                {showEngine && <small className="agents-session-child-engine">{row.engine}</small>}
                {time}
              </span>
            ) : (
              <span className="agents-session-child-meta">
                <small title={meta}>{meta}</small>
                {time}
              </span>
            )}
          </button>
          {row.session && !archived && (
            <button type="button" className="agents-session-child-more"
              aria-label={t("agentsWorkspace.queue.actions", { message: row.title.slice(0, 65) })}
              aria-haspopup="menu" aria-expanded={menu?.row.id === row.id}
              onClick={event => {
                event.stopPropagation();
                setMenu({ row, archived, origin: event.currentTarget });
              }}>
              <ActionIcon name="more" />
            </button>
          )}
        </li>;
      })}
    </ul>;
  }
  const archiveRows = archivedSessions.data?.pages.flat()
    .filter(session => !session.compareRunId && !p.excludedEngines?.includes(session.engine)
      && !(session.roleId && candidateIds.has(session.roleId) && !roleIds.has(session.roleId)))
    .map(sessionRow)
    .sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
  return <>
    <div className="agents-conversation-toolbar">
      <select className="ds-select" aria-label={t("agentsWorkspace.sessions.scope")} value={p.all ? "all" : "current"}
        onChange={event => p.onScopeChange(event.target.value === "all")}>
        <option value="current">{t("agentsWorkspace.sessions.current")}</option>
        <option value="all">{t("agentsWorkspace.sessions.all")}</option>
      </select>
    </div>
    {(p.localUnavailable || p.historyUnavailable) && <p className="agents-session-notice" role="status">
      <ActionIcon name="info" />
      {t(p.localUnavailable ? "agentsWorkspace.sessions.localUnavailable" : "agentsWorkspace.sessions.historyUnavailable")}
    </p>}
    {stateError && !confirmDelete && <p className="agents-session-notice" role="alert">{t(stateError.kind === "codex"
      ? "agentsWorkspace.sessions.codexArchiveFailed" : "agentsWorkspace.sessions.changeFailed")}</p>}
    <ul className="agents-workspace-roster-list" aria-label={t("agentsWorkspace.rolePipeline")}>
      {p.roles.map(role => {
        const key = roleGroup(role.id);
        const expanded = isExpanded(key);
        const controls = `${groupId}-${role.id}`;
        return <Fragment key={role.id}><li>
          {p.renderRole(role, { expanded, controls, toggle: () => toggle(key, !expanded) }, () => {
            toggle(key, true, role.id);
            p.onOpenRole(role);
          })}
          {expanded && <div className="agents-session-branch" id={controls}>
            {p.canCreate(role) && <Button className="agents-session-create" variant="ghost" size="small" onClick={() => p.onCreate(role)}>
              <ActionIcon name="add" />{t("agentsWorkspace.sessions.new")}
            </Button>}
            <RoleConversations root={p.root} path={archivePath} roleId={role.id}
              excludedEngines={p.excludedEngines} fallback={groups.get(key)} locatedId={p.locatedId} toRow={sessionRow}
              renderRows={items => renderRows(items, false, role.label)} />
          </div>}
        </li>{role.isLead && p.pipelineRows}</Fragment>;
      })}
    </ul>
    {(["other", "compare"] as const).map(key => {
      if (!groups.has(key)) return null;
      const expanded = isExpanded(key);
      return <div key={key} className="agents-session-section">
        <button type="button" aria-expanded={expanded} onClick={() => toggle(key, !expanded)}>
          <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />
          {t(key === "other" ? "agentsWorkspace.sessions.other" : "agentsWorkspace.sessions.comparisons")}
        </button>
        {expanded && renderRows(groups.get(key))}
      </div>;
    })}
    {!p.roles.length && !rows.length && !p.busy && <p className="agents-workspace-roster-empty">{t("agentsWorkspace.sessions.empty")}</p>}
    {(rows.length > p.limit || p.more) && <Button variant="ghost" size="small" disabled={p.busy}
      onClick={() => { p.onExpand(); p.more?.(); }}>{t("agentsWorkspace.sessions.more")}</Button>}
    <div className="agents-session-section">
      <button ref={archiveToggleRef} type="button" aria-expanded={archiveOpen} onClick={() => {
        const nextOpen = !archiveOpen;
        setArchiveOpen(nextOpen);
        p.onArchiveOpenChange?.(nextOpen);
        if (nextOpen) p.refreshArchive?.();
      }}>
        <ActionIcon name={archiveOpen ? "chevronDown" : "chevronRight"} />{t("agentsWorkspace.sessions.archived")}
      </button>
      {archiveOpen && <>
        {renderRows(archiveRows, true)}
        {(archivedSessions.isPending || p.syncingArchive) && !archiveRows?.length && (
          <p className="agents-session-notice" role="status">{t("agentsWorkspace.sessions.checking")}</p>
        )}
        {archivedSessions.isError && <p className="agents-session-notice" role="status">{t("agentsWorkspace.sessions.localUnavailable")}</p>}
        {archivedSessions.isSuccess && !p.syncingArchive && !archiveRows?.length && <p className="agents-session-notice">{t("agentsWorkspace.sessions.archiveEmpty")}</p>}
        {(archivedSessions.hasNextPage || p.moreArchived) && <Button size="small" variant="ghost" disabled={archivedSessions.isFetching || p.syncingArchive}
          onClick={() => {
            if (archivedSessions.hasNextPage) void archivedSessions.fetchNextPage();
            p.moreArchived?.();
          }}>{t("agentsWorkspace.sessions.more")}</Button>}
      </>}
    </div>
    {menu && <SchemaObjectMenu name={menu.row.title} showName={false} origin={menu.origin}
      {...(menu.point ?? { anchor: menu.origin })} align="start"
      onClose={restoreFocus => {
        setMenu(undefined);
        if (restoreFocus && menu.origin.isConnected) menu.origin.focus({ preventScroll: true });
      }}
      actions={[
        {
          label: !isSyncedCodexSession(menu.row.session)
            ? t(menu.archived ? "agentsWorkspace.sessions.unarchiveLocal" : "agentsWorkspace.sessions.archiveLocal")
            : t(menu.archived ? "agentsWorkspace.sessions.unarchive" : "agentsWorkspace.sessions.archive"),
          leading: <ActionIcon name={menu.archived ? "undo" : "archive"} />,
          disabled: changing || !p.canManage(menu.row.id),
          run: () => void changeState(menu.row, menu.archived ? "active" : "archived", menu.origin),
        },
        {
          label: t("agentsWorkspace.sessions.delete"),
          leading: <ActionIcon name="trash" />, danger: true,
          disabled: changing || !p.canManage(menu.row.id),
          run: () => { setStateError(undefined); setConfirmDelete(menu.row); },
        },
      ]} />}
    {confirmDelete && <ModalSurface labelledBy={deleteTitleId}
      onDismiss={() => { if (!changingRef.current) { setStateError(undefined); setConfirmDelete(undefined); } }}>
      <div className="ds-surface agents-task-dialog agents-task-form">
        <h2 id={deleteTitleId}>{t("agentsWorkspace.sessions.delete")}</h2>
        <p className="agents-task-meta">{t("agentsWorkspace.sessions.deleteHint", { title: confirmDelete.title })}</p>
        {stateError && <p role="alert" className="agents-task-error">{t("agentsWorkspace.sessions.changeFailed")}</p>}
        <div className="agents-task-actions">
          <Button variant="ghost" data-modal-focus disabled={changing} onClick={() => { setStateError(undefined); setConfirmDelete(undefined); }}>{t("codeReview.cancel")}</Button>
          <Button variant="danger" busy={changing} onClick={() => void changeState(confirmDelete, "deleted")}>{t("agentsWorkspace.sessions.deleteAction")}</Button>
        </div>
      </div>
    </ModalSurface>}
  </>;
}

function RoleConversations({ root, path, roleId, excludedEngines, fallback, locatedId, toRow, renderRows }: {
  root: string;
  path: string | null;
  roleId: string;
  excludedEngines?: readonly LocalSessionEngine[];
  fallback?: ConversationRow[];
  locatedId?: string;
  toRow: (session: LocalAgentSession) => ConversationRow;
  renderRows: (items?: ConversationRow[]) => ReactNode;
}) {
  const { t } = useI18n();
  const history = useInfiniteQuery({
    queryKey: [...sessionListKey(root), path, "role", roleId],
    queryFn: ({ pageParam }) => listLocalAgentSessions(root, path, pageParam, roleId),
    initialPageParam: 0, getNextPageParam: (page, _pages, offset) => page.length === 50 ? offset + 50 : undefined,
    retry: false, networkMode: "always",
  });
  const sessions = history.data?.pages.flat().filter(s => !s.compareRunId && !excludedEngines?.includes(s.engine));
  const rows = sessions?.map(toRow);
  const locatedRow = fallback?.find(row => row.id === locatedId);
  return <>
    {renderRows(rows && locatedRow && !rows.some(row => row.id === locatedId) ? [...rows, locatedRow] : rows ?? fallback)}
    {history.error && <small className="agents-session-notice" role="status">{t("agentsWorkspace.sessions.localUnavailable")}</small>}
    {history.hasNextPage && <Button size="small" variant="ghost" disabled={history.isFetching}
      onClick={() => void history.fetchNextPage()}>{t("agentsWorkspace.sessions.more")}</Button>}
  </>;
}
