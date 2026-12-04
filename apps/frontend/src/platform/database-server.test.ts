import { describe, expect, it } from "vitest";
import { propagateServerSafetyToChildren } from "./database-server";
import type { DataSourceProfile } from "./types";

const baseServer: DataSourceProfile = {
  id: "server-1",
  displayName: "RDS Server",
  host: "db.internal",
  port: 3306,
  database: "",
  username: "admin",
  databaseType: "mySql",
  sslMode: "require",
  environment: "staging",
  readOnlyLock: false,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

const childProfile: DataSourceProfile = {
  ...baseServer,
  id: "child-1",
  displayName: "RDS Server · orders",
  database: "orders",
  serverSourceId: baseServer.id,
  updatedAt: "2026-12-01T01:00:00Z",
};

const unrelatedProfile: DataSourceProfile = {
  ...baseServer,
  id: "other-1",
  displayName: "Local Dev",
  database: "dev_db",
  environment: "development",
  readOnlyLock: false,
  updatedAt: "2026-12-01T02:00:00Z",
};

describe("propagateServerSafetyToChildren", () => {
  it("propagates environment, readOnlyLock, and updatedAt to linked children when safety fields change", () => {
    const savedServer: DataSourceProfile = {
      ...baseServer,
      environment: "production",
      readOnlyLock: true,
      updatedAt: "2026-12-02T10:00:00Z",
    };

    const result = propagateServerSafetyToChildren(
      [savedServer, childProfile, unrelatedProfile],
      savedServer,
    );

    expect(result[0]).toBe(savedServer);
    expect(result[1]).toEqual({
      ...childProfile,
      environment: "production",
      readOnlyLock: true,
      updatedAt: "2026-12-02T10:00:00Z",
    });
    expect(result[2]).toBe(unrelatedProfile);
  });

  it("propagates updatedAt when only readOnlyLock changes (including unlock true -> false)", () => {
    const lockedChild: DataSourceProfile = {
      ...childProfile,
      environment: "production",
      readOnlyLock: true,
      updatedAt: "2026-12-01T05:00:00Z",
    };
    const unlockedServer: DataSourceProfile = {
      ...baseServer,
      environment: "production",
      readOnlyLock: false,
      updatedAt: "2026-12-02T11:00:00Z",
    };

    const result = propagateServerSafetyToChildren([unlockedServer, lockedChild], unlockedServer);

    expect(result[1]).toEqual({
      ...lockedChild,
      environment: "production",
      readOnlyLock: false,
      updatedAt: "2026-12-02T11:00:00Z",
    });
  });

  it("preserves child updatedAt when neither environment nor readOnlyLock changed on the server", () => {
    const childWithoutLockFlag: DataSourceProfile = {
      ...childProfile,
      readOnlyLock: undefined,
      updatedAt: "2026-12-01T01:00:00Z",
    };
    const renamedServer: DataSourceProfile = {
      ...baseServer,
      displayName: "RDS Server Renamed",
      readOnlyLock: false,
      updatedAt: "2026-12-02T12:00:00Z",
    };

    const result = propagateServerSafetyToChildren(
      [renamedServer, childWithoutLockFlag],
      renamedServer,
    );

    expect(result[1]).toBe(childWithoutLockFlag);
    expect(result[1].updatedAt).toBe("2026-12-01T01:00:00Z");
  });

  it("does not modify other profiles when the saved profile is not a server connection", () => {
    const savedNonServer: DataSourceProfile = {
      ...unrelatedProfile,
      environment: "production",
      readOnlyLock: true,
      updatedAt: "2026-12-02T13:00:00Z",
    };

    const result = propagateServerSafetyToChildren(
      [baseServer, childProfile, savedNonServer],
      savedNonServer,
    );

    expect(result).toEqual([baseServer, childProfile, savedNonServer]);
    expect(result[1]).toBe(childProfile);
  });

  it("never downgrades stricter child environment or readOnlyLock on rename-only or partial server saves", () => {
    const stricterChild: DataSourceProfile = {
      ...childProfile,
      environment: "production",
      readOnlyLock: true,
      updatedAt: "2026-12-01T01:00:00Z",
    };

    // Rename-only save on server: neither environment nor readOnlyLock changed vs previousServer.
    const renamedServer: DataSourceProfile = {
      ...baseServer,
      displayName: "RDS Server Renamed",
      updatedAt: "2026-12-02T14:00:00Z",
    };
    const afterRename = propagateServerSafetyToChildren(
      [renamedServer, stricterChild],
      renamedServer,
      baseServer,
    );
    expect(afterRename[1]).toBe(stricterChild);
    expect(afterRename[1].environment).toBe("production");
    expect(afterRename[1].readOnlyLock).toBe(true);
    expect(afterRename[1].updatedAt).toBe("2026-12-01T01:00:00Z");

    // Server downgraded Staging -> Development: child with stricter Production + lock stays protected.
    const devServer: DataSourceProfile = {
      ...baseServer,
      environment: "development",
      updatedAt: "2026-12-02T15:00:00Z",
    };
    const afterDowngrade = propagateServerSafetyToChildren(
      [devServer, stricterChild],
      devServer,
      baseServer,
    );
    expect(afterDowngrade[1]).toBe(stricterChild);
    expect(afterDowngrade[1].environment).toBe("production");
    expect(afterDowngrade[1].readOnlyLock).toBe(true);
  });
});
