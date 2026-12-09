import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../../i18n";
import type {
  HostTunnelRuntime,
  OpsCatalogSnapshot,
  OpsPlatform,
  OpsTag,
  SshConfigCandidate,
  SshHostProfile,
} from "../../../platform/ops";
import { OpsSidebarRegion } from "./OpsSidebarRegion";

const DEFAULT_TAGS: OpsTag[] = [
  { id: "tag-prod", name: "Prod", icon: "shield", color: "red" },
  { id: "tag-test", name: "Test", icon: "flask", color: "teal" },
  { id: "tag-dev", name: "Dev", icon: "code", color: "blue" },
];

const INITIAL_HOSTS: SshHostProfile[] = [
  {
    id: "host-prod",
    name: "Dragonfly Prod",
    host: "64.23.157.26",
    port: 22,
    username: "root",
    auth: "agent",
    privateKeyPath: null,
    proxyJumpHostId: null,
    proxyJumpRaw: null,
    tagIds: ["tag-prod"],
    pinned: true,
    autoConnectTunnels: false,
    autoReconnect: true,
    notifyOnStatusChange: true,
    tunnels: [
      {
        id: "rule-1",
        name: "Admin Web",
        kind: "local",
        enabled: true,
        bindHost: "127.0.0.1",
        bindPort: 6002,
        targetHost: "127.0.0.1",
        targetPort: 6001,
      },
      {
        id: "rule-2",
        name: "SOCKS5",
        kind: "dynamic",
        enabled: true,
        bindHost: "127.0.0.1",
        bindPort: 1080,
      },
    ],
    hasSavedSecret: false,
  },
  {
    id: "host-test",
    name: "QA Cluster",
    host: "100.100.15.20",
    port: 2222,
    username: "deploy",
    auth: "agent",
    privateKeyPath: null,
    proxyJumpHostId: null,
    proxyJumpRaw: null,
    tagIds: ["tag-test"],
    pinned: false,
    autoConnectTunnels: false,
    autoReconnect: true,
    notifyOnStatusChange: false,
    tunnels: [],
    hasSavedSecret: false,
  },
];

