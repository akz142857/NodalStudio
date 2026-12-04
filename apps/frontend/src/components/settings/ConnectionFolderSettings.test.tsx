import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionFolderStatus, NodalStudioPlatform, PendingSyncReviewItem } from "../../platform/types";
import { ConnectionFolderSettings } from "./ConnectionFolderSettings";

afterEach(cleanup);

const baseStatus: ConnectionFolderStatus = {
  folder: "/Users/test/iCloud/Nodal Studio Connections",
  provider: "iCloud",
  library: "lib-1",
  paused: false,
  queued: 0,
  pending: 2,
  pendingId: "rev-hash",
  lastWrite: null,
  lastCheck: "2026-12-02T08:00:00Z",
  problem: null,
  conflictCount: 1,
  securityCount: 1,
  lastAutoMerged: 3,
  keyEpoch: 1,
  deviceName: "MacBook-Pro",
};

const sampleReviews: PendingSyncReviewItem[] = [
  {
    reviewId: "rev-conflict",
    entityKind: "connection",
    entityId: "conn-1",
    title: "Production",
    detail: "reader@db.internal:5432/app",
    reason: "conflict",
    warnings: [],
    remoteDeviceName: "Mac-Studio",
    remoteHlc: { wallMs: 1700000000000, logical: 0, deviceId: "dev-2" },
    remoteRevId: "r-1",
    localDeleted: false,
    remoteDeleted: false,
    diffs: [{ field: "port", local: 5433, remote: 6432 }],
  },
  {
    reviewId: "rev-security",
    entityKind: "sshHost",
    entityId: "ssh-1",
    title: "Prod Bastion",
    detail: "ops@new-bastion.example:22",
    reason: "securityBoundary",
    warnings: ["sshHostEndpointChanged"],
    remoteDeviceName: "Mac-Studio",
    remoteHlc: { wallMs: 1700000000001, logical: 0, deviceId: "dev-2" },
    remoteRevId: "r-2",
    localDeleted: false,
    remoteDeleted: false,
    diffs: [{ field: "host", local: "bastion.prod", remote: "new-bastion.example" }],
  },
];

