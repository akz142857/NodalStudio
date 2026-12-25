import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import type {
  ExternalMcpAuditEntry,
  ExternalMcpClientConfig,
  ExternalMcpPlatform,
  ExternalMcpProfileSummary,
  ExternalMcpStatus,
} from "../../platform/external-mcp";
import type { DataSourceProfile, NodalStudioPlatform, RuntimeInfo } from "../../platform/types";
import { ExternalMcpSettings, type ExternalMcpSettingsProps } from "./ExternalMcpSettings";

const SECRET_TOKEN = "ns_mcp_secret_test_value_123";
const ROTATED_SECRET_TOKEN = "ns_mcp_secret_rotated_value_456";

function Harness(props: ExternalMcpSettingsProps) {
  const i18n = useI18n("en");
  return (
    <I18nProvider value={i18n}>
      <ExternalMcpSettings {...props} />
    </I18nProvider>
  );
}

const sampleSources: DataSourceProfile[] = [
  {
    id: "src-orders",
    displayName: "Orders DB",
    host: "127.0.0.1",
    port: 5432,
    database: "orders",
    username: "reader",
    databaseType: "postgreSql",
    sslMode: "prefer",
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
  },
];

function createProfile(overrides: Partial<ExternalMcpProfileSummary> = {}): ExternalMcpProfileSummary {
  return {
    id: "prof-1",
    name: "Orders Backend",
    sourceId: "src-orders",
    projectId: "proj-api",
    contextScope: "domain",
    allowFullSchema: false,
    selectedTableKeys: ["public.orders"],
    includeComments: true,
    includeConfirmedSemantics: true,
    allowLocalAdaptation: false,
    enabled: true,
    tokenConfigured: true,
    tokenRotatedAt: "2026-10-20T12:00:00Z",
    createdAt: "2026-10-20T12:00:00Z",
    updatedAt: "2026-10-20T12:00:00Z",
    ...overrides,
  };
}

function createStatus(overrides: Partial<ExternalMcpStatus> = {}): ExternalMcpStatus {
  return {
    supported: true,
    unsupportedReason: null,
    enabled: false,
    paused: false,
    running: false,
    configuredPort: 19847,
    boundPort: null,
    blockedByPolicy: false,
    blockedReason: null,
    activeProfileCount: 0,
    lastError: null,
    ...overrides,
  };
}

function createAuditEntry(overrides: Partial<ExternalMcpAuditEntry> = {}): ExternalMcpAuditEntry {
  return {
    id: "audit-1",
    profileId: "prof-1",
    toolName: "get_schema_context",
    tableCount: 4,
    status: "ok",
    createdAt: "2026-10-21T08:30:00Z",
    ...overrides,
  };
}

function assertNoSecretInDom(container: HTMLElement, secret: string) {
  expect(container.innerHTML).not.toContain(secret);
  for (const element of container.querySelectorAll("*")) {
    for (const attr of Array.from(element.attributes)) {
      expect(attr.value, `attribute ${attr.name} leaked secret`).not.toContain(secret);
    }
  }
}