function createMockOpsApi(snapshot?: Partial<OpsCatalogSnapshot>) {
  let statusHandler: ((runtime: HostTunnelRuntime) => void) | undefined;
  const catalog: OpsCatalogSnapshot = {
    tags: snapshot?.tags ?? DEFAULT_TAGS,
    hosts: snapshot?.hosts ?? INITIAL_HOSTS,
    runtimes: snapshot?.runtimes ?? [],
  };

  const getCatalog = vi.fn<OpsPlatform["getCatalog"]>(() => Promise.resolve(catalog));
  const saveHost = vi.fn<OpsPlatform["saveHost"]>((input) => Promise.resolve(input.profile));
  const deleteHost = vi.fn<OpsPlatform["deleteHost"]>(() => Promise.resolve(true));
  const duplicateHost = vi.fn<OpsPlatform["duplicateHost"]>((id) => {
    const src = catalog.hosts.find((h) => h.id === id) ?? INITIAL_HOSTS[0];
    return Promise.resolve({ ...src, id: `${src.id}-copy`, name: `${src.name} Copy` });
  });
  const saveTag = vi.fn<OpsPlatform["saveTag"]>((tag) => Promise.resolve(tag));
  const deleteTag = vi.fn<OpsPlatform["deleteTag"]>(() => Promise.resolve(true));
  const scanSshConfig = vi.fn<OpsPlatform["scanSshConfig"]>(() =>
    Promise.resolve<SshConfigCandidate[]>([
      {
        alias: "work-mini",
        host: "100.100.15.99",
        port: 22,
        username: "admin",
        auth: "agent",
        privateKeyPath: null,
        proxyJumpRaw: null,
        tunnels: [
          {
            id: "imp-1",
            name: "Redis",
            kind: "local",
            enabled: true,
            bindHost: "127.0.0.1",
            bindPort: 16379,
            targetHost: "127.0.0.1",
            targetPort: 6379,
          },
        ],
      },
    ]),
  );
  const pickPrivateKey = vi.fn<OpsPlatform["pickPrivateKey"]>(() =>
    Promise.resolve("/Users/tester/.ssh/id_ed25519"),
  );
  const connectTunnel = vi.fn<OpsPlatform["connectTunnel"]>((hostId) => {
    const rt: HostTunnelRuntime = {
      hostId,
      state: "connected",
      activeRuleIds: ["rule-1", "rule-2"],
      connectedAt: Date.now(),
      lastError: null,
      recentLogs: ["Connected with 2 forwards"],
    };
    return Promise.resolve(rt);
  });
  const disconnectTunnel = vi.fn<OpsPlatform["disconnectTunnel"]>((hostId) => {
    statusHandler?.({
      hostId,
      state: "disconnected",
      activeRuleIds: [],
      connectedAt: null,
      lastError: null,
      recentLogs: [],
    });
    return Promise.resolve();
  });
  const disconnectAllTunnels = vi.fn<OpsPlatform["disconnectAllTunnels"]>(() => Promise.resolve());
  const getTunnelStatuses = vi.fn<OpsPlatform["getTunnelStatuses"]>(() => Promise.resolve([]));
  const buildSshCommand = vi.fn<OpsPlatform["buildSshCommand"]>(() =>
    Promise.resolve("ssh -N -L 127.0.0.1:6002:127.0.0.1:6001 root@64.23.157.26"),
  );
  const testHost = vi.fn<OpsPlatform["testHost"]>(() =>
    Promise.resolve({
      ok: true,
      latencyMs: 42,
      message: "SSH connection succeeded.",
      remoteInfo: "Linux x86_64",
    }),
  );
  const onTunnelStatus = vi.fn<OpsPlatform["onTunnelStatus"]>((cb) => {
    statusHandler = cb;
    return Promise.resolve(() => {
      statusHandler = undefined;
    });
  });

  const api: OpsPlatform = {
    getCatalog,
    saveHost,
    deleteHost,
    duplicateHost,
    saveTag,
    deleteTag,
    scanSshConfig,
    pickPrivateKey,
    connectTunnel,
    disconnectTunnel,
    disconnectAllTunnels,
    getTunnelStatuses,
    buildSshCommand,
    testHost,
    onTunnelStatus,
  };

  return {
    api,
    emitRuntime: (rt: HostTunnelRuntime) => statusHandler?.(rt),
    mocks: { saveHost, connectTunnel, disconnectTunnel, scanSshConfig, buildSshCommand, testHost },
  };
}

type OpenSshHandler = (target: {
  hostId: string;
  hostName: string;
  color:
    | "none"
    | "red"
    | "orange"
    | "yellow"
    | "green"
    | "teal"
    | "blue"
    | "purple"
    | "pink"
    | "gray";
  inSplit?: boolean;
}) => void;

function Harness({
  api,
  sandboxed = false,
  sshHostSessions,
  onOpenSshTerminal = vi.fn<OpenSshHandler>(),
  onNotify = vi.fn<(message: string) => void>(),
}: {
  api: OpsPlatform;
  sandboxed?: boolean;
  sshHostSessions?: Record<string, { running: number; spawning: number }>;
  onOpenSshTerminal?: OpenSshHandler;
  onNotify?: (message: string) => void;
}) {
  const i18n = useI18n("en");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  return (
    <I18nProvider value={i18n}>
      <div className="ds-surface">
        <OpsSidebarRegion
          api={api}
          sandboxed={sandboxed}
          sidebarId="test-ops-sidebar"
          sidebarOpen={sidebarOpen}
          setSidebarOpen={setSidebarOpen}
          sshHostSessions={sshHostSessions}
          onOpenSshTerminal={onOpenSshTerminal}
          onNotify={onNotify}
        />
      </div>
    </I18nProvider>
  );
}

afterEach(() => {
  cleanup();
});