describe("ConnectionFolderSettings per-item review and key lifecycle", () => {
  it("selects all six sync categories by default before setup without saving the scope", () => {
    const setConnectionFolderScope = vi.fn();
    render(<ConnectionFolderSettings platform={{ setConnectionFolderScope } as unknown as NodalStudioPlatform}
      offline={false} onStatus={vi.fn()} onDataSourcesChanged={vi.fn()} />);

    expect(screen.getByRole("checkbox", { name: "Model database connections" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Terminal SSH hosts & tunnels" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Model views" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Model table relationships" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Workspace preferences, queries, reviews & agents" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Sync Markdown notes" })).toBeChecked();
    expect(setConnectionFolderScope).not.toHaveBeenCalled();
  });

  it("can enable note sync independently of other workspace records", async () => {
    const scope = { connections: true, sshHosts: true, modelViews: true, modelRelationships: true, workspaceRecords: false, globalNote: false };
    const setConnectionFolderScope = vi.fn().mockResolvedValue({ ...baseStatus, scope: { ...scope, globalNote: true } });
    render(<ConnectionFolderSettings platform={{ setConnectionFolderScope } as unknown as NodalStudioPlatform}
      status={{ ...baseStatus, scope }} offline={false} onStatus={vi.fn()}
      onDataSourcesChanged={vi.fn().mockResolvedValue(undefined)} />);

    const toggle = screen.getByRole("checkbox", { name: "Sync Markdown notes" });
    expect(screen.getByRole("checkbox", { name: "Workspace preferences, queries, reviews & agents" })).not.toBeChecked();
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(setConnectionFolderScope).toHaveBeenCalledExactlyOnceWith({ ...scope, globalNote: true }));
  });

  it("loads pending reviews, lets user choose per-item decisions, and resolves atomically", async () => {
    const resolvedStatus: ConnectionFolderStatus = {
      ...baseStatus,
      pending: 0,
      pendingId: null,
      conflictCount: 0,
      securityCount: 0,
    };
    const listSyncPendingReviews = vi.fn().mockResolvedValue(sampleReviews);
    const resolveSyncPendingReviews = vi.fn().mockResolvedValue(resolvedStatus);
    const onStatus = vi.fn();
    const onDataSourcesChanged = vi.fn().mockResolvedValue(undefined);
    const platform = {
      listSyncPendingReviews,
      resolveSyncPendingReviews,
    } as unknown as NodalStudioPlatform;

    render(
      <ConnectionFolderSettings
        platform={platform}
        status={baseStatus}
        offline={false}
        onStatus={onStatus}
        onDataSourcesChanged={onDataSourcesChanged}
      />,
    );

    expect(screen.getByText(/Auto-merged 3 safe updates/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Review Items (2)" }));

    await waitFor(() => expect(screen.getByText("Production")).toBeVisible());
    expect(screen.getByText("Prod Bastion")).toBeVisible();
    expect(screen.getByText(/SSH host, port, username, or auth changed/)).toBeVisible();

    // Change security item decision to "Trust & update" while conflict stays default "Keep both".
    fireEvent.click(screen.getByRole("button", { name: "Trust & update" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply Decisions" }));

    await waitFor(() => expect(resolveSyncPendingReviews).toHaveBeenCalledOnce());
    expect(resolveSyncPendingReviews).toHaveBeenCalledWith([
      { reviewId: "rev-conflict", decision: "keepBoth" },
      { reviewId: "rev-security", decision: "keepRemote" },
    ]);
    expect(onStatus).toHaveBeenCalledWith(resolvedStatus);
  });

  it("supports disconnecting sync and changing passphrase with 12-char enforcement", async () => {
    const disconnectedStatus: ConnectionFolderStatus = {
      ...baseStatus,
      folder: null,
      provider: null,
      library: null,
      pending: 0,
      pendingId: null,
      conflictCount: 0,
      securityCount: 0,
    };
    const disconnectConnectionFolder = vi.fn().mockResolvedValue(disconnectedStatus);
    const changeSyncPassphrase = vi.fn().mockResolvedValue(baseStatus);
    const onStatus = vi.fn();
    const platform = {
      disconnectConnectionFolder,
      changeSyncPassphrase,
    } as unknown as NodalStudioPlatform;

    render(
      <ConnectionFolderSettings
        platform={platform}
        status={baseStatus}
        offline={false}
        onStatus={onStatus}
        onDataSourcesChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Change Passphrase" }));
    fireEvent.change(screen.getByLabelText("Current passphrase"), { target: { value: "old-passphrase-123" } });
    fireEvent.change(screen.getByLabelText(/New passphrase/), { target: { value: "too-short" } });
    fireEvent.change(screen.getByLabelText("Confirm new passphrase"), { target: { value: "mismatch-pass" } });
    expect(screen.getByText("The two passphrases differ.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Change Passphrase" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/New passphrase/), { target: { value: "new-strong-passphrase-123" } });
    fireEvent.change(screen.getByLabelText("Confirm new passphrase"), { target: { value: "new-strong-passphrase-123" } });
    expect(screen.getByRole("button", { name: "Change Passphrase" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Change Passphrase" }));
    await waitFor(() =>
      expect(changeSyncPassphrase).toHaveBeenCalledWith("old-passphrase-123", "new-strong-passphrase-123"),
    );

    // Disconnect requires inline confirmation before removing local sync key.
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Sync" }));
    expect(disconnectConnectionFolder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Disconnect" }));
    await waitFor(() => expect(disconnectConnectionFolder).toHaveBeenCalledOnce());
    expect(onStatus).toHaveBeenCalledWith(disconnectedStatus);
  });

  it("keeps securityBoundary items fail-closed on Apply Default Strategy and hides Keep Both on deletes", async () => {
    const reviews: PendingSyncReviewItem[] = [
      {
        ...sampleReviews[0],
        reviewId: "rev-del-conflict",
        title: "Deleted Locally",
        localDeleted: true,
        remoteDeleted: false,
      },
      sampleReviews[1],
    ];
    const listSyncPendingReviews = vi.fn().mockResolvedValue(reviews);
    const resolveSyncPendingReviews = vi.fn().mockResolvedValue({ ...baseStatus, pending: 0 });
    const platform = {
      listSyncPendingReviews,
      resolveSyncPendingReviews,
    } as unknown as NodalStudioPlatform;

    render(
      <ConnectionFolderSettings
        platform={platform}
        status={baseStatus}
        offline={false}
        onStatus={vi.fn()}
        onDataSourcesChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Review Items (2)" }));
    await waitFor(() => expect(screen.getByText("Deleted Locally")).toBeVisible());

    // Keep Both must not be offered when an item is deleted locally or is a security boundary.
    expect(screen.queryByRole("button", { name: "Keep both (renamed copy)" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep deleted" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Restore remote" })).toBeVisible();

    // First manually trust the security item, then click "Apply Default Strategy to Conflicts":
    // security item MUST revert to fail-closed keepLocal!
    fireEvent.click(screen.getByRole("button", { name: "Trust & update" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply Default Strategy to Conflicts" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply Decisions" }));

    await waitFor(() => expect(resolveSyncPendingReviews).toHaveBeenCalledOnce());
    expect(resolveSyncPendingReviews).toHaveBeenCalledWith([
      { reviewId: "rev-del-conflict", decision: "keepLocal" },
      { reviewId: "rev-security", decision: "keepLocal" },
    ]);
  });

  it("disables key-management mutations and review when keyRotationRequired while keeping unlock & disconnect enabled", () => {
    const platform = {
      changeSyncPassphrase: vi.fn(),
      rotateSyncLibraryKey: vi.fn(),
      disconnectConnectionFolder: vi.fn(),
      unlockRotatedSyncLibrary: vi.fn(),
    } as unknown as NodalStudioPlatform;

    render(
      <ConnectionFolderSettings
        platform={platform}
        status={{ ...baseStatus, problem: "keyRotationRequired" }}
        offline={false}
        onStatus={vi.fn()}
        onDataSourcesChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByRole("button", { name: "Review Items (2)" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Change Passphrase" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Rotate Sync Key" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Disconnect Sync" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Unlock New Key" })).toBeDisabled();
  });
});
