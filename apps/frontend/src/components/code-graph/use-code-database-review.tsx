import { useId, useLayoutEffect, useRef, useState } from "react";
import { ModalSurface } from "../../design-system/ModalSurface";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { ConnectionEnvironment, DatabaseSnapshot, DataSourceProfile, NodalStudioPlatform, TableDefinition } from "../../platform/types";
import { canonicalTableKey } from "../../platform/code-graph";
import { workspaceGeneration } from "../../platform/workspace-storage";
import { DatabaseCheck } from "./CodeDatabaseReview";
import { targetName, type Bridge, type Visit } from "./code-database-session";

interface Options {
  platform: Pick<NodalStudioPlatform, "codeDatabase" | "cancelQuery">;
  snapshot?: DatabaseSnapshot;
  profile?: DataSourceProfile;
  parent?: DataSourceProfile;
  projectId?: string;
  environment?: ConnectionEnvironment;
  mode: string;
  latest: boolean;
  querySupported: boolean;
  offline: boolean;
  locate(this: void, table: TableDefinition, column?: string): void;
  navigate(this: void, mode: "database" | "code"): void;
}

function unavailable(options: Options) {
  const { snapshot, latest, profile, parent, querySupported, offline } = options;
  if (!latest) return "historical";
  if (!snapshot || !querySupported || !profile || snapshot.sourceId !== profile.id || profile.connectionSync?.pending
    || profile.databaseType !== snapshot.database.databaseType
    || (profile.serverSourceId && (!parent || parent.id !== profile.serverSourceId || parent.connectionSync?.pending))
    || (profile.databaseType === "sqlite" ? !profile.sqlite?.path : profile.database !== snapshot.database.name)) return "unavailable";
  if (offline && profile.databaseType !== "sqlite") return "offline";
}

function endpoint(profile?: DataSourceProfile) {
  if (!profile) return null;
  const ssh = profile.security?.ssh;
  return [profile.id, profile.updatedAt, profile.serverSourceId, profile.connectionSync?.originId,
    profile.databaseType, profile.host, profile.port, profile.database, profile.username, profile.sqlite?.path,
    ssh?.host, ssh?.port, ssh?.username];
}

// A synchronized connection can change endpoints without changing updatedAt.
// Keep endpoint details out of query keys and retire old evidence even on A → B → A.
function useVisitBinding({ projectId, snapshot, profile, parent, environment }: Options, reason?: string) {
  const session = useId();
  const identity = JSON.stringify([projectId, snapshot?.sourceId, snapshot?.id, snapshot?.fingerprint,
    endpoint(profile), endpoint(parent), environment, reason]);
  const [current, setCurrent] = useState({ identity, revision: 0 });
  if (current.identity !== identity) setCurrent({ identity, revision: current.revision + 1 });
  return session + "/" + current.revision;
}

// Build an index only for snapshots opened from a reference, never on the editing path.
const indexes = new WeakMap<DatabaseSnapshot, ReadonlyMap<string, TableDefinition | undefined>>();
function lookup(snapshot: DatabaseSnapshot, name: string) {
  const existing = indexes.get(snapshot);
  if (existing) return existing.get(name);
  const tables = new Map<string, TableDefinition | undefined>();
  for (const schema of snapshot.schemas) {
    for (const table of schema.tables) {
      const key = canonicalTableKey(table.key.schema, table.key.name);
      tables.set(key, tables.has(key) || schema.name !== table.key.schema ? undefined : table);
    }
  }
  indexes.set(snapshot, tables);
  return tables.get(name);
}