function createMockExternalMcp(initial?: {
  status?: ExternalMcpStatus;
  profiles?: ExternalMcpProfileSummary[];
  audit?: ExternalMcpAuditEntry[];
  secret?: string;
}) {
  let currentStatus = initial?.status ?? createStatus();
  let currentProfiles = [...(initial?.profiles ?? [])];
  let currentAudit = [...(initial?.audit ?? [])];
  let currentSecret = initial?.secret ?? SECRET_TOKEN;

  const getStatus = vi.fn<ExternalMcpPlatform["getStatus"]>(() =>
    Promise.resolve({ ...currentStatus }),
  );
  const setConfig = vi.fn<ExternalMcpPlatform["setConfig"]>(({ enabled: requested, port }) => {
    const enabled = requested ?? currentStatus.enabled;
    currentStatus = {
      ...currentStatus,
      enabled,
      configuredPort: port,
      running: enabled && !currentStatus.paused && !currentStatus.blockedByPolicy,
      boundPort: enabled && !currentStatus.paused ? port : null,
    };
    return Promise.resolve({ ...currentStatus });
  });
  const setPaused = vi.fn<ExternalMcpPlatform["setPaused"]>(({ paused }) => {
    currentStatus = {
      ...currentStatus,
      paused,
      running: currentStatus.enabled && !paused && !currentStatus.blockedByPolicy,
      boundPort: currentStatus.enabled && !paused ? currentStatus.configuredPort : null,
    };
    return Promise.resolve({ ...currentStatus });
  });
  const listProfiles = vi.fn<ExternalMcpPlatform["listProfiles"]>(() =>
    Promise.resolve([...currentProfiles]),
  );
  const saveProfile = vi.fn<ExternalMcpPlatform["saveProfile"]>((input) => {
    const existingIndex = input.id ? currentProfiles.findIndex((p) => p.id === input.id) : -1;
    const saved: ExternalMcpProfileSummary = {
      id: input.id ?? `prof-${currentProfiles.length + 1}`,
      name: input.name,
      sourceId: input.sourceId,
      projectId: input.projectId ?? null,
      contextScope: input.contextScope,
      allowFullSchema: input.allowFullSchema,
      selectedTableKeys: input.selectedTableKeys,
      includeComments: input.includeComments,
      includeConfirmedSemantics: input.includeConfirmedSemantics,
      allowLocalAdaptation: input.allowLocalAdaptation,
      enabled: input.enabled,
      tokenConfigured: true,
      tokenRotatedAt: "2026-10-21T09:00:00Z",
      createdAt: "2026-10-21T09:00:00Z",
      updatedAt: "2026-10-21T09:00:00Z",
    };
    if (existingIndex >= 0) {
      currentProfiles[existingIndex] = saved;
      currentStatus = {
        ...currentStatus,
        activeProfileCount: currentProfiles.filter((p) => p.enabled).length,
      };
      return Promise.resolve({ profile: saved, token: null });
    }
    currentProfiles = [...currentProfiles, saved];
    currentStatus = {
      ...currentStatus,
      activeProfileCount: currentProfiles.filter((p) => p.enabled).length,
    };
    return Promise.resolve({ profile: saved, token: currentSecret });
  });
  const deleteProfile = vi.fn<ExternalMcpPlatform["deleteProfile"]>(({ profileId }) => {
    currentProfiles = currentProfiles.filter((p) => p.id !== profileId);
    currentStatus = {
      ...currentStatus,
      activeProfileCount: currentProfiles.filter((p) => p.enabled).length,
    };
    return Promise.resolve();
  });
  const rotateToken = vi.fn<ExternalMcpPlatform["rotateToken"]>(({ profileId }) => {
    currentSecret = ROTATED_SECRET_TOKEN;
    currentProfiles = currentProfiles.map((p) =>
      p.id === profileId ? { ...p, tokenRotatedAt: "2026-10-22T10:00:00Z" } : p,
    );
    return Promise.resolve({
      profileId,
      token: currentSecret,
      tokenRotatedAt: "2026-10-22T10:00:00Z",
    });
  });
  const getClientConfig = vi.fn<ExternalMcpPlatform["getClientConfig"]>(
    ({ profileId, client, includeToken }) => {
      const tokenValue = includeToken ? currentSecret : "<YOUR_NODAL_MCP_TOKEN>";
      const port = currentStatus.boundPort ?? currentStatus.configuredPort;
      const endpointUrl = `http://127.0.0.1:${port}/mcp-local/${profileId}`;
      if (client === "codex") {
        const config: ExternalMcpClientConfig = {
          client,
          endpointUrl,
          configFormat: "toml",
          snippet: `[mcp_servers.nodal_db]\nurl = "${endpointUrl}"\nbearer_token_env_var = "NODAL_DB_MCP_TOKEN"\nstartup_timeout_sec = 15\ntool_timeout_sec = 60\nenabled = true`,
          cliCommand: `codex mcp add nodal_db --url "${endpointUrl}" --bearer-token-env-var NODAL_DB_MCP_TOKEN`,
          envSnippet: `export NODAL_DB_MCP_TOKEN="${tokenValue}"`,
        };
        return Promise.resolve(config);
      }
      const config: ExternalMcpClientConfig = {
        client,
        endpointUrl,
        configFormat: "json",
        snippet: JSON.stringify(
          {
            mcpServers: {
              nodal_db: {
                type: "http",
                url: endpointUrl,
                headers: { Authorization: `Bearer ${tokenValue}` },
              },
            },
          },
          null,
          2,
        ),
        cliCommand:
          client === "claude_code"
            ? `claude mcp add --transport http nodal_db "${endpointUrl}" --header "Authorization: Bearer ${tokenValue}"`
            : null,
        envSnippet: null,
      };
      return Promise.resolve(config);
    },
  );
  const listAuditLog = vi.fn<ExternalMcpPlatform["listAuditLog"]>(() =>
    Promise.resolve([...currentAudit]),
  );
  const clearAuditLog = vi.fn<ExternalMcpPlatform["clearAuditLog"]>(() => {
    const count = currentAudit.length;
    currentAudit = [];
    return Promise.resolve(count);
  });

  const externalMcp: ExternalMcpPlatform = {
    getStatus,
    setConfig,
    setPaused,
    listProfiles,
    saveProfile,
    deleteProfile,
    rotateToken,
    getClientConfig,
    listAuditLog,
    clearAuditLog,
  };

  const platform = {
    externalMcp,
    codeReview: {
      projects: {
        list: vi.fn(() =>
          Promise.resolve({
            projects: [
              { id: "proj-api", name: "orders-service", path: "/repo/orders", pinned: false },
            ],
            groups: [],
          }),
        ),
      },
    },
  } as unknown as NodalStudioPlatform;

  return {
    spies: {
      getStatus,
      setConfig,
      setPaused,
      listProfiles,
      saveProfile,
      deleteProfile,
      rotateToken,
      getClientConfig,
      listAuditLog,
      clearAuditLog,
    },
    platform,
  };
}