describe("OpsSidebarRegion", () => {
  it("renders environment tag icons in the activity rail, filters by tag, and toggles sidebar collapse", async () => {
    const { api } = createMockOpsApi();
    render(<Harness api={api} />);

    expect(await screen.findByText("Dragonfly Prod")).toBeTruthy();
    expect(screen.getByText("QA Cluster")).toBeTruthy();

    // Environment tags appear as colored icon buttons with tooltips
    const prodRailBtn = screen.getByRole("button", { name: /Prod \(1\)/i });
    expect(prodRailBtn.getAttribute("data-color")).toBe("red");
    const testRailBtn = screen.getByRole("button", { name: /Test \(1\)/i });
    expect(testRailBtn.getAttribute("data-color")).toBe("teal");

    // Click Prod icon -> shows only Prod host
    fireEvent.click(prodRailBtn);
    expect(screen.getByText("Dragonfly Prod")).toBeTruthy();
    expect(screen.queryByText("QA Cluster")).toBeNull();

    // Click Prod icon again -> collapses sidebar
    fireEvent.click(prodRailBtn);
    expect(screen.queryByLabelText("SSH Hosts and Tunnels")).toBeNull();

    // Click Test icon -> re-opens sidebar filtered to Test
    fireEvent.click(testRailBtn);
    expect(screen.getByText("QA Cluster")).toBeTruthy();
    expect(screen.queryByText("Dragonfly Prod")).toBeNull();
  });

  it("launches SSH terminal inheriting environment tag color and toggles multi-tunnel forwarding", async () => {
    const { api, mocks } = createMockOpsApi();
    const onOpenSshTerminal = vi.fn<OpenSshHandler>();
    const onNotify = vi.fn<(message: string) => void>();
    render(<Harness api={api} onOpenSshTerminal={onOpenSshTerminal} onNotify={onNotify} />);

    expect(await screen.findByText("Dragonfly Prod")).toBeTruthy();

    // One-click SSH launch button inherits Prod red color
    fireEvent.click(screen.getByRole("button", { name: /Open SSH terminal for Dragonfly Prod/i }));
    expect(onOpenSshTerminal).toHaveBeenCalledWith({
      hostId: "host-prod",
      hostName: "Dragonfly Prod",
      color: "red",
      inSplit: false,
    });

    // Toggle tunnels on -> calls connectTunnel and updates active rail badge to 2
    fireEvent.click(screen.getByRole("button", { name: /Start tunnels for Dragonfly Prod/i }));
    await waitFor(() => expect(mocks.connectTunnel).toHaveBeenCalledWith("host-prod"));
    expect(await screen.findByRole("button", { name: /Active Tunnels \(2\)/i })).toBeTruthy();

    // Expand tunnel chips and click local endpoint to copy
    fireEvent.click(screen.getByRole("button", { name: /2\/2 active/i }));
    const localEndpointBtn = screen.getByRole("button", { name: /127\.0\.0\.1:6002/i });
    fireEvent.click(localEndpointBtn);
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("127.0.0.1:6002"));

    // Disconnect tunnel
    fireEvent.click(screen.getByRole("button", { name: /Stop tunnels for Dragonfly Prod/i }));
    await waitFor(() => expect(mocks.disconnectTunnel).toHaveBeenCalledWith("host-prod"));
  });

  it("creates a new SSH host with port forwarding rules via the editor modal", async () => {
    const { api, mocks } = createMockOpsApi();
    render(<Harness api={api} />);

    expect(await screen.findByText("Dragonfly Prod")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "New SSH Host" }));
    expect(screen.getByRole("heading", { name: "New SSH Host" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Display Name"), { target: { value: "Analytics Box" } });
    fireEvent.change(screen.getByLabelText("Host / IP"), { target: { value: "10.20.30.40" } });
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "ubuntu" } });

    // Test connection before saving
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await waitFor(() => expect(mocks.testHost).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/42 ms · Linux x86_64/i)).toBeTruthy();

    // Switch to Tunnels tab and add two local (-L) rules (auto-incrementing port) + one dynamic (-D) rule
    fireEvent.click(screen.getByRole("tab", { name: /Tunnels/i }));
    fireEvent.click(screen.getByRole("button", { name: /Local \(-L\)/i }));
    fireEvent.click(screen.getByRole("button", { name: /Local \(-L\)/i }));
    fireEvent.click(screen.getByRole("button", { name: /SOCKS5 \(-D\)/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(mocks.saveHost).toHaveBeenCalledTimes(1));
    const savedArg = mocks.saveHost.mock.calls[0]?.[0];
    expect(savedArg?.profile.name).toBe("Analytics Box");
    expect(savedArg?.profile.host).toBe("10.20.30.40");
    expect(savedArg?.profile.username).toBe("ubuntu");
    expect(savedArg?.profile.tunnels).toHaveLength(3);
    expect(savedArg?.profile.tunnels.map((r) => r.kind)).toEqual(["local", "local", "dynamic"]);
    expect(savedArg?.profile.tunnels[0]?.bindPort).toBe(6002);
    expect(savedArg?.profile.tunnels[1]?.bindPort).toBe(6003);
    expect(await screen.findByText("Analytics Box")).toBeTruthy();
  });

  it("shows active-tunnels empty state even when no SSH hosts exist yet", async () => {
    const { api } = createMockOpsApi({ hosts: [] });
    render(<Harness api={api} />);

    expect(await screen.findByText("No SSH hosts yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Active Tunnels \(0\)/i }));
    expect(await screen.findByText("No active tunnels")).toBeTruthy();
  });

  it("shows connected green status dot when an interactive SSH terminal session is running", async () => {
    const { api } = createMockOpsApi();
    render(
      <Harness
        api={api}
        sshHostSessions={{
          "host-test": { running: 1, spawning: 0 },
        }}
      />,
    );

    const qaHostName = await screen.findByText("QA Cluster");
    const qaCard = qaHostName.closest(".ops-host-card");
    expect(qaCard?.getAttribute("data-state")).toBe("connected");
    const dot = qaCard?.querySelector(".ops-host-status-dot");
    expect(dot?.getAttribute("data-state")).toBe("connected");

    // Active host is hoisted into the top Connected section without duplication
    const connectedSection = qaCard?.closest("section");
    expect(connectedSection?.getAttribute("aria-label")).toBe("Connected");
    expect(screen.getAllByText("QA Cluster")).toHaveLength(1);

    // Environment tag pill renders inline in the SSH subline
    const tagBadge = qaCard?.querySelector(".ops-host-env-tag");
    expect(tagBadge?.textContent).toBe("Test");
    expect(tagBadge?.getAttribute("data-color")).toBe("teal");

    // When filtering by that exact tag tab, the redundant tag pill is hidden
    fireEvent.click(screen.getByRole("button", { name: /Test \(1\)/i }));
    const filteredCard = screen.getByText("QA Cluster").closest(".ops-host-card");
    expect(filteredCard?.querySelector(".ops-host-env-tag")).toBeNull();
  });

  it("uses explicit SSH files and omits system SSH settings in the sandbox", async () => {
    const { api } = createMockOpsApi();
    render(<Harness api={api} sandboxed />);

    expect(await screen.findByText("Dragonfly Prod")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ops sidebar actions" }));
    expect(screen.queryByRole("menuitem", { name: /Import from/i })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "New SSH Host" }));
    expect(screen.getByRole("button", { name: "Choose known_hosts" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /agent/i })).toBeNull();
    expect(screen.queryByLabelText(/proxyjump/i)).toBeNull();
  });

  it("scans and imports hosts from ~/.ssh/config", async () => {
    const { api, mocks } = createMockOpsApi();
    const onNotify = vi.fn<(message: string) => void>();
    render(<Harness api={api} onNotify={onNotify} />);

    expect(await screen.findByText("Dragonfly Prod")).toBeTruthy();

    // Open sidebar more menu -> Import from ~/.ssh/config
    fireEvent.click(screen.getByRole("button", { name: "Ops sidebar actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import from ~\/\.ssh\/config/i }));

    await waitFor(() => expect(mocks.scanSshConfig).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("work-mini")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Import \(1\)/i }));
    await waitFor(() => expect(mocks.saveHost).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("work-mini")).toBeTruthy();
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("1"));
  });

  it("shows a legacy credential rebind indicator in the sidebar and inline notice in the editor modal", async () => {
    const legacyHost: SshHostProfile = {
      ...INITIAL_HOSTS[1],
      id: "host-legacy",
      name: "Legacy Bastion",
      auth: "privateKey",
      privateKeyPath: "~/.ssh/id_ed25519",
      hasSavedSecret: false,
      credentialNeedsRebind: true,
    };
    const { api, mocks } = createMockOpsApi({ hosts: [legacyHost] });
    render(<Harness api={api} />);

    expect(await screen.findByText("Legacy Bastion")).toBeTruthy();
    expect(screen.getByText("Re-enter credential")).toBeTruthy();
    const sidebarNotice = screen.getByRole("button", {
      name: /Saved credential needs re-confirmation after upgrade/i,
    });
    fireEvent.click(sidebarNotice);

    expect(await screen.findByRole("heading", { name: "Edit SSH Host" })).toBeTruthy();
    expect(
      screen.getByText(/saved key passphrase from an earlier version must be re-entered and saved/i),
    ).toBeTruthy();
    expect(screen.getByPlaceholderText("Re-enter credential to bind to this host")).toBeTruthy();

    // User can clear an unneeded legacy passphrase and save
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(mocks.saveHost).toHaveBeenCalledTimes(1));
    expect(mocks.saveHost.mock.calls[0]?.[0]).toMatchObject({
      clearSecret: true,
      profile: { id: "host-legacy" },
    });
  });

  it("collapses SSH Hosts into a bottom-docked bar in All Hosts view and expands back on click", async () => {
    const { api } = createMockOpsApi();
    render(
      <Harness
        api={api}
        sshHostSessions={{
          "host-prod": { running: 1, spawning: 0 },
        }}
      />,
    );

    expect(await screen.findByText("Dragonfly Prod")).toBeTruthy();
    expect(screen.getByText("QA Cluster")).toBeTruthy();

    // Initially expanded in-flow inside the host list
    const expandedToggle = screen.getByRole("button", { name: /SSH Hosts/i });
    expect(expandedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(expandedToggle.closest(".ops-sidebar-list")).toBeTruthy();
    expect(document.querySelector(".ops-saved-hosts-dock")).toBeNull();

    // Click SSH Hosts -> collapses regular SSH hosts and docks the row at the bottom
    fireEvent.click(expandedToggle);
    expect(screen.getByText("Dragonfly Prod")).toBeTruthy();
    expect(screen.queryByText("QA Cluster")).toBeNull();

    const dockedToggle = screen.getByRole("button", { name: /SSH Hosts/i });
    expect(dockedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(dockedToggle.closest(".ops-saved-hosts-dock")).toBeTruthy();
    expect(dockedToggle.closest(".ops-sidebar-list")).toBeNull();

    // Searching while collapsed temporarily reveals matching SSH hosts
    const searchInput = screen.getByPlaceholderText("Filter hosts, tags, or ports…");
    fireEvent.change(searchInput, { target: { value: "QA" } });
    expect(screen.getByText("QA Cluster")).toBeTruthy();
    expect(document.querySelector(".ops-saved-hosts-dock")).toBeNull();

    // Clearing search returns to the bottom-docked collapsed state
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(screen.queryByText("QA Cluster")).toBeNull();
    expect(document.querySelector(".ops-saved-hosts-dock")).toBeTruthy();

    // Click bottom-docked SSH Hosts -> expands back into the list
    fireEvent.click(screen.getByRole("button", { name: /SSH Hosts/i }));
    expect(screen.getByText("QA Cluster")).toBeTruthy();
    const reopenedToggle = screen.getByRole("button", { name: /SSH Hosts/i });
    expect(reopenedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(reopenedToggle.closest(".ops-sidebar-list")).toBeTruthy();
    expect(document.querySelector(".ops-saved-hosts-dock")).toBeNull();
  });

  it("allows collapsing SSH Hosts in All Hosts view even when no connected or pinned hosts exist", async () => {
    const onlyRegularHost: SshHostProfile = {
      ...INITIAL_HOSTS[1],
      id: "host-regular-only",
      name: "Standalone Box",
      pinned: false,
    };
    const { api } = createMockOpsApi({ hosts: [onlyRegularHost] });
    render(<Harness api={api} />);

    expect(await screen.findByText("Standalone Box")).toBeTruthy();

    const toggle = screen.getByRole("button", { name: /SSH Hosts/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(toggle);
    expect(screen.queryByText("Standalone Box")).toBeNull();
    expect(document.querySelector(".ops-saved-hosts-dock")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /SSH Hosts/i }));
    expect(screen.getByText("Standalone Box")).toBeTruthy();
    expect(document.querySelector(".ops-saved-hosts-dock")).toBeNull();
  });
});