// The Code tree (including the review dialog and its editor) stays mounted.
// Only this in-memory visit can route a result back to its originating selection.
export function useCodeDatabaseReview(options: Options) {
  const { platform, snapshot, profile, parent, environment, projectId, mode, locate, navigate } = options;
  const { t } = useI18n();
  const returnFocus = useRef<Element | null>(null);
  const [visit, setVisit] = useState<Visit>();
  const api = platform.codeDatabase;
  const reason = unavailable(options);
  const binding = useVisitBinding(options, reason);
  const bridge: Bridge | undefined = api && snapshot && projectId ? {
    api, snapshot, binding, sourceLabel: profile?.displayName, lookup: name => lookup(snapshot, name),
    open(origin, table, column) {
      if (mode !== "code" || !origin.current() || origin.projectId !== projectId
        || lookup(snapshot, targetName(table)) !== table
        || (column && !table.columns.some(c => c.name === column))) return;
      returnFocus.current = origin.trigger;
      setVisit({ origin, table, column, binding, generation: workspaceGeneration() });
      locate(table, column);
    },
  } : undefined;
  const [draft, setDraft] = useState(false);
  const checking = Boolean(visit && draft && mode === "database");
  const active = visit && (mode === "explore" || checking);
  if (visit && !active) {
    setVisit(undefined);
    setDraft(false);
  }
  useLayoutEffect(() => {
    if (!visit || visit.expired) return;
    const invalidate = () => setVisit(current => current === visit ? { ...visit, expired: true } : current);
    visit.origin.closed.addEventListener("abort", invalidate);
    return () => visit.origin.closed.removeEventListener("abort", invalidate);
  }, [visit]);
  useLayoutEffect(() => {
    if (mode !== "code") {
      if (!visit) returnFocus.current = null;
      return;
    }
    const trigger = returnFocus.current;
    returnFocus.current = null;
    if (!(trigger instanceof HTMLElement)) return;
    const frame = requestAnimationFrame(() => {
      if (!trigger.isConnected || trigger.closest("[hidden],[inert]")) return;
      trigger.focus({ preventScroll: true });
      trigger.closest(".code-review-cross-layer-body")?.querySelector(".code-db-result")?.scrollIntoView?.({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [mode, visit]);

  if (!visit || !active) return { bridge, checking: false, surface: null };
  const back = () => navigate("code");
  const changed = visit.expired || visit.binding !== binding || visit.generation !== workspaceGeneration()
    || visit.origin.projectId !== projectId || !visit.origin.current();
  const unsupported = visit.table.tableKind !== "ordinary" || visit.table.includesInheritedRows || visit.table.sqlite?.virtualTable;
  const blocked = changed ? "stale" : !visit.origin.canVerify ? "incomplete" : reason ?? (unsupported ? "unsupported" : undefined);
  const title = targetName(visit.table, visit.column);
  if (checking && (blocked || !profile || !api || !snapshot)) {
    // Do not expose the ordinary workbench behind an invalidated draft.
    return { bridge, checking, surface: <ModalSurface label={t("codeDb.title")} onDismiss={back}>
      <div className="code-check-dialog ds-surface">
        <h2>{t("codeDb.title")}</h2>
        <p>{visit.origin.label}</p>
        <strong>{title}</strong>
        <p role="status">{t(`codeDb.${blocked ?? "stale"}`)}</p>
        <footer><Button data-modal-focus onClick={back}>{t("codeDb.back")}</Button></footer>
      </div>
    </ModalSurface> };
  }
  const surface = checking && profile && api && snapshot
    ? <DatabaseCheck visit={visit} api={api} profile={profile} parent={parent} environment={environment}
        platform={platform} snapshot={snapshot} back={back} />
    : <div className="code-database-return ds-surface">
        <Button size="small" onClick={back}>{t("codeDb.back")}</Button>
        <span title={visit.origin.label}>{visit.origin.label}</span>
        <strong title={title}>{title}</strong>
        {blocked ? <span role="status">{t(`codeDb.${blocked}`)}</span>
          : <Button size="small" onClick={() => {
            if (!visit.origin.current()) return;
            setDraft(true);
            navigate("database");
          }}>{t("codeDb.prepare")}</Button>}
      </div>;
  return { bridge, checking, surface };
}
