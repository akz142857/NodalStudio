import { useEffect, useId, useRef, useState, type ReactNode } from "react";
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
  compareId: string | null;
  taskTitles: Map<string, string>;
  getDraft: (id: string) => string | undefined;
  pendingTaskIds: Set<string>;
  onSelect: (session: LocalAgentSession) => void;
  canManage: (id: string) => boolean;
  onChangeState: (id: string, state: LocalSessionState) => Promise<void>;
  onCompare: (id: string) => void;
  more?: () => void;
  moreArchived?: () => void;
  refreshArchive?: () => void;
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
  time: number;
  session?: LocalAgentSession;
  select: () => void;
}

interface SessionMenuTarget {
  row: ConversationRow;
  archived: boolean;
  origin: HTMLButtonElement;
  point?: { x: number; y: number };
}

export function ConversationList(p: Props) {
  const { t, locale, formatNumber } = useI18n();
  const groupId = useId();
  const [now, setNow] = useState(Date.now);
  const [expansion, setExpansion] = useState<Record<string, { open: boolean; selection?: string }>>({});
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [menu, setMenu] = useState<SessionMenuTarget>();
  const [confirmDelete, setConfirmDelete] = useState<ConversationRow>();
  const [stateError, setStateError] = useState<"local" | "codex">();
  const [changing, setChanging] = useState(false);
  const changingRef = useRef(false);
  const archivePath = p.all ? null : p.currentPath;
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const archivedSessions = useInfiniteQuery({
    queryKey: [...sessionListKey(p.root), archivePath, "archived"],
    queryFn: ({ pageParam }) => listArchivedAgentSessions(p.root, archivePath, pageParam),
    initialPageParam: 0,
    getNextPageParam: (page, _pages, offset) => page.length === 50 ? offset + 50 : undefined,
    enabled: archiveOpen, networkMode: "always", retry: false,
  });
  async function changeState(row: ConversationRow, next: LocalSessionState) {
    if (changingRef.current) return;
    changingRef.current = true;
    setChanging(true);
    setStateError(undefined);
    try {
      await p.onChangeState(row.id, next);
      setConfirmDelete(undefined);
    } catch {
      setStateError(next !== "deleted" && row.session?.engine === "codex" && row.session.providerSessionId
        ? "codex" : "local");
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
    return { id: session.localSessionId, group: session.roleId && roleIds.has(session.roleId) ? roleGroup(session.roleId) : "other",
      title, time: session.updatedAt, session,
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
  const timeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  function compactAge(time: number) {
    const minutes = Math.floor((now - time) / 60_000);
    if (minutes < 1) return t("agentsWorkspace.sessions.justNow");
    const unit = minutes < 60 ? "minute" : minutes < 1440 ? "hour" : "day";
    const age = unit === "minute" ? minutes : Math.floor(minutes / (unit === "hour" ? 60 : 1440));
    return formatNumber(age, { style: "unit", unit, unitDisplay: "narrow" });
  }

  function renderRows(items?: ConversationRow[], archived = false) {
    if (!items?.length) return null;
    const tabStop = items.some(row => row.id === selectedId) ? selectedId : items[0].id;
    return <ul className="agents-session-children" role={archived ? undefined : "tablist"}
      aria-orientation={archived ? undefined : "vertical"}
      onKeyDown={event => {
        if (archived || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
        const index = tabs.indexOf(event.target as HTMLButtonElement);
        if (index < 0) return;
        const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : tabs.length - 1)) % tabs.length;
        event.preventDefault();
        tabs[next]?.focus();
      }}
      aria-label={t(archived ? "agentsWorkspace.sessions.archived" : "agentsWorkspace.sessions.title")}>
      {items.map(row => {
        const compact = Boolean(row.session);
        const showEngine = archived || !row.group.startsWith("role:");
        const hasTime = Number.isFinite(row.time) && row.time > 0;
        const absoluteTime = hasTime ? timeFormat.format(row.time) : "";
        const time = hasTime && (
          <time dateTime={new Date(row.time).toISOString()} title={absoluteTime}>
            {compact ? compactAge(row.time) : absoluteTime}
          </time>
        );
        const description = [showEngine && row.engine, row.detail, absoluteTime].filter(Boolean).join(" · ");
        const meta = [row.engine, row.detail].filter(Boolean).join(" · ");
        return <li key={row.id} data-selected={selectedId === row.id}>
          <button type="button" role={archived ? undefined : "tab"} aria-selected={archived ? undefined : selectedId === row.id}
            className={compact ? "agents-session-child--compact" : undefined}
            tabIndex={archived ? undefined : row.id === tabStop ? 0 : -1}
            aria-haspopup={row.session ? "menu" : undefined}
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
            <span className="agents-session-child-title">{row.title}</span>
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
        </li>;
      })}
    </ul>;
  }
  const archiveRows = archivedSessions.data?.pages.flat().filter(session => !p.excludedEngines?.includes(session.engine))
    .map(sessionRow);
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
    {stateError && !confirmDelete && <p className="agents-session-notice" role="alert">{t(stateError === "codex"
      ? "agentsWorkspace.sessions.codexArchiveFailed" : "agentsWorkspace.sessions.changeFailed")}</p>}
    <ul className="agents-workspace-roster-list" aria-label={t("agentsWorkspace.rolePipeline")}>
      {p.roles.map(role => {
        const key = roleGroup(role.id);
        const expanded = isExpanded(key);
        const controls = `${groupId}-${role.id}`;
        return <li key={role.id}>
          {p.renderRole(role, { expanded, controls, toggle: () => toggle(key, !expanded) }, () => {
            toggle(key, true, role.id);
            p.onOpenRole(role);
          })}
          {expanded && <div className="agents-session-branch" id={controls}>
            {p.canCreate(role) && <Button className="agents-session-create" variant="ghost" size="small" onClick={() => p.onCreate(role)}>
              <ActionIcon name="add" />{t("agentsWorkspace.sessions.new")}
            </Button>}
            <RoleConversations root={p.root} path={archivePath} roleId={role.id}
              excludedEngines={p.excludedEngines} fallback={groups.get(key)} toRow={sessionRow} renderRows={renderRows} />
          </div>}
        </li>;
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
      <button type="button" aria-expanded={archiveOpen} onClick={() => {
        if (!archiveOpen) p.refreshArchive?.();
        setArchiveOpen(!archiveOpen);
      }}>
        <ActionIcon name={archiveOpen ? "chevronDown" : "chevronRight"} />{t("agentsWorkspace.sessions.archived")}
      </button>
      {archiveOpen && <>
        {renderRows(archiveRows, true)}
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
        if (restoreFocus) menu.origin.focus({ preventScroll: true });
      }}
      actions={[
        {
          label: menu.row.session?.engine === "antigravity"
            ? t(menu.archived ? "agentsWorkspace.sessions.unarchiveLocal" : "agentsWorkspace.sessions.archiveLocal")
            : t(menu.archived ? "agentsWorkspace.sessions.unarchive" : "agentsWorkspace.sessions.archive"),
          leading: <ActionIcon name={menu.archived ? "undo" : "archive"} />,
          disabled: changing || !p.canManage(menu.row.id),
          run: () => void changeState(menu.row, menu.archived ? "active" : "archived"),
        },
        {
          label: t("agentsWorkspace.sessions.delete"),
          leading: <ActionIcon name="trash" />, danger: true,
          disabled: changing || !p.canManage(menu.row.id),
          run: () => { setStateError(undefined); setConfirmDelete(menu.row); },
        },
      ]} />}
    {confirmDelete && <ModalSurface label={t("agentsWorkspace.sessions.delete")}
      onDismiss={() => { if (!changingRef.current) setConfirmDelete(undefined); }}>
      <div className="ds-surface agents-task-dialog agents-task-form">
        <h2>{t("agentsWorkspace.sessions.delete")}</h2>
        <p className="agents-task-meta">{t("agentsWorkspace.sessions.deleteHint", { title: confirmDelete.title })}</p>
        {stateError && <p role="alert" className="agents-task-error">{t("agentsWorkspace.sessions.changeFailed")}</p>}
        <div className="agents-task-actions">
          <Button variant="ghost" data-modal-focus disabled={changing} onClick={() => setConfirmDelete(undefined)}>{t("codeReview.cancel")}</Button>
          <Button variant="danger" busy={changing} onClick={() => void changeState(confirmDelete, "deleted")}>{t("agentsWorkspace.sessions.deleteAction")}</Button>
        </div>
      </div>
    </ModalSurface>}
  </>;
}

function RoleConversations({ root, path, roleId, excludedEngines, fallback, toRow, renderRows }: {
  root: string;
  path: string | null;
  roleId: string;
  excludedEngines?: readonly LocalSessionEngine[];
  fallback?: ConversationRow[];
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
  return <>
    {renderRows(rows ?? fallback)}
    {history.error && <small className="agents-session-notice" role="status">{t("agentsWorkspace.sessions.localUnavailable")}</small>}
    {history.hasNextPage && <Button size="small" variant="ghost" disabled={history.isFetching}
      onClick={() => void history.fetchNextPage()}>{t("agentsWorkspace.sessions.more")}</Button>}
  </>;
}
