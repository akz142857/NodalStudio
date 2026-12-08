import { useState, type ReactNode } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { sessionListKey } from "./use-project-conversations";
import { useI18n } from "../../i18n";
import { listLocalAgentSessions, type LocalAgentSession, type LocalSessionEngine } from "../../platform/local-agent-sessions";
import type { AgentRoleRecord } from "../code-view/agents/agent-types";
import type { CompareRunRecord } from "./compare/compare-run";
import { NATIVE_TOOL_SHORT_LABELS } from "./agent-presets";
import { Button } from "../../design-system/Button";
import { ActionIcon } from "../ActionIcon";

interface Props {
  roles: AgentRoleRecord[];
  matchingRoles: Set<string>;
  renderRole: (role: AgentRoleRecord, expanded: boolean, onClick: () => void) => ReactNode;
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
  search: string;
  selectedRoleId?: string;
  selectedId?: string;
  compareId: string | null;
  taskTitles: Map<string, string>;
  pendingTaskIds: Set<string>;
  onSelect: (session: LocalAgentSession) => void;
  onCompare: (id: string) => void;
  refresh: () => void;
  more?: () => void;
  busy: boolean;
  error?: string;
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
  select: () => void;
}

export function ConversationList(p: Props) {
  const { t, locale } = useI18n();
  const [expansion, setExpansion] = useState<Record<string, { open: boolean; selection?: string }>>({});
  const query = p.search.trim().toLocaleLowerCase();
  const roleGroup = (id: string) => "role:" + id;
  const roleIds = new Set(p.roles.map(role => role.id));
  const candidateIds = new Set(p.comparisons.flatMap(run => run.candidates.map(c => c.sessionId)));
  const selectedId = p.compareId ?? p.selectedId;
  function sessionRow(session: LocalAgentSession): ConversationRow {
    return { id: session.localSessionId, group: session.roleId && roleIds.has(session.roleId) ? roleGroup(session.roleId) : "other",
      title: session.title || t("agentsWorkspace.sessions.history"), time: session.updatedAt,
      engine: session.engine === "model_api" ? "API" : NATIVE_TOOL_SHORT_LABELS[session.engine],
      detail: [p.all && (session.branch || session.worktreePath), session.taskId && p.taskTitles.get(session.taskId),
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
  const filtered = rows.filter(row => !query || [row.title, row.engine, row.detail].join(" ").toLocaleLowerCase().includes(query)
    || (row.group.startsWith("role:") && p.matchingRoles.has(row.group.slice(5))))
    .sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
  const groups = new Map<string, ConversationRow[]>();
  for (const [index, row] of filtered.entries()) {
    if (index >= p.limit && row.id !== selectedId) continue;
    const group = groups.get(row.group);
    if (group) group.push(row);
    else groups.set(row.group, [row]);
  }
  const selection = selectedId ?? p.selectedRoleId;
  function isExpanded(key: string) {
    if (query) return true;
    const saved = expansion[key];
    if (selectedId && key === selectedGroup && saved?.selection !== selection) return true;
    return saved?.open ?? Boolean(selectedId && key === selectedGroup);
  }
  function toggle(key: string, open: boolean, nextSelection = selection) {
    setExpansion(prev => ({ ...prev, [key]: { open, selection: nextSelection } }));
  }
  const timeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  function renderRows(items?: ConversationRow[]) {
    if (!items?.length) return null;
    return <ul className="agents-session-children" role="tablist" aria-label={t("agentsWorkspace.sessions.title")}>
      {items.map(row => <li key={row.id} data-selected={selectedId === row.id}>
        <button type="button" role="tab" aria-selected={selectedId === row.id} onClick={row.select}>
          <span className="agents-session-child-title">{row.title}</span>
          <small>{[row.engine, row.detail, row.time > 0 && timeFormat.format(row.time)].filter(Boolean).join(" · ")}</small>
        </button>
      </li>)}
    </ul>;
  }
  const visibleRoles = p.roles.filter(role => !query || p.matchingRoles.has(role.id) || groups.has(roleGroup(role.id)));
  return <>
    <div className="agents-conversation-actions">
      <select aria-label={t("agentsWorkspace.sessions.scope")} value={p.all ? "all" : "current"}
        onChange={event => p.onScopeChange(event.target.value === "all")}>
        <option value="current">{t("agentsWorkspace.sessions.current")}</option>
        <option value="all">{t("agentsWorkspace.sessions.all")}</option>
      </select>
      <Button size="small" variant="ghost" disabled={p.busy} onClick={p.refresh}>{t("agentsWorkspace.sessions.refresh")}</Button>
    </div>
    {p.error && <p className="agents-workspace-roster-empty" role="status">{p.error}</p>}
    <ul className="agents-workspace-roster-list" aria-label={t("agentsWorkspace.rolePipeline")}>
      {visibleRoles.map(role => {
        const key = roleGroup(role.id);
        const expanded = isExpanded(key);
        return <li key={role.id}>
          {p.renderRole(role, expanded, () => {
            if (expanded || (key === selectedGroup && p.selectedId)) {
              toggle(key, !expanded);
            } else {
              toggle(key, true, role.id);
              p.onOpenRole(role);
            }
          })}
          {expanded && <div className="agents-session-branch">
            {p.canCreate(role) && <Button variant="ghost" size="small" onClick={() => p.onCreate(role)}>
              <ActionIcon name="add" />{t("agentsWorkspace.sessions.new")}
            </Button>}
            <RoleConversations root={p.root} path={p.all ? null : p.currentPath} roleId={role.id}
              excludedEngines={p.excludedEngines} fallback={groups.get(key)} toRow={sessionRow} renderRows={renderRows}
              query={p.matchingRoles.has(role.id) ? "" : query} />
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
    {!visibleRoles.length && !filtered.length && !p.busy && <p className="agents-workspace-roster-empty">{t("agentsWorkspace.sessions.empty")}</p>}
    {(filtered.length > p.limit || p.more) && <Button variant="ghost" size="small" disabled={p.busy}
      onClick={() => { p.onExpand(); p.more?.(); }}>{t("agentsWorkspace.sessions.more")}</Button>}
  </>;
}

function RoleConversations({ root, path, roleId, excludedEngines, fallback, toRow, renderRows, query }: {
  root: string;
  path: string | null;
  roleId: string;
  excludedEngines?: readonly LocalSessionEngine[];
  fallback?: ConversationRow[];
  toRow: (session: LocalAgentSession) => ConversationRow;
  renderRows: (items?: ConversationRow[]) => ReactNode;
  query: string;
}) {
  const { t } = useI18n();
  const history = useInfiniteQuery({
    queryKey: [...sessionListKey(root), path, "role", roleId],
    queryFn: ({ pageParam }) => listLocalAgentSessions(root, path, pageParam, roleId),
    initialPageParam: 0, getNextPageParam: (page, _pages, offset) => page.length === 50 ? offset + 50 : undefined,
    retry: false, networkMode: "always",
  });
  const sessions = history.data?.pages.flat().filter(s => !s.compareRunId && !excludedEngines?.includes(s.engine));
  const rows = sessions?.map(toRow).filter(row => !query || [row.title, row.engine, row.detail].join(" ").toLocaleLowerCase().includes(query));
  return <>
    {renderRows(rows ?? fallback)}
    {history.error && <small role="status">{String(history.error)}</small>}
    {history.hasNextPage && <Button size="small" variant="ghost" disabled={history.isFetching}
      onClick={() => void history.fetchNextPage()}>{t("agentsWorkspace.sessions.more")}</Button>}
  </>;
}
