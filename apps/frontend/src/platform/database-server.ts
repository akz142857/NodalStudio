import type { ConnectionEnvironment, DataSourceProfile } from "./types";

type ConnectionTarget = Pick<DataSourceProfile, "databaseType" | "database">;

function environmentRestrictiveness(env?: ConnectionEnvironment): number {
  switch (env) {
    case "production":
      return 3;
    case "staging":
      return 2;
    case "development":
      return 1;
    default:
      return 0;
  }
}

/** Mirror the effective Rust write policy even before server updates propagate. */
export function effectiveConnectionSafety(profile?: DataSourceProfile, parent?: DataSourceProfile) {
  const server = profile?.serverSourceId && parent?.id === profile.serverSourceId ? parent : undefined;
  return {
    environment: environmentRestrictiveness(server?.environment) > environmentRestrictiveness(profile?.environment)
      ? server?.environment : profile?.environment,
    readOnlyLock: Boolean(profile?.readOnlyLock || server?.readOnlyLock || (profile?.serverSourceId && !server)),
  };
}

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
 * `environment` or `readOnlyLock` changes relative to `previousServer`, propagate only
 * the changed fields and the server's new `updatedAt` to linked child profiles, while
 * never downgrading a child's explicitly stricter `environment` or `readOnlyLock`.
 * Rename-only saves leave all children untouched.
 */
export function propagateServerSafetyToChildren(
  profiles: readonly DataSourceProfile[],
  savedProfile: DataSourceProfile,
  previousServer?: DataSourceProfile,
): DataSourceProfile[] {
  if (!isServerConnection(savedProfile)) return [...profiles];
  const envChanged = previousServer ? previousServer.environment !== savedProfile.environment : true;
  const lockChanged = previousServer
    ? Boolean(previousServer.readOnlyLock) !== Boolean(savedProfile.readOnlyLock)
    : true;
  if (!envChanged && !lockChanged) return [...profiles];

  return profiles.map((item) => {
    if (item.serverSourceId !== savedProfile.id) return item;

    let nextEnvironment = item.environment;
    let nextReadOnlyLock = item.readOnlyLock;
    let changed = false;

    if (envChanged) {
      const childExplicitlyStricter = Boolean(
        previousServer
          && item.environment !== previousServer.environment
          && environmentRestrictiveness(item.environment) > environmentRestrictiveness(savedProfile.environment),
      );
      if (!childExplicitlyStricter && item.environment !== savedProfile.environment) {
        nextEnvironment = savedProfile.environment;
        changed = true;
      }
    }

    if (lockChanged) {
      const childHasIndependentLock = Boolean(
        previousServer && Boolean(item.readOnlyLock) && !previousServer.readOnlyLock && !savedProfile.readOnlyLock,
      );
      if (!childHasIndependentLock && Boolean(item.readOnlyLock) !== Boolean(savedProfile.readOnlyLock)) {
        nextReadOnlyLock = savedProfile.readOnlyLock;
        changed = true;
      }
    }

    if (!changed) return item;
    return {
      ...item,
      environment: nextEnvironment,
      readOnlyLock: nextReadOnlyLock,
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
