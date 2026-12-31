import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { createOpsStore } from "./ops-store";
import { OpsSidebarRegion } from "./OpsSidebarRegion";
import type { SshHostSession } from "../terminal-types";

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
    agentManagement: snapshot?.agentManagement,
    tags: snapshot?.tags ?? DEFAULT_TAGS,
    hosts: snapshot?.hosts ?? INITIAL_HOSTS,
    runtimes: snapshot?.runtimes ?? [],
  };
  const activeRules = new Map(catalog.runtimes.map((runtime) => [runtime.hostId, runtime.activeRuleIds]));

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
  const connectTunnel = vi.fn<OpsPlatform["connectTunnel"]>((hostId, ruleIds) => {
    const enabled = catalog.hosts.find((host) => host.id === hostId)?.tunnels.filter((rule) => rule.enabled) ?? [];
    const next = Array.from(new Set([...(activeRules.get(hostId) ?? []), ...(ruleIds ?? enabled.map((rule) => rule.id))]));
    activeRules.set(hostId, next);
    const rt: HostTunnelRuntime = {
      hostId,
      state: "connected",
      activeRuleIds: next,
      connectedAt: Date.now(),
      lastError: null,
      recentLogs: [],
    };
    return Promise.resolve(rt);
  });
  const disconnectTunnel = vi.fn<OpsPlatform["disconnectTunnel"]>((hostId) => {
    activeRules.delete(hostId);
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
    mocks: { saveHost, saveTag, connectTunnel, disconnectTunnel, scanSshConfig, buildSshCommand, testHost },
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
  sshHostSessions?: Record<string, SshHostSession[]>;
  onOpenSshTerminal?: OpenSshHandler;
  onNotify?: (message: string) => void;
}) {
  const i18n = useI18n("en");
  const [store] = useState(createOpsStore);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  return (
    <I18nProvider value={i18n}>
      <div className="ds-surface">
        <OpsSidebarRegion
          store={store}
          api={api}
          sandboxed={sandboxed}
          sidebarId="test-ops-sidebar"
          sidebarOpen={sidebarOpen}
          setSidebarOpen={setSidebarOpen}
          sshHostSessions={sshHostSessions}
          onOpenSshTerminal={onOpenSshTerminal}
          onSelectSshSession={vi.fn()}
          onCloseSshSession={vi.fn()}
          onRetrySshSession={vi.fn()}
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
  it("reveals restored routes in Active Tunnels and lets the user collapse them", async () => {
    const { api } = createMockOpsApi({
      runtimes: [{ hostId: "host-prod", state: "connected", activeRuleIds: ["rule-1"], recentLogs: [] }],
    });
    render(<Harness api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Active Tunnels (1)" }));
    expect(screen.getByText("Admin Web")).toBeVisible();
    const summary = screen.getByRole("button", { name: "1/2 active" });
    fireEvent.click(summary);
    expect(screen.queryByText("Admin Web")).toBeNull();
    fireEvent.click(summary);
    expect(screen.getByText("Admin Web")).toBeVisible();
  });

  const failedAgent: HostTunnelRuntime = {
    hostId: "host-prod", state: "error", activeRuleIds: [], revision: 7,
    recentLogs: ["debug1: agent contains no identities", "debug1: Offering public key: fixture"],
    lastError: "root@fixture: Permission denied (publickey,password,keyboard-interactive).",
    agentFailures: { "rule-1": "emptyWithRejectedKeys" },
  };

  it("explains the agent failure, requires a password, saves once and tracks the retry", async () => {
    const { api, mocks, emitRuntime } = createMockOpsApi({ runtimes: [failedAgent] });
    mocks.saveHost.mockImplementationOnce((input) => {
      emitRuntime({ ...failedAgent, revision: 8, agentFailures: {}, lastError: null,
        activeRuleIds: ["rule-1", "rule-2"], connectedRuleIds: ["rule-2"], state: "connected" });
      return Promise.resolve({ ...input.profile, hasSavedSecret: true });
    });
    render(<Harness api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: /SSH Agent has no keys/ }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("alert")).toHaveTextContent("Admin Web");
    expect(dialog.getByRole("alert")).toHaveTextContent("rejected the public keys");
    fireEvent.click(dialog.getByRole("button", { name: "Use Password" }));
    expect(dialog.getByLabelText("Authentication")).toHaveValue("password");
    fireEvent.click(dialog.getByRole("button", { name: "Save and Retry" }));
    expect(dialog.getByRole("alert")).toHaveTextContent("Enter the login password");
    expect(mocks.saveHost).not.toHaveBeenCalled();
    fireEvent.change(dialog.getByLabelText("Password"), { target: { value: "fixture-only" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save and Retry" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Status & Logs" })).toHaveAttribute("aria-selected", "true"));
    expect(mocks.saveHost).toHaveBeenCalledOnce();
    expect(mocks.saveHost.mock.calls[0][0]).toMatchObject({
      profile: { id: "host-prod", auth: "password", privateKeyPath: null },
      secret: "fixture-only", retryAgentRevision: 7,
    });
    expect(mocks.connectTunnel).not.toHaveBeenCalled();
    expect(within(screen.getByRole("dialog")).getByRole("status")).toHaveTextContent("Connecting");
    act(() => emitRuntime({ ...failedAgent, revision: 9, agentFailures: {}, lastError: null,
      activeRuleIds: ["rule-1", "rule-2"], connectedRuleIds: ["rule-1", "rule-2"], state: "connected" }));
    expect(within(screen.getByRole("dialog")).getByRole("status")).toHaveTextContent("1 of 1");
    expect(screen.queryByText(/SSH Agent has no keys/)).toBeNull();
    expect(screen.queryByDisplayValue("fixture-only")).toBeNull();
  });

  it("switches to a private key without reusing a typed password and separates saved from retry failure", async () => {
    const { api, mocks } = createMockOpsApi({ runtimes: [{
      ...failedAgent, state: "connected", activeRuleIds: ["rule-2"], lastError: null,
      agentFailures: { "rule-1": "signingFailed" },
    }] });
    mocks.saveHost.mockImplementationOnce((input) => Promise.resolve({ ...input.profile, retryError: "retryOffline" }));
    render(<Harness api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: /Key signing failed/ }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Use Private Key" }));
    fireEvent.click(dialog.getByRole("button", { name: "Save and Retry" }));
    expect(dialog.getByRole("alert")).toHaveTextContent("Select a private key");
    expect(mocks.saveHost).not.toHaveBeenCalled();
    fireEvent.change(dialog.getByLabelText("Authentication"), { target: { value: "password" } });
    fireEvent.change(dialog.getByLabelText("Password"), { target: { value: "must-not-cross" } });
    fireEvent.change(dialog.getByLabelText("Authentication"), { target: { value: "privateKey" } });
    expect(dialog.getByLabelText("Key Passphrase (Optional)")).toHaveValue("");
    fireEvent.click(dialog.getByRole("button", { name: "Choose…" }));
    await dialog.findByDisplayValue("/Users/tester/.ssh/id_ed25519");
    fireEvent.click(dialog.getByRole("button", { name: "Save and Retry" }));
    expect(await screen.findByText(/Authentication saved. Turn off offline mode/)).toBeVisible();
    expect(mocks.saveHost).toHaveBeenCalledOnce();
    expect(mocks.saveHost.mock.calls[0][0]).toMatchObject({
      profile: { auth: "privateKey", privateKeyPath: "/Users/tester/.ssh/id_ed25519" },
      secret: undefined, retryAgentRevision: 7,
    });
    expect(mocks.disconnectTunnel).not.toHaveBeenCalled();
  });

  it("keeps the form after a failed save and does not retry after the destination changes", async () => {
    const { api, mocks } = createMockOpsApi({ runtimes: [failedAgent] });
    mocks.saveHost.mockRejectedValueOnce("Keychain unavailable");
    render(<Harness api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: /SSH Agent has no keys/ }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Use Password" }));
    fireEvent.change(dialog.getByLabelText("Password"), { target: { value: "fixture-only" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save and Retry" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("Keychain unavailable");
    expect(dialog.getByLabelText("Password")).toHaveValue("fixture-only");
    fireEvent.change(dialog.getByLabelText("Host / IP"), { target: { value: "example.test" } });
    expect(dialog.queryByRole("button", { name: "Save and Retry" })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(mocks.saveHost.mock.calls[1][0].retryAgentRevision).toBeUndefined();
    expect(mocks.connectTunnel).not.toHaveBeenCalled();
  });

  it("loads SSH Agent only on request and removes one fingerprint after native confirmation", async () => {
    const { api, mocks } = createMockOpsApi({ agentManagement: true });
    const key = { algorithm: "ED25519", bits: 256, fingerprint: "SHA256:" + "B".repeat(43) };
    const list = vi.fn().mockResolvedValue([key]);
    const remove = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    api.agent = { list, add: vi.fn(), remove };
    render(<Harness api={api} />);
    const open = await screen.findByRole("button", { name: "SSH Key Manager" });
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(open);
    expect(await screen.findByText(key.fingerprint)).toBeTruthy();
    expect(mocks.testHost).not.toHaveBeenCalled();
    const button = screen.getByRole("button", { name: /Remove SHA256/ });
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(remove).toHaveBeenCalledWith(key.fingerprint, false);
    expect(list).toHaveBeenCalledOnce();
    list.mockResolvedValue([]);
    fireEvent.click(button);
    expect(await screen.findByText("No keys loaded in this agent.")).toBeTruthy();
    expect(mocks.saveHost).not.toHaveBeenCalled();
  });

  it("clears the passphrase on cancellation and retries a failed agent read without showing raw output", async () => {
    const { api } = createMockOpsApi({ agentManagement: true });
    const list = vi.fn().mockRejectedValueOnce("private diagnostic text").mockResolvedValue([]);
    const add = vi.fn().mockResolvedValue(false);
    api.agent = { list, add, remove: vi.fn() };
    render(<Harness api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "SSH Key Manager" }));
    expect(await screen.findByText(/Could not complete the operation/)).toBeTruthy();
    expect(screen.queryByText("private diagnostic text")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh keys" }));
    await screen.findByText("No keys loaded in this agent.");
    fireEvent.click(screen.getByRole("button", { name: "Add key" }));
    const phrase = screen.getByLabelText("Key Passphrase (Optional)");
    expect(phrase).toHaveAttribute("type", "password");
    fireEvent.change(phrase, { target: { value: "temporary" } });
    fireEvent.click(screen.getByRole("button", { name: /Choose private key/ }));
    expect(add).toHaveBeenCalledWith(3600, "temporary");
    expect(phrase).toHaveValue("");
    await waitFor(() => expect(phrase).toBeEnabled());
  });

  it("distinguishes a live tunnel from a new host test and explains a failed public key login", async () => {
    const { api, mocks } = createMockOpsApi({ agentManagement: true, runtimes: [{
      hostId: "host-prod", state: "connected", activeRuleIds: ["rule-1"], recentLogs: [],
      authenticatedKeys: ["SHA256:live"],
    }] });
    api.agent = { list: vi.fn().mockResolvedValue([]), add: vi.fn(), remove: vi.fn() };
    mocks.testHost.mockResolvedValueOnce({ ok: true, latencyMs: 42, message: "ok", authenticatedKey: "SHA256:new" })
      .mockResolvedValueOnce({ ok: false, latencyMs: 23, message: "Permission denied (publickey)." });
    render(<Harness api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "SSH Key Manager" }));
    fireEvent.click(screen.getByRole("tab", { name: /Host authentication/ }));
    expect(await screen.findByText("SHA256:live")).toBeTruthy();
    const test = screen.getByRole("button", { name: "Test connection to Dragonfly Prod" });
    fireEvent.click(test);
    expect(await screen.findByText("SHA256:new")).toBeTruthy();
    fireEvent.click(test);
    expect(await screen.findByText(/compare the loaded fingerprints/)).toBeTruthy();
    expect(screen.queryByText("SHA256:new")).toBeNull();
    expect(screen.getByText("SHA256:live")).toBeTruthy();
    expect(mocks.connectTunnel).not.toHaveBeenCalled();
  });

  it("filters keys and hosts independently and retains host test results across searches and tabs", async () => {
    const { api, mocks } = createMockOpsApi({ agentManagement: true });
    const keys = Array.from({ length: 20 }, (_, i) => ({ algorithm: "ED25519", bits: 256, fingerprint: "SHA256:demo-" + i }));
    const add = vi.fn();
    api.agent = { list: vi.fn().mockResolvedValue(keys), add, remove: vi.fn() };
    mocks.testHost.mockResolvedValue({ ok: true, latencyMs: 11, message: "ok", authenticatedKey: "SHA256:test" });
    render(<Harness api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "SSH Key Manager" }));
    const dialog = within(screen.getByRole("dialog", { name: "SSH Key Manager" }));
    const search = await dialog.findByRole("searchbox");
    fireEvent.change(search, { target: { value: "demo-19" } });
    expect(dialog.getAllByRole("button", { name: /Remove SHA256/ })).toHaveLength(1);
    fireEvent.keyDown(dialog.getByRole("tab", { name: /System SSH Agent/ }), { key: "ArrowRight" });
    expect(dialog.getByRole("tab", { name: /Host authentication/ })).toHaveFocus();
    const hosts = dialog.getByRole("searchbox");
    fireEvent.change(hosts, { target: { value: "DEPLOY" } });
    expect(dialog.queryByText("Dragonfly Prod")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Test connection to QA Cluster" }));
    await dialog.findByText("SHA256:test");
    fireEvent.change(hosts, { target: { value: "missing" } });
    expect(dialog.getByText(/No matches/)).toBeVisible();
    fireEvent.keyDown(hosts, { key: "Escape" });
    expect(dialog.getByText("SHA256:test")).toBeVisible();
    fireEvent.click(dialog.getByRole("tab", { name: /System SSH Agent/ }));
    expect(search).toHaveValue("demo-19");
    fireEvent.click(dialog.getByRole("button", { name: "Add key" }));
    fireEvent.change(dialog.getByLabelText("Key Passphrase (Optional)"), { target: { value: "temporary" } });
    fireEvent.click(dialog.getByRole("tab", { name: /Host authentication/ }));
    expect(dialog.getByText("SHA256:test")).toBeVisible();
    expect(dialog.getByRole("button", { name: "Test connection to QA Cluster" })).toBeEnabled();
    fireEvent.click(dialog.getByRole("tab", { name: /System SSH Agent/ }));
    fireEvent.click(dialog.getByRole("button", { name: "Add key" }));
    expect(dialog.getByLabelText("Key Passphrase (Optional)")).toHaveValue("");
    expect(add).not.toHaveBeenCalled();
    expect(mocks.testHost).toHaveBeenCalledOnce();
  });

  it("invalidates previous agent tests after a key is removed but keeps live tunnel fingerprints", async () => {
    const { api, mocks } = createMockOpsApi({ agentManagement: true, runtimes: [{
      hostId: "host-prod", state: "connected", activeRuleIds: ["rule-1"], recentLogs: [],
      authenticatedKeys: ["SHA256:tunnel"],
    }] });
    const key = { algorithm: "ED25519", bits: 256, fingerprint: "SHA256:removed" };
    api.agent = { list: vi.fn().mockResolvedValueOnce([key]).mockResolvedValue([]), add: vi.fn(), remove: vi.fn().mockResolvedValue(true) };
    mocks.testHost.mockResolvedValue({ ok: true, latencyMs: 3, message: "ok", authenticatedKey: key.fingerprint });
    render(<Harness api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "SSH Key Manager" }));
    const dialog = within(screen.getByRole("dialog", { name: "SSH Key Manager" }));
    const remove = await dialog.findByRole("button", { name: /Remove SHA256/ });
    const hosts = dialog.getByRole("tab", { name: /Host authentication/ });
    fireEvent.click(hosts);
    fireEvent.click(dialog.getByRole("button", { name: "Test connection to Dragonfly Prod" }));
    await dialog.findByText("Key used in test");
    fireEvent.click(dialog.getByRole("tab", { name: /System SSH Agent/ }));
    fireEvent.click(remove);
    await dialog.findByText("No keys loaded in this agent.");
    fireEvent.click(hosts);
    expect(dialog.queryByText(key.fingerprint)).toBeNull();
    expect(dialog.getByText("SHA256:tunnel")).toBeVisible();
  });

  it("keeps agent management out of sandboxed builds", async () => {
    const { api } = createMockOpsApi({ agentManagement: true });
    api.agent = { list: vi.fn(), add: vi.fn(), remove: vi.fn() };
    render(<Harness api={api} sandboxed />);
    await screen.findByText("Dragonfly Prod");
    expect(screen.queryByRole("button", { name: "SSH Key Manager" })).toBeNull();
  });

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

  it("launches SSH from the host row and starts only the selected tunnels", async () => {
    const { api, mocks } = createMockOpsApi();
    const onOpenSshTerminal = vi.fn<OpenSshHandler>();
    const onNotify = vi.fn<(message: string) => void>();
    render(<Harness api={api} onOpenSshTerminal={onOpenSshTerminal} onNotify={onNotify} />);

    expect(await screen.findByText("Dragonfly Prod")).toBeTruthy();

    // One-click SSH launch button inherits Prod red color
    const newSession = screen.getByRole("button", { name: /New SSH session for Dragonfly Prod/i });
    expect(newSession.closest(".ops-host-row")).toContainElement(screen.getByText("Dragonfly Prod"));
    expect(newSession).toHaveAttribute("title", "New Session");
    expect(screen.queryByText("Sessions")).toBeNull();
    fireEvent.click(newSession);
    expect(onOpenSshTerminal).toHaveBeenCalledWith({
      hostId: "host-prod",
      hostName: "Dragonfly Prod",
      color: "red",
      inSplit: false,
    });

    expect(screen.queryByRole("button", { name: /Start tunnels for Dragonfly Prod/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "2 tunnels" }));
    const admin = screen.getByRole("checkbox", { name: "Select tunnel Admin Web" });
    const adminRoute = "127.0.0.1:6002 → 127.0.0.1:6001";
    const route = screen.getByText(adminRoute);
    expect(admin).not.toBeChecked();
    fireEvent.click(screen.getByText("Admin Web"));
    expect(admin).toBeChecked();
    expect(screen.queryByRole("button", { name: "Start tunnel SOCKS5" })).toBeNull();
    fireEvent.click(route, { ctrlKey: true });
    const rightClick = new MouseEvent("auxclick", { button: 2, bubbles: true, cancelable: true });
    expect(fireEvent(route, rightClick)).toBe(false);
    expect(admin).toBeChecked();
    fireEvent.click(route);
    expect(admin).not.toBeChecked();
    expect(screen.queryByRole("button", { name: /Start tunnels for Dragonfly Prod/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Start tunnel SOCKS5" })).toBeInTheDocument();
    fireEvent.click(route);
    expect(admin).toBeChecked();
    expect(mocks.connectTunnel).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select tunnel SOCKS5" }));
    fireEvent.click(screen.getByRole("button", { name: /Start tunnels for Dragonfly Prod/i }));
    await waitFor(() => expect(mocks.connectTunnel).toHaveBeenCalledWith("host-prod", ["rule-1", "rule-2"]));
    expect(await screen.findByRole("button", { name: /Active Tunnels \(2\)/i })).toBeTruthy();
    expect(mocks.saveHost).not.toHaveBeenCalled();

    const runningTunnel = screen.getByRole("listitem", { name: "Admin Web" });
    fireEvent.click(screen.getByText(adminRoute));
    expect(screen.getByRole("checkbox", { name: "Select tunnel Admin Web" })).toBeDisabled();
    expect(onNotify).not.toHaveBeenCalled();
    fireEvent.contextMenu(screen.getByText(adminRoute), { clientX: 12, clientY: 24 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Local Address" }));
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("127.0.0.1:6002"));
    expect(runningTunnel).toHaveFocus();
    fireEvent.keyDown(runningTunnel, { key: "F10", shiftKey: true });
    const copyAddress = screen.getByRole("menuitem", { name: "Copy Local Address" });
    expect(copyAddress).toHaveFocus();
    fireEvent.keyDown(copyAddress, { key: "Escape" });
    expect(runningTunnel).toHaveFocus();

    // Disconnect tunnel
    fireEvent.click(screen.getByRole("button", { name: /Stop tunnels for Dragonfly Prod/i }));
    await waitFor(() => expect(mocks.disconnectTunnel).toHaveBeenCalledWith("host-prod"));
  });

  it("inspects the selected SSH process on demand and clears details on reconnect", async () => {
    const fingerprint = "SHA256:test1234567890abcdefghijklmnopqrstuvwxyz123456";
    const runtime: HostTunnelRuntime = {
      hostId: "host-prod", state: "connected", activeRuleIds: ["rule-1", "rule-2"], recentLogs: [],
      sessions: [
        { id: "first", ruleIds: ["rule-2"], state: "connected", authenticatedKey: "SHA256:other" },
        { id: "second", ruleIds: ["rule-1"], state: "connected", authenticatedKey: fingerprint },
      ],
    };
    const { api, mocks, emitRuntime } = createMockOpsApi({ runtimes: [runtime] });
    const probe = vi.fn<NonNullable<OpsPlatform["probeTunnel"]>>().mockResolvedValue("silent");
    const logs = vi.fn<NonNullable<OpsPlatform["tunnelLogs"]>>().mockResolvedValue(["OpenSSH test log"]);
    api.probeTunnel = probe;
    api.tunnelLogs = logs;
    render(<Harness api={api} />);
    const group = await screen.findByRole("button", { name: "2/2 active" });
    if (group.getAttribute("aria-expanded") !== "true") fireEvent.click(group);
    const trigger = screen.getByRole("button", { name: "Tunnel details for Admin Web" });
    fireEvent.mouseEnter(trigger);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Click for details");
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    expect(dialog).not.toHaveTextContent(fingerprint);
    const key = within(dialog).getByRole("button", { name: /SHA256:test/ });
    fireEvent.click(key);
    expect(dialog).toHaveTextContent(fingerprint);
    fireEvent.click(key);
    expect(dialog).not.toHaveTextContent(fingerprint);
    expect(dialog).not.toHaveTextContent("SHA256:other");
    expect(probe).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByText("Test connection"));
    expect(probe).toHaveBeenCalledWith("host-prod", "second", "rule-1", false);
    const result = await within(dialog).findByText(/Local port accepted/);
    const checkedAt = result.querySelector("time")?.textContent;
    expect(checkedAt).toBeTruthy();
    fireEvent.click(within(dialog).getByText("SSH logs"));
    expect(await within(dialog).findByText("OpenSSH test log")).toBeTruthy();
    expect(logs).toHaveBeenCalledWith("host-prod", "second");
    fireEvent.click(within(dialog).getByText("Copy Tunnel Command"));
    expect(mocks.buildSshCommand).toHaveBeenCalledWith("host-prod", true, "rule-1");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    const reopened = screen.getByRole("dialog");
    const cached = within(reopened).getByText(/Local port accepted/);
    expect(cached.querySelector("time")?.textContent).toBe(checkedAt);
    expect(cached).toHaveTextContent("TCP");
    expect(probe).toHaveBeenCalledTimes(1);
    emitRuntime({ ...runtime, sessions: [{ id: "next", ruleIds: ["rule-1", "rule-2"], state: "connected" }] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Tunnel details for Admin Web" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Target untested");
    expect(screen.queryByText(/Local port accepted/)).toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("keeps a pending check across closing and reopening, scoped to one rule in a shared SSH connection", async () => {
    const { api } = createMockOpsApi({ runtimes: [{
      hostId: "host-prod", state: "connected", activeRuleIds: ["rule-1", "rule-2"], recentLogs: [],
      sessions: [{ id: "shared", ruleIds: ["rule-1", "rule-2"], state: "connected" }],
    }] });
    let finish!: () => void;
    const probe = vi.fn<NonNullable<OpsPlatform["probeTunnel"]>>(() =>
      new Promise((resolve) => { finish = () => resolve("tlsVerified"); }));
    api.probeTunnel = probe;
    render(<Harness api={api} />);
    const group = await screen.findByRole("button", { name: "2/2 active" });
    if (group.getAttribute("aria-expanded") !== "true") fireEvent.click(group);
    const open = () => fireEvent.click(screen.getByRole("button", { name: "Tunnel details for Admin Web" }));
    open();
    fireEvent.click(screen.getByRole("checkbox", { name: "Verify TLS" }));
    fireEvent.click(screen.getByText("Test connection"));
    fireEvent.keyDown(document, { key: "Escape" });
    open();
    expect(screen.getByRole("button", { name: "Testing…" })).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(group);
    finish();
    fireEvent.click(group);
    fireEvent.click(screen.getByRole("button", { name: "Tunnel details for SOCKS5" }));
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/certificate verified/);
    fireEvent.keyDown(document, { key: "Escape" });
    open();
    expect(await screen.findByText(/certificate verified/)).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Verify TLS" })).toBeChecked();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith("host-prod", "shared", "rule-1", true);
  });

  it("shows a transient busy notice without TCP label and preserves the previous result on reopen", async () => {
    const { api } = createMockOpsApi({ runtimes: [{
      hostId: "host-prod", state: "connected", activeRuleIds: ["rule-1", "rule-2"], recentLogs: [],
      sessions: [{ id: "shared", ruleIds: ["rule-1", "rule-2"], state: "connected" }],
    }] });
    const probe = vi.fn<NonNullable<OpsPlatform["probeTunnel"]>>()
      .mockResolvedValueOnce("silent")
      .mockRejectedValueOnce("busy")
      .mockRejectedValueOnce("offline");
    api.probeTunnel = probe;
    render(<Harness api={api} />);
    const group = await screen.findByRole("button", { name: "2/2 active" });
    if (group.getAttribute("aria-expanded") !== "true") fireEvent.click(group);
    const open = () => fireEvent.click(screen.getByRole("button", { name: "Tunnel details for Admin Web" }));

    open();
    fireEvent.click(screen.getByText("Test connection"));
    expect(await screen.findByText(/Local port accepted/)).toHaveTextContent("TCP");

    // Second check gets rejected as busy: shown transiently without TCP, not persisted.
    fireEvent.click(screen.getByText("Test connection"));
    const busyStatus = await screen.findByText(/already being tested/);
    expect(busyStatus).not.toHaveTextContent("TCP");
    fireEvent.keyDown(document, { key: "Escape" });

    // Reopening restores the valid previous check instead of stale busy text.
    open();
    expect(screen.getByText(/Local port accepted/)).toHaveTextContent("TCP");
    expect(screen.queryByText(/already being tested/)).toBeNull();

    // Real failure (offline) replaces the previous check without adding a TCP label.
    fireEvent.click(screen.getByText("Test connection"));
    const offlineStatus = await screen.findByText(/unavailable in offline mode/);
    expect(offlineStatus).not.toHaveTextContent("TCP");
  });

  it("starts a single tunnel from its row and keeps other forwards running", async () => {
    const { api, mocks } = createMockOpsApi();
    render(<Harness api={api} />);

    fireEvent.click(await screen.findByRole("button", { name: "2 tunnels" }));
    const quickStart = screen.getByRole("button", { name: "Start tunnel Admin Web" });
    expect(quickStart).toHaveClass("ops-tunnel-quick-start");
    fireEvent.click(quickStart);

    expect(await screen.findByRole("button", { name: "1/2 active" })).toBeTruthy();
    expect(mocks.connectTunnel).toHaveBeenNthCalledWith(1, "host-prod", ["rule-1"]);
    expect(screen.queryByRole("button", { name: "Start tunnel Admin Web" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start tunnel SOCKS5" }));

    expect(await screen.findByRole("button", { name: "2/2 active" })).toBeTruthy();
    expect(mocks.connectTunnel).toHaveBeenNthCalledWith(2, "host-prod", ["rule-2"]);
    expect(mocks.disconnectTunnel).not.toHaveBeenCalled();
    expect(mocks.saveHost).not.toHaveBeenCalled();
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

  it("keeps wrapped tunnel fields single-line when editing and saving", async () => {
    const { api, mocks } = createMockOpsApi();
    render(<Harness api={api} />);
    await screen.findByText("Dragonfly Prod");
    fireEvent.click(screen.getByRole("button", { name: "New SSH Host" }));
    fireEvent.change(screen.getByLabelText("Display Name"), { target: { value: "Tunnel test" } });
    fireEvent.change(screen.getByLabelText("Host / IP"), { target: { value: "example.org" } });
    fireEvent.click(screen.getByRole("tab", { name: /Tunnels/ }));
    fireEvent.click(screen.getByRole("button", { name: /Local \(-L\)/ }));
    const target = screen.getByRole("textbox", { name: "Target host" });
    const host = "production-cluster.abcdefghijk.example.org";
    target.focus();
    fireEvent.change(target, { target: { value: "production-cluster.\r\nabcdefghijk.example.org" } });
    expect(target).toHaveFocus();
    expect(target).toHaveValue(host);
    expect(target).toHaveAttribute("title", host);
    expect(fireEvent.keyDown(target, { key: "Enter" })).toBe(false);
    expect(fireEvent.keyDown(target, { key: "Enter", isComposing: true })).toBe(true);
    expect(mocks.saveHost).not.toHaveBeenCalled();
    const label = screen.getByPlaceholderText("Label (e.g. Postgres)");
    label.focus();
    fireEvent.change(label, { target: { value: "Test\n HTTPS" } });
    fireEvent.change(screen.getByLabelText("Bind host"), { target: { value: "127.0.\n0.1" } });
    expect(screen.getByRole("spinbutton", { name: "Target port" })).toHaveValue(6002);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.saveHost).toHaveBeenCalledOnce());
    expect(mocks.saveHost.mock.calls[0][0].profile.tunnels[0]).toMatchObject({
      name: "Test HTTPS", bindHost: "127.0.0.1", targetHost: host, targetPort: 6002,
    });
  });

  it("shows connected green status dot when an interactive SSH terminal confirms login", async () => {
    const { api } = createMockOpsApi();
    render(
      <Harness
        api={api}
        sshHostSessions={{
          "host-test": [{ tabId: "tab-qa", paneId: "pane-qa", title: "QA shell", status: "running", connectionState: "active", active: true, inSplit: false }],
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
          "host-prod": [{ tabId: "tab-prod", paneId: "pane-prod", title: "Prod shell", status: "running", active: true, inSplit: false }],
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

  it("offers Home, Work, Office, Laptop, and Compute tag icons in the tag editor modal", async () => {
    const { api, mocks } = createMockOpsApi();
    render(<Harness api={api} />);

    expect(await screen.findByText("Dragonfly Prod")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ops sidebar actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "New Environment Tag" }));

    const iconGroup = screen.getByRole("radiogroup", { name: "Icon" });
    expect(within(iconGroup).getAllByRole("radio")).toHaveLength(15);
    for (const label of ["Home", "Work", "Office", "Laptop", "Compute"]) {
      expect(within(iconGroup).getByRole("radio", { name: label })).toBeVisible();
    }

    fireEvent.change(screen.getByRole("textbox", { name: "Tag Name" }), { target: { value: "Home Lab" } });
    fireEvent.click(within(iconGroup).getByRole("radio", { name: "Home" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(mocks.saveTag).toHaveBeenCalledWith(expect.objectContaining({ name: "Home Lab", icon: "home" })),
    );
  });
});
