import type { DataSourceProfile } from "./types";

type ConnectionTarget = Pick<DataSourceProfile, "databaseType" | "database">;

export function isSavedConnection(profile: Pick<DataSourceProfile, "serverSourceId">): boolean {
  return !profile.serverSourceId;
}

export function isServerConnection(source: ConnectionTarget): boolean {
  return (source.databaseType === "mySql" || source.databaseType === "postgreSql") && source.database === "";
}

export function isServerConnectionForm(form: ConnectionTarget): boolean {
  return isServerConnection({ databaseType: form.databaseType, database: form.database.trim() });
}

/**
 * Mirrors Rust's `propagate_server_safety_to_children`: when a server connection's
 * `environment` or `readOnlyLock` changes, propagate those fields and the server's
 * new `updatedAt` to linked child profiles. Leave children untouched when neither
 * safety field changed so their `updatedAt` remains intact.
 */
export function propagateServerSafetyToChildren(
  profiles: readonly DataSourceProfile[],
  savedProfile: DataSourceProfile,
): DataSourceProfile[] {
  if (!isServerConnection(savedProfile)) return [...profiles];
  return profiles.map((item) => {
    if (item.serverSourceId !== savedProfile.id) return item;
    const safetyChanged =
      item.environment !== savedProfile.environment ||
      Boolean(item.readOnlyLock) !== Boolean(savedProfile.readOnlyLock);
    if (!safetyChanged) return item;
    return {
      ...item,
      environment: savedProfile.environment,
      readOnlyLock: savedProfile.readOnlyLock,
      updatedAt: savedProfile.updatedAt,
    };
  });
}

const databasePreferenceKey = (serverId: string) => `nodalstudio.server-database.v1:${encodeURIComponent(serverId)}`;

export function lastServerDatabase(serverId: string): string | undefined {
  try { return localStorage.getItem(databasePreferenceKey(serverId)) || undefined; }
  catch { return undefined; }
}

export function rememberServerDatabase(serverId: string, database: string) {
  try { localStorage.setItem(databasePreferenceKey(serverId), database); }
  catch { /* Browsing still works without persistent preferences. */ }
}