const desktopRuntime: RuntimeInfo = {
  kind: "desktop",
  distribution: "community",
  externalMcpAvailable: true,
  label: "Tauri desktop runtime",
  version: "1.9.12",
};

let clipboardWriteText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  window.localStorage.clear();
  clipboardWriteText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: clipboardWriteText },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ExternalMcpSettings", () => {
  it("renders status, toggles enable/pause, saves port, and manages audit log", async () => {
    const { spies, platform } = createMockExternalMcp({
      status: createStatus(),
      profiles: [createProfile()],
      audit: [createAuditEntry()],
    });

    render(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        dateTimeFormat="iso8601"
      />,
    );

    await screen.findByText("Stopped");
    expect(screen.getByText("get_schema_context")).toBeVisible();
    expect(screen.getByText("4 tables")).toBeVisible();

    // Enable loopback server
    const enableToggle = screen.getByRole("checkbox", { name: "Enable Local Context MCP Server" });
    expect(enableToggle).not.toBeChecked();
    fireEvent.click(enableToggle);
    await screen.findByText("Listening on 127.0.0.1:19847");
    expect(spies.setConfig).toHaveBeenCalledWith({ enabled: true, port: 19847 });

    // Pause all and resume
    fireEvent.click(screen.getByRole("button", { name: "Pause All" }));
    await screen.findByText("Paused");
    expect(spies.setPaused).toHaveBeenCalledWith({ paused: true });

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await screen.findByText("Listening on 127.0.0.1:19847");
    expect(spies.setPaused).toHaveBeenCalledWith({ paused: false });

    // Reject invalid port and accept valid port
    const portInput = screen.getByLabelText(/Loopback Port/i);
    fireEvent.change(portInput, { target: { value: "80" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Port" }));
    await screen.findByText("Enter a valid port between 1024 and 65535.");

    fireEvent.change(portInput, { target: { value: "20480" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Port" }));
    await screen.findByText("Listening on 127.0.0.1:20480");
    expect(spies.setConfig).toHaveBeenLastCalledWith({ port: 20480 });

    // Refresh and clear audit log
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(spies.listAuditLog).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole("button", { name: "Clear Log" }));
    await screen.findByText("No external MCP requests recorded yet.");
    expect(spies.clearAuditLog).toHaveBeenCalledWith({});
  });

  it("creates, rotates, and deletes profiles while enforcing strict UI token hygiene", async () => {
    const { spies, platform } = createMockExternalMcp({
      status: createStatus({ enabled: true, running: true, boundPort: 19847 }),
      profiles: [],
      audit: [],
    });

    const { container, unmount } = render(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        dateTimeFormat="iso8601"
      />,
    );

    await screen.findByText(/No MCP profiles yet/);

    // Create a new profile
    fireEvent.click(screen.getByRole("button", { name: "New Profile" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Profile Name" }), {
      target: { value: "Orders Agent" },
    });
    fireEvent.change(screen.getByLabelText(/Seed Tables/i), {
      target: { value: "public.orders, public.customers" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));

    await screen.findByText("One-time bearer token ready for Orders Agent");
    expect(spies.saveProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Orders Agent",
        sourceId: "src-orders",
        contextScope: "domain",
        allowFullSchema: false,
        selectedTableKeys: ["public.orders", "public.customers"],
      }),
    );

    // STRICT TOKEN HYGIENE: raw token must NEVER appear in DOM or attributes
    assertNoSecretInDom(container, SECRET_TOKEN);
    expect(window.localStorage.length).toBe(0);

    // Copy ephemeral token writes raw token directly to clipboard
    fireEvent.click(screen.getByRole("button", { name: "Copy Token" }));
    await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledWith(SECRET_TOKEN));
    assertNoSecretInDom(container, SECRET_TOKEN);

    // Dismiss clears ephemeral notice
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(
      screen.queryByText("One-time bearer token ready for Orders Agent"),
    ).not.toBeInTheDocument();

    // Open Client Setup drawer -> preview fetches with includeToken: false
    fireEvent.click(screen.getByRole("button", { name: "Setup / Copy Config" }));
    const placeholders = await screen.findAllByText(/<YOUR_NODAL_MCP_TOKEN>/);
    expect(placeholders.length).toBeGreaterThanOrEqual(1);
    expect(spies.getClientConfig).toHaveBeenCalledWith({
      profileId: "prof-1",
      client: "claude_code",
      includeToken: false,
    });
    assertNoSecretInDom(container, SECRET_TOKEN);

    // Switch tab to Codex (TOML with bearer_token_env_var + envSnippet)
    fireEvent.click(screen.getByRole("tab", { name: "Codex" }));
    await screen.findByText("TOML");
    expect(spies.getClientConfig).toHaveBeenCalledWith({
      profileId: "prof-1",
      client: "codex",
      includeToken: false,
    });
    assertNoSecretInDom(container, SECRET_TOKEN);

    // Copy Config copies redacted TOML directly WITHOUT calling includeToken: true
    fireEvent.click(screen.getByRole("button", { name: "Copy Config" }));
    await waitFor(() =>
      expect(clipboardWriteText).toHaveBeenLastCalledWith(
        expect.stringContaining('bearer_token_env_var = "NODAL_DB_MCP_TOKEN"'),
      ),
    );
    expect(spies.getClientConfig).not.toHaveBeenCalledWith(
      expect.objectContaining({ includeToken: true }),
    );

    // Copy CLI copies Codex CLI directly WITHOUT calling includeToken: true
    fireEvent.click(screen.getByRole("button", { name: "Copy CLI" }));
    await waitFor(() =>
      expect(clipboardWriteText).toHaveBeenLastCalledWith(
        expect.stringContaining("--bearer-token-env-var NODAL_DB_MCP_TOKEN"),
      ),
    );
    expect(spies.getClientConfig).not.toHaveBeenCalledWith(
      expect.objectContaining({ includeToken: true }),
    );

    // Copy Env Export (with Token) fetches includeToken: true and writes directly to clipboard
    fireEvent.click(screen.getByRole("button", { name: "Copy Env Export (with Token)" }));
    await waitFor(() =>
      expect(spies.getClientConfig).toHaveBeenCalledWith({
        profileId: "prof-1",
        client: "codex",
        includeToken: true,
      }),
    );
    await waitFor(() =>
      expect(clipboardWriteText).toHaveBeenLastCalledWith(
        `export NODAL_DB_MCP_TOKEN="${SECRET_TOKEN}"`,
      ),
    );
    assertNoSecretInDom(container, SECRET_TOKEN);
    expect(window.localStorage.length).toBe(0);

    // Rotate Token -> returns new secret, still never rendered in DOM
    fireEvent.click(screen.getByRole("button", { name: "Rotate Token" }));
    await screen.findByText("One-time bearer token ready for Orders Agent");
    assertNoSecretInDom(container, ROTATED_SECRET_TOKEN);

    // Delete Profile -> removes profile and clears ephemeral banner
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await screen.findByText(/No MCP profiles yet/);
    expect(spies.deleteProfile).toHaveBeenCalledWith({ profileId: "prof-1" });
    expect(
      screen.queryByText("One-time bearer token ready for Orders Agent"),
    ).not.toBeInTheDocument();

    unmount();
  });

  it("auto-clears the ephemeral one-time token notice after 60 seconds", async () => {
    vi.useFakeTimers();
    const { platform } = createMockExternalMcp({
      status: createStatus({ enabled: true, running: true, boundPort: 19847 }),
      profiles: [createProfile()],
    });

    const { container } = render(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        dateTimeFormat="iso8601"
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    const rotateBtn = screen.getByRole("button", { name: "Rotate Token" });
    await act(async () => {
      fireEvent.click(rotateBtn);
      await Promise.resolve();
    });

    expect(screen.getByText("One-time bearer token ready for Orders Backend")).toBeVisible();
    assertNoSecretInDom(container, ROTATED_SECRET_TOKEN);

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(
      screen.queryByText("One-time bearer token ready for Orders Backend"),
    ).not.toBeInTheDocument();
  });

  it("renders nothing on web runtime", () => {
    const { platform } = createMockExternalMcp();
    const { container } = render(
      <Harness
        platform={platform}
        runtime={{
          kind: "web",
          label: "Web runtime",
          version: "1.9.12",
          externalMcpAvailable: false,
        }}
        offlineMode={false}
        dataSources={sampleSources}
        dateTimeFormat="iso8601"
      />,
    );

    expect(container.innerHTML).toBe("");
  });

  it("renders read-only sandbox notice with zero enable/create controls on Mac App Store", () => {
    const { spies, platform } = createMockExternalMcp();
    render(
      <Harness
        platform={platform}
        runtime={{
          kind: "desktop",
          distribution: "macAppStore",
          externalMcpAvailable: false,
          label: "Tauri desktop runtime",
          version: "1.9.12",
        }}
        offlineMode={false}
        dataSources={sampleSources}
        dateTimeFormat="iso8601"
      />,
    );

    expect(screen.getByText("Unavailable in Mac App Store sandbox")).toBeVisible();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New Profile" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save Port" })).not.toBeInTheDocument();
    expect(spies.setConfig).not.toHaveBeenCalled();
  });

  it("renders read-only notice when backend reports supported=false", async () => {
    const { platform } = createMockExternalMcp({
      status: createStatus({
        supported: false,
        unsupportedReason: "Disabled in sandboxed build.",
      }),
    });

    render(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        dateTimeFormat="iso8601"
      />,
    );

    await screen.findByText("Disabled in sandboxed build.");
    const section = screen.getByRole("region", { name: "Local Context MCP Server" });
    expect(within(section).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(within(section).queryByRole("button", { name: "New Profile" })).not.toBeInTheDocument();
  });

  it("blocks saving a scoped profile with empty seed tables before calling saveProfile", async () => {
    const { spies, platform } = createMockExternalMcp({
      status: createStatus({ enabled: true, running: true, boundPort: 19847 }),
      profiles: [],
    });

    render(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        dateTimeFormat="iso8601"
      />,
    );

    await screen.findByText(/No MCP profiles yet/);

    fireEvent.click(screen.getByRole("button", { name: "New Profile" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Profile Name" }), {
      target: { value: "Empty Scope Agent" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));

    await screen.findByText(
      "Enter at least one seed table for scoped profiles, or switch to Full Schema Metadata.",
    );
    expect(spies.saveProfile).not.toHaveBeenCalled();
  });

  it("refreshes an open Client Setup preview and notifies parent when the loopback port changes", async () => {
    const { spies, platform } = createMockExternalMcp({
      status: createStatus({ enabled: true, running: true, configuredPort: 19847, boundPort: 19847 }),
      profiles: [createProfile()],
    });
    const onConfigChanged = vi.fn();

    render(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        dateTimeFormat="iso8601"
        onConfigChanged={onConfigChanged}
      />,
    );

    await screen.findByText("Listening on 127.0.0.1:19847");

    fireEvent.click(screen.getByRole("button", { name: "Setup / Copy Config" }));
    await screen.findByText("http://127.0.0.1:19847/mcp-local/prof-1");

    const portInput = screen.getByLabelText(/Loopback Port/i);
    fireEvent.change(portInput, { target: { value: "20480" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Port" }));

    await screen.findByText("http://127.0.0.1:20480/mcp-local/prof-1");
    expect(onConfigChanged).toHaveBeenCalledTimes(1);
    expect(spies.getClientConfig).toHaveBeenLastCalledWith({
      profileId: "prof-1",
      client: "claude_code",
      includeToken: false,
    });
  });

  it("disables service controls while loading and disables Enable toggle when blocked by policy or offline mode", async () => {
    let resolveStatus!: (status: ExternalMcpStatus) => void;
    const pendingStatus = new Promise<ExternalMcpStatus>((resolve) => {
      resolveStatus = resolve;
    });
    const { spies, platform } = createMockExternalMcp();
    spies.getStatus.mockReturnValueOnce(pendingStatus);

    const { rerender } = render(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        dateTimeFormat="iso8601"
      />,
    );

    // While initial getStatus() is unresolved, service controls are disabled
    expect(screen.getByRole("checkbox", { name: "Enable Local Context MCP Server" })).toBeDisabled();
    expect(screen.getByLabelText(/Loopback Port/i)).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save Port" })).toBeDisabled();

    // Resolve with blockedByPolicy: true -> Enable toggle remains disabled
    await act(async () => {
      resolveStatus(createStatus({ blockedByPolicy: true, blockedReason: "Blocked by org policy" }));
      await pendingStatus;
    });

    await screen.findByText("Blocked by Offline Mode or Policy");
    expect(screen.getByRole("checkbox", { name: "Enable Local Context MCP Server" })).toBeDisabled();

    // Now test offlineMode: true with non-policy-blocked status
    const unblocked = createMockExternalMcp({ status: createStatus({ blockedByPolicy: false }) });
    rerender(
      <Harness
        platform={unblocked.platform}
        runtime={desktopRuntime}
        offlineMode={true}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        dateTimeFormat="iso8601"
      />,
    );

    await screen.findByText("Blocked by Offline Mode or Policy");
    expect(screen.getByRole("checkbox", { name: "Enable Local Context MCP Server" })).toBeDisabled();
  });

  it("suppresses the green port-saved banner when setConfig returns a bind error", async () => {
    const { spies, platform } = createMockExternalMcp({
      status: createStatus({ enabled: true, running: true, configuredPort: 19847, boundPort: 19847 }),
      profiles: [createProfile()],
    });
    spies.setConfig.mockResolvedValueOnce(
      createStatus({
        enabled: true,
        running: false,
        configuredPort: 20480,
        boundPort: null,
        lastError: "Failed to bind 127.0.0.1:20480: address already in use",
      }),
    );

    render(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        dateTimeFormat="iso8601"
      />,
    );

    await screen.findByText("Listening on 127.0.0.1:19847");

    const portInput = screen.getByLabelText(/Loopback Port/i);
    fireEvent.change(portInput, { target: { value: "20480" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Port" }));

    await screen.findByText("Failed to bind 127.0.0.1:20480: address already in use");
    expect(screen.queryByText(/Loopback port saved/)).not.toBeInTheDocument();
  });

  it("preselects valid activeSavedProjectId and renders fallback option for missing projectId when editing", async () => {
    const staleProjectId = "stale-project-uuid-9999";
    const { platform } = createMockExternalMcp({
      status: createStatus({ enabled: true, running: true, boundPort: 19847 }),
      profiles: [createProfile({ id: "prof-stale", name: "Stale Profile", projectId: staleProjectId })],
    });

    const { rerender } = render(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        activeSavedProjectId="proj-api"
        dateTimeFormat="iso8601"
      />,
    );

    await screen.findByText("Stale Profile");

    // Valid activeSavedProjectId is preselected on New Profile
    fireEvent.click(screen.getByRole("button", { name: "New Profile" }));
    expect(screen.getByRole("combobox", { name: "Code Project (Optional)" })).toHaveValue("proj-api");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Editing a profile with a missing projectId renders explicit fallback option instead of "None"
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const projectSelect = screen.getByRole("combobox", { name: "Code Project (Optional)" });
    expect(projectSelect).toHaveValue(staleProjectId);
    expect(
      within(projectSelect).getByRole("option", { name: "Unavailable project (stale-pr)" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Unrecognized activeSavedProjectId (e.g. ephemeral session ID) falls back to ""
    rerender(
      <Harness
        platform={platform}
        runtime={desktopRuntime}
        offlineMode={false}
        dataSources={sampleSources}
        activeSourceId="src-orders"
        activeSavedProjectId="ephemeral-session-id"
        dateTimeFormat="iso8601"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "New Profile" }));
    expect(screen.getByRole("combobox", { name: "Code Project (Optional)" })).toHaveValue("");
  });
});
