import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { formatDate, useI18n } from "../../i18n";
import { DEFAULT_EXTERNAL_MCP_PORT } from "../../platform/settings-defaults";
import type { AiContextScope, DateTimeFormat } from "../../platform/settings-types";
import type {
  ExternalMcpAuditEntry,
  ExternalMcpAuditStatus,
  ExternalMcpClientConfig,
  ExternalMcpClientKind,
  ExternalMcpProfileSummary,
  ExternalMcpStatus,
  SaveExternalMcpProfileInput,
} from "../../platform/external-mcp";
import type { DataSourceProfile, NodalStudioPlatform, RuntimeInfo } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import { SelectRow, SettingsGroup, SettingsSection, TextRow, ToggleRow } from "./SettingsControls";
import "./ExternalMcpSettings.css";

const MIN_PORT = 1024;
const MAX_PORT = 65535;
const EPHEMERAL_TOKEN_TTL_MS = 60_000;
const MASKED_TOKEN_PLACEHOLDER = "••••••••";

const CLIENT_TABS: readonly { id: ExternalMcpClientKind; label: string }[] = [
  { id: "claude_code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "antigravity", label: "Antigravity" },
  { id: "opencode", label: "OpenCode" },
];

type ScopeChoice = AiContextScope | "fullSchema";

interface ProjectOption {
  id: string;
  name: string;
}

interface FeedbackState {
  kind: "ok" | "error";
  text: string;
}

interface EphemeralTokenMeta {
  profileId: string;
  profileName: string;
  copied: boolean;
}

interface ProfileFormState {
  id: string | null;
  name: string;
  sourceId: string;
  projectId: string;
  scopeChoice: ScopeChoice;
  selectedTableKeysText: string;
  includeComments: boolean;
  includeConfirmedSemantics: boolean;
  allowLocalAdaptation: boolean;
  enabled: boolean;
}

export interface ExternalMcpSettingsProps {
  platform: NodalStudioPlatform;
  runtime?: RuntimeInfo;
  offlineMode: boolean;
  dataSources: DataSourceProfile[];
  activeSourceId?: string;
  activeSavedProjectId?: string;
  dateTimeFormat: DateTimeFormat;
  onConfigChanged?: () => void;
}

function parseTableKeys(text: string): string[] {
  return text
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function profileToScopeChoice(profile: Pick<ExternalMcpProfileSummary, "contextScope" | "allowFullSchema">): ScopeChoice {
  return profile.allowFullSchema ? "fullSchema" : profile.contextScope;
}

function scopeBadgeTone(profile: Pick<ExternalMcpProfileSummary, "allowFullSchema">): "warning" | "accent" {
  return profile.allowFullSchema ? "warning" : "accent";
}

function auditStatusTone(status: ExternalMcpAuditStatus): "positive" | "warning" | "danger" {
  if (status === "ok") return "positive";
  if (status === "error") return "danger";
  return "warning";
}

interface LegacyCodeReviewProjectList {
  listProjects?: () => Promise<readonly ProjectOption[] | { projects: readonly ProjectOption[] }>;
}

async function loadCodeProjects(platform: NodalStudioPlatform): Promise<ProjectOption[]> {
  try {
    if (platform.codeReview?.projects?.list) {
      const catalog = await platform.codeReview.projects.list();
      return catalog.projects.map((project) => ({ id: project.id, name: project.name }));
    }
    const legacy = platform.codeReview as LegacyCodeReviewProjectList | undefined;
    if (legacy?.listProjects) {
      const raw = await legacy.listProjects();
      const items: readonly ProjectOption[] = Array.isArray(raw)
        ? (raw as readonly ProjectOption[])
        : "projects" in raw
          ? raw.projects
          : [];
      return items.map((project) => ({ id: project.id, name: project.name }));
    }
  } catch {
    // Code project binding is optional; ignore unavailable project catalogs.
  }
  return [];
}

function buildEmptyForm(
  dataSources: DataSourceProfile[],
  projects: readonly ProjectOption[],
  activeSourceId?: string,
  activeSavedProjectId?: string,
): ProfileFormState {
  const defaultSourceId =
    (activeSourceId && dataSources.some((source) => source.id === activeSourceId)
      ? activeSourceId
      : dataSources[0]?.id) ?? "";
  const defaultProjectId =
    activeSavedProjectId && projects.some((project) => project.id === activeSavedProjectId)
      ? activeSavedProjectId
      : "";
  return {
    id: null,
    name: "",
    sourceId: defaultSourceId,
    projectId: defaultProjectId,
    scopeChoice: "domain",
    selectedTableKeysText: "",
    includeComments: true,
    includeConfirmedSemantics: true,
    allowLocalAdaptation: false,
    enabled: true,
  };
}

export function ExternalMcpSettings({
  platform,
  runtime,
  offlineMode,
  dataSources,
  activeSourceId,
  activeSavedProjectId,
  dateTimeFormat,
  onConfigChanged,
}: ExternalMcpSettingsProps) {
  const { t, locale } = useI18n();
  const portInputId = useId();
  const tableKeysId = useId();

  const isWeb = runtime?.kind === "web";
  const isMasDistribution = runtime?.distribution === "macAppStore" || runtime?.externalMcpAvailable === false;
  const externalMcp = platform.externalMcp;

  const [status, setStatus] = useState<ExternalMcpStatus | null>(null);
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [portDraft, setPortDraft] = useState<string>(String(DEFAULT_EXTERNAL_MCP_PORT));
  const [profiles, setProfiles] = useState<ExternalMcpProfileSummary[]>([]);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [auditEntries, setAuditEntries] = useState<ExternalMcpAuditEntry[]>([]);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [formState, setFormState] = useState<ProfileFormState | null>(null);
  const [setupProfileId, setSetupProfileId] = useState<string | null>(null);
  const [activeClient, setActiveClient] = useState<ExternalMcpClientKind>("claude_code");
  const [previewState, setPreviewState] = useState<{
    key: string;
    config: ExternalMcpClientConfig | null;
  } | null>(null);

  // Ephemeral one-time token secret lives ONLY in a ref and is NEVER rendered into DOM,
  // attributes, storage, Query cache, or Zustand.
  const ephemeralSecretRef = useRef<string | null>(null);
  const ephemeralTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [ephemeralMeta, setEphemeralMeta] = useState<EphemeralTokenMeta | null>(null);
  const mountedRef = useRef(true);

  const clearEphemeralToken = useCallback(() => {
    ephemeralSecretRef.current = null;
    if (ephemeralTimerRef.current !== null) {
      clearTimeout(ephemeralTimerRef.current);
      ephemeralTimerRef.current = null;
    }
    if (mountedRef.current) {
      setEphemeralMeta(null);
    }
  }, []);

  const showEphemeralToken = useCallback(
    (profileId: string, profileName: string, token: string) => {
      if (ephemeralTimerRef.current !== null) {
        clearTimeout(ephemeralTimerRef.current);
      }
      ephemeralSecretRef.current = token;
      setEphemeralMeta({ profileId, profileName, copied: false });
      ephemeralTimerRef.current = setTimeout(() => {
        ephemeralSecretRef.current = null;
        ephemeralTimerRef.current = null;
        if (mountedRef.current) {
          setEphemeralMeta(null);
        }
      }, EPHEMERAL_TOKEN_TTL_MS);
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      ephemeralSecretRef.current = null;
      if (ephemeralTimerRef.current !== null) {
        clearTimeout(ephemeralTimerRef.current);
        ephemeralTimerRef.current = null;
      }
    };
  }, []);

  const formatError = useCallback(
    (error: unknown) => {
      if (error instanceof Error && error.message.trim()) return error.message;
      if (typeof error === "string" && error.trim()) return error;
      return t("settings.externalMcp.unexpectedError");
    },
    [t],
  );

  useEffect(() => {
    if (isWeb || isMasDistribution || !externalMcp) return;
    let active = true;
    const load = async () => {
      try {
        const nextStatus = await externalMcp.getStatus();
        if (!active || !mountedRef.current) return;
        setStatus(nextStatus);
        setStatusLoaded(true);
        setPortDraft(String(nextStatus.configuredPort || DEFAULT_EXTERNAL_MCP_PORT));
        if (!nextStatus.supported) return;
        const [nextProfiles, nextAudit, nextProjects] = await Promise.all([
          externalMcp.listProfiles(),
          externalMcp.listAuditLog({ limit: 50 }),
          loadCodeProjects(platform),
        ]);
        if (!active || !mountedRef.current) return;
        setProfiles(nextProfiles);
        setAuditEntries(nextAudit);
        setProjects(nextProjects);
      } catch (error) {
        if (!active || !mountedRef.current) return;
        setFeedback({ kind: "error", text: formatError(error) });
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [externalMcp, formatError, isMasDistribution, isWeb, platform]);

  const activePort = status?.boundPort ?? status?.configuredPort ?? DEFAULT_EXTERNAL_MCP_PORT;
  const previewKey = setupProfileId ? `${setupProfileId}:${activeClient}:${activePort}` : null;
  const previewConfig = previewKey && previewState?.key === previewKey ? previewState.config : null;
  const previewLoading = Boolean(previewKey) && previewState?.key !== previewKey;

  useEffect(() => {
    if (!externalMcp || !setupProfileId || !previewKey || isWeb || isMasDistribution) {
      return;
    }
    let cancelled = false;
    void externalMcp
      .getClientConfig({ profileId: setupProfileId, client: activeClient, includeToken: false })
      .then((config) => {
        if (!cancelled && mountedRef.current) {
          setPreviewState({ key: previewKey, config });
        }
      })
      .catch((error) => {
        if (!cancelled && mountedRef.current) {
          setPreviewState({ key: previewKey, config: null });
          setFeedback({ kind: "error", text: formatError(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeClient, externalMcp, formatError, isMasDistribution, isWeb, previewKey, setupProfileId]);

  const sourceLabelById = useMemo(
    () => new Map(dataSources.map((source) => [source.id, source.displayName])),
    [dataSources],
  );
  const projectLabelById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const profileNameById = useMemo(
    () => new Map(profiles.map((profile) => [profile.id, profile.name])),
    [profiles],
  );

  const dataSourceOptions = useMemo<readonly (readonly [string, string])[]>(() => {
    if (dataSources.length === 0) {
      return [["", t("settings.externalMcp.form.noDataSources")]];
    }
    return dataSources.map((source) => [source.id, source.displayName] as const);
  }, [dataSources, t]);

  const projectOptions = useMemo<readonly (readonly [string, string])[]>(() => {
    const base: [string, string][] = [
      ["", t("settings.externalMcp.form.noCodeProject")],
      ...projects.map((project): [string, string] => [project.id, project.name]),
    ];
    const currentProjectId = formState?.projectId;
    if (currentProjectId && !projects.some((project) => project.id === currentProjectId)) {
      const shortId = currentProjectId.length > 8 ? currentProjectId.slice(0, 8) : currentProjectId;
      base.push([
        currentProjectId,
        t("settings.externalMcp.form.unavailableCodeProject", { id: shortId }),
      ]);
    }
    return base;
  }, [formState?.projectId, projects, t]);

  const scopeOptions = useMemo<readonly (readonly [ScopeChoice, string])[]>(
    () => [
      ["domain", t("settings.externalMcp.scope.domain")],
      ["oneHop", t("settings.externalMcp.scope.oneHop")],
      ["currentTable", t("settings.externalMcp.scope.currentTable")],
      ["fullSchema", t("settings.externalMcp.scope.fullSchema")],
    ],
    [t],
  );

  // Web runtime hides the Local Context MCP section completely.
  if (isWeb) {
    return null;
  }

  // Mac App Store or unsupported desktop build renders a concise read-only sandbox notice
  // with ZERO enable/create controls.
  if (isMasDistribution || (status && !status.supported)) {
    return (
      <div className="external-mcp-wrapper">
        <SettingsSection
          title={t("settings.externalMcp.title")}
          description={t("settings.externalMcp.description")}
        >
          <div className="external-mcp-banner" data-kind="info" role="status">
            <div className="external-mcp-banner-main">
              <ActionIcon name="shield" />
              <div className="external-mcp-banner-text">
                <strong>{t("settings.externalMcp.sandboxTitle")}</strong>
                <span className="external-mcp-banner-note">
                  {status?.unsupportedReason || t("settings.externalMcp.sandboxNotice")}
                </span>
              </div>
            </div>
          </div>
        </SettingsSection>
      </div>
    );
  }

  if (!externalMcp) {
    return null;
  }

  const configuredPort = status?.configuredPort ?? DEFAULT_EXTERNAL_MCP_PORT;
  const serverEnabled = status?.enabled ?? false;
  const serverPaused = status?.paused ?? false;
  const blocked = Boolean(status?.blockedByPolicy || offlineMode);
  const serviceControlsDisabled = !statusLoaded || busyAction !== null;

  let statusText: string;
  let statusTone: "positive" | "warning" | "danger" | "neutral" = "neutral";
  if (blocked) {
    statusText = t("settings.externalMcp.statusBlocked");
    statusTone = "warning";
  } else if (serverPaused) {
    statusText = t("settings.externalMcp.statusPaused");
    statusTone = "warning";
  } else if (status?.running) {
    statusText = t("settings.externalMcp.statusListening", {
      port: String(status.boundPort ?? configuredPort),
    });
    statusTone = "positive";
  } else {
    statusText = t("settings.externalMcp.statusStopped");
  }

  async function writeClipboard(value: string, successText: string) {
    if (!navigator.clipboard?.writeText) {
      setFeedback({ kind: "error", text: t("settings.externalMcp.clipboardUnavailable") });
      return false;
    }
    try {
      await navigator.clipboard.writeText(value);
      if (mountedRef.current) {
        setFeedback({ kind: "ok", text: successText });
      }
      return true;
    } catch (error) {
      if (mountedRef.current) {
        setFeedback({ kind: "error", text: formatError(error) });
      }
      return false;
    }
  }

  async function handleToggleEnabled(enabled: boolean) {
    if (!externalMcp) return;
    setBusyAction("toggle-enabled");
    setFeedback(null);
    try {
      const next = await externalMcp.setConfig({ enabled, port: configuredPort });
      if (!mountedRef.current) return;
      setStatus(next);
      setPortDraft(String(next.configuredPort));
      onConfigChanged?.();
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleSavePort() {
    if (!externalMcp) return;
    const parsed = Number(portDraft.trim());
    if (!Number.isInteger(parsed) || parsed < MIN_PORT || parsed > MAX_PORT) {
      setFeedback({ kind: "error", text: t("settings.externalMcp.invalidPort") });
      return;
    }
    setBusyAction("save-port");
    setFeedback(null);
    try {
      // Port-only change: `status.enabled` is policy-applied (false while offline mode or
      // org policy blocks the service), so never write it back as the user's setting.
      const next = await externalMcp.setConfig({ port: parsed });
      if (!mountedRef.current) return;
      setStatus(next);
      setPortDraft(String(next.configuredPort));
      onConfigChanged?.();
      if (!next.lastError) {
        setFeedback({
          kind: "ok",
          text: t("settings.externalMcp.portSaved", { port: String(next.configuredPort) }),
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleTogglePause() {
    if (!externalMcp) return;
    setBusyAction("toggle-pause");
    setFeedback(null);
    try {
      const next = await externalMcp.setPaused({ paused: !serverPaused });
      if (!mountedRef.current) return;
      setStatus(next);
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleCopyEphemeralToken() {
    const token = ephemeralSecretRef.current;
    if (!token) return;
    const copied = await writeClipboard(token, t("settings.externalMcp.tokenCopied"));
    if (copied && mountedRef.current) {
      setEphemeralMeta((current) => (current ? { ...current, copied: true } : null));
    }
  }

  function handleOpenCreateForm() {
    setFeedback(null);
    setFormState(buildEmptyForm(dataSources, projects, activeSourceId, activeSavedProjectId));
  }

  function handleOpenEditForm(profile: ExternalMcpProfileSummary) {
    setFeedback(null);
    setFormState({
      id: profile.id,
      name: profile.name,
      sourceId: profile.sourceId,
      projectId: profile.projectId ?? "",
      scopeChoice: profileToScopeChoice(profile),
      selectedTableKeysText: profile.selectedTableKeys.join("\n"),
      includeComments: profile.includeComments,
      includeConfirmedSemantics: profile.includeConfirmedSemantics,
      allowLocalAdaptation: profile.allowLocalAdaptation,
      enabled: profile.enabled,
    });
  }

  async function handleSaveProfile() {
    if (!externalMcp || !formState) return;
    const name = formState.name.trim();
    if (!name) {
      setFeedback({ kind: "error", text: t("settings.externalMcp.form.nameRequired") });
      return;
    }
    if (!formState.sourceId) {
      setFeedback({ kind: "error", text: t("settings.externalMcp.form.sourceRequired") });
      return;
    }

    const allowFullSchema = formState.scopeChoice === "fullSchema";
    const selectedTableKeys = allowFullSchema ? [] : parseTableKeys(formState.selectedTableKeysText);
    if (!allowFullSchema && selectedTableKeys.length === 0) {
      setFeedback({ kind: "error", text: t("settings.externalMcp.errorSeedTablesRequired") });
      return;
    }

    const contextScope: AiContextScope =
      formState.scopeChoice === "fullSchema" ? "domain" : formState.scopeChoice;
    const input: SaveExternalMcpProfileInput = {
      id: formState.id,
      name,
      sourceId: formState.sourceId,
      projectId: formState.projectId.trim() || null,
      contextScope,
      allowFullSchema,
      selectedTableKeys,
      includeComments: formState.includeComments,
      includeConfirmedSemantics: formState.includeConfirmedSemantics,
      allowLocalAdaptation: formState.allowLocalAdaptation,
      enabled: formState.enabled,
    };

    setBusyAction("save-profile");
    setFeedback(null);
    try {
      const result = await externalMcp.saveProfile(input);
      if (!mountedRef.current) return;
      if (result.token) {
        showEphemeralToken(result.profile.id, result.profile.name, result.token);
      }
      setFormState(null);
      const [nextProfiles, nextStatus] = await Promise.all([
        externalMcp.listProfiles(),
        externalMcp.getStatus(),
      ]);
      if (!mountedRef.current) return;
      setProfiles(nextProfiles);
      setStatus(nextStatus);
      setFeedback({ kind: "ok", text: t("settings.externalMcp.profile.saved") });
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleToggleProfileEnabled(profile: ExternalMcpProfileSummary, enabled: boolean) {
    if (!externalMcp) return;
    setBusyAction(`toggle-profile:${profile.id}`);
    setFeedback(null);
    try {
      await externalMcp.saveProfile({
        id: profile.id,
        name: profile.name,
        sourceId: profile.sourceId,
        projectId: profile.projectId ?? null,
        contextScope: profile.contextScope,
        allowFullSchema: profile.allowFullSchema,
        selectedTableKeys: profile.selectedTableKeys,
        includeComments: profile.includeComments,
        includeConfirmedSemantics: profile.includeConfirmedSemantics,
        allowLocalAdaptation: profile.allowLocalAdaptation,
        enabled,
      });
      const [nextProfiles, nextStatus] = await Promise.all([
        externalMcp.listProfiles(),
        externalMcp.getStatus(),
      ]);
      if (!mountedRef.current) return;
      setProfiles(nextProfiles);
      setStatus(nextStatus);
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleRotateToken(profile: ExternalMcpProfileSummary) {
    if (!externalMcp) return;
    setBusyAction(`rotate:${profile.id}`);
    setFeedback(null);
    try {
      const rotated = await externalMcp.rotateToken({ profileId: profile.id });
      if (!mountedRef.current) return;
      showEphemeralToken(profile.id, profile.name, rotated.token);
      const nextProfiles = await externalMcp.listProfiles();
      if (!mountedRef.current) return;
      setProfiles(nextProfiles);
      setFeedback({
        kind: "ok",
        text: t("settings.externalMcp.profile.rotated", { name: profile.name }),
      });
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleDeleteProfile(profile: ExternalMcpProfileSummary) {
    if (!externalMcp) return;
    setBusyAction(`delete:${profile.id}`);
    setFeedback(null);
    try {
      await externalMcp.deleteProfile({ profileId: profile.id });
      if (!mountedRef.current) return;
      if (setupProfileId === profile.id) {
        setSetupProfileId(null);
        setPreviewState(null);
      }
      if (formState?.id === profile.id) {
        setFormState(null);
      }
      if (ephemeralMeta?.profileId === profile.id) {
        clearEphemeralToken();
      }
      const [nextProfiles, nextStatus, nextAudit] = await Promise.all([
        externalMcp.listProfiles(),
        externalMcp.getStatus(),
        externalMcp.listAuditLog({ limit: 50 }),
      ]);
      if (!mountedRef.current) return;
      setProfiles(nextProfiles);
      setStatus(nextStatus);
      setAuditEntries(nextAudit);
      setFeedback({ kind: "ok", text: t("settings.externalMcp.profile.deleted") });
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleCopyConfigWithToken(
    profileId: string,
    field: "snippet" | "cliCommand" | "envSnippet",
  ) {
    if (!externalMcp) return;
    setBusyAction(`copy-live:${field}`);
    setFeedback(null);
    try {
      // Fetch live secret on demand and hand directly to clipboard without storing in state or DOM.
      const liveConfig = await externalMcp.getClientConfig({
        profileId,
        client: activeClient,
        includeToken: true,
      });
      const payload =
        field === "cliCommand"
          ? (liveConfig.cliCommand ?? "")
          : field === "envSnippet"
            ? (liveConfig.envSnippet ?? "")
            : liveConfig.snippet;
      if (!payload) return;
      const successMessage =
        field === "cliCommand"
          ? t("settings.externalMcp.setup.copiedCliWithToken")
          : field === "envSnippet"
            ? t("settings.externalMcp.setup.copiedEnvWithToken")
            : t("settings.externalMcp.setup.copiedWithToken");
      await writeClipboard(payload, successMessage);
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleRefreshAudit() {
    if (!externalMcp) return;
    setBusyAction("refresh-audit");
    setFeedback(null);
    try {
      const entries = await externalMcp.listAuditLog({ limit: 50 });
      if (!mountedRef.current) return;
      setAuditEntries(entries);
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleClearAudit() {
    if (!externalMcp) return;
    setBusyAction("clear-audit");
    setFeedback(null);
    try {
      const removed = await externalMcp.clearAuditLog({});
      if (!mountedRef.current) return;
      setAuditEntries([]);
      setFeedback({
        kind: "ok",
        text: t("settings.externalMcp.audit.cleared", { count: removed }),
      });
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({ kind: "error", text: formatError(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  function formatScopeLabel(profile: ExternalMcpProfileSummary): string {
    if (profile.allowFullSchema) return t("settings.externalMcp.scope.fullSchema");
    if (profile.contextScope === "oneHop") return t("settings.externalMcp.scope.oneHop");
    if (profile.contextScope === "currentTable") return t("settings.externalMcp.scope.currentTable");
    return t("settings.externalMcp.scope.domain");
  }

  function formatAuditStatus(entryStatus: ExternalMcpAuditStatus): string {
    return t(`settings.externalMcp.audit.status.${entryStatus}`);
  }

  return (
    <div className="external-mcp-wrapper">
      <SettingsSection
        title={t("settings.externalMcp.title")}
        description={t("settings.externalMcp.description")}
      >
        {feedback && (
          <div
            className="external-mcp-banner"
            data-kind={feedback.kind}
            role={feedback.kind === "error" ? "alert" : "status"}
          >
            <div className="external-mcp-banner-main">
              <ActionIcon name={feedback.kind === "error" ? "warning" : "check"} />
              <span>{feedback.text}</span>
            </div>
          </div>
        )}

        {status?.lastError && (
          <div className="external-mcp-banner" data-kind="error" role="alert">
            <div className="external-mcp-banner-main">
              <ActionIcon name="warning" />
              <span>{status.lastError}</span>
            </div>
          </div>
        )}

        {ephemeralMeta && (
          <div className="external-mcp-banner" data-kind="warning" role="status">
            <div className="external-mcp-banner-main">
              <ActionIcon name="key" />
              <div className="external-mcp-banner-text">
                <strong>
                  {t("settings.externalMcp.ephemeralTokenTitle", { name: ephemeralMeta.profileName })}
                </strong>
                <span className="external-mcp-banner-note">
                  {t("settings.externalMcp.ephemeralTokenNote")}
                </span>
              </div>
            </div>
            <div className="external-mcp-banner-actions">
              <span className="external-mcp-token-mask" aria-label={t("settings.externalMcp.profile.tokenMaskLabel")}>
                {MASKED_TOKEN_PLACEHOLDER}
              </span>
              <Button size="small" variant="primary" onClick={() => void handleCopyEphemeralToken()}>
                <ActionIcon name={ephemeralMeta.copied ? "check" : "copy"} />
                <span>
                  {ephemeralMeta.copied
                    ? t("settings.externalMcp.tokenCopied")
                    : t("settings.externalMcp.copyToken")}
                </span>
              </Button>
              <Button size="small" variant="ghost" onClick={clearEphemeralToken}>
                {t("settings.externalMcp.dismissToken")}
              </Button>
            </div>
          </div>
        )}

        <SettingsGroup title={t("settings.externalMcp.serviceGroup")}>
          <ToggleRow
            searchKey="settings.externalMcp.enable"
            label={t("settings.externalMcp.enable")}
            description={t("settings.externalMcp.enableDescription")}
            checked={serverEnabled}
            disabled={serviceControlsDisabled || blocked}
            onChange={(enabled) => void handleToggleEnabled(enabled)}
          />

          <div className="external-mcp-status-row">
            <div className="external-mcp-status-main">
              <span>{t("settings.externalMcp.statusLabel")}</span>
              <span className="external-mcp-status-pill" data-tone={statusTone} role="status">
                {statusText}
              </span>
              {status?.blockedReason ? (
                <span className="external-mcp-status-meta">{status.blockedReason}</span>
              ) : null}
              <span className="external-mcp-status-meta">
                {t("settings.externalMcp.activeProfilesCount", {
                  count: status?.activeProfileCount ?? profiles.filter((p) => p.enabled).length,
                })}
              </span>
            </div>
            {serverEnabled ? (
              <Button
                size="small"
                disabled={serviceControlsDisabled}
                busy={busyAction === "toggle-pause"}
                onClick={() => void handleTogglePause()}
              >
                <ActionIcon name={serverPaused ? "play" : "pause"} />
                <span>
                  {serverPaused
                    ? t("settings.externalMcp.resumeAll")
                    : t("settings.externalMcp.pauseAll")}
                </span>
              </Button>
            ) : null}
          </div>

          <div
            className="setting-row"
            data-setting-key="settings.externalMcp.port"
            tabIndex={-1}
          >
            <label htmlFor={portInputId}>
              <strong>{t("settings.externalMcp.port")}</strong>
              <small>{t("settings.externalMcp.portHint")}</small>
            </label>
            <div className="external-mcp-port-control">
              <input
                id={portInputId}
                type="number"
                min={MIN_PORT}
                max={MAX_PORT}
                disabled={serviceControlsDisabled}
                value={portDraft}
                onChange={(event) => setPortDraft(event.currentTarget.value)}
              />
              <Button
                size="small"
                disabled={serviceControlsDisabled}
                busy={busyAction === "save-port"}
                onClick={() => void handleSavePort()}
              >
                {t("settings.externalMcp.savePort")}
              </Button>
            </div>
          </div>
        </SettingsGroup>

        <SettingsGroup
          title={t("settings.externalMcp.profilesGroup")}
          description={t("settings.externalMcp.profilesDescription")}
        >
          {profiles.length === 0 ? (
            <div className="external-mcp-empty">{t("settings.externalMcp.noProfiles")}</div>
          ) : (
            <ul className="external-mcp-profile-list">
              {profiles.map((profile) => {
                const isSetupOpen = setupProfileId === profile.id;
                const sourceName = sourceLabelById.get(profile.sourceId) ?? profile.sourceId;
                const projectName = profile.projectId
                  ? projectLabelById.get(profile.projectId) ?? profile.projectId
                  : null;
                return (
                  <li key={profile.id} className="external-mcp-profile-item">
                    <div className="external-mcp-profile-head">
                      <div className="external-mcp-profile-info">
                        <div className="external-mcp-profile-title">
                          <strong>{profile.name}</strong>
                          <span className="external-mcp-badge" data-tone={scopeBadgeTone(profile)}>
                            {formatScopeLabel(profile)}
                          </span>
                          <span className="external-mcp-badge">
                            {profile.enabled
                              ? t("settings.externalMcp.profile.enabledBadge")
                              : t("settings.externalMcp.profile.disabledBadge")}
                          </span>
                        </div>
                        <div className="external-mcp-profile-meta">
                          <span>{sourceName}</span>
                          {projectName ? <span>{`· ${projectName}`}</span> : null}
                          <span>
                            {t("settings.externalMcp.profile.tokenMaskLabel")}
                            {": "}
                            <span className="external-mcp-token-mask">
                              {profile.tokenConfigured
                                ? MASKED_TOKEN_PLACEHOLDER
                                : t("settings.externalMcp.profile.tokenNotConfigured")}
                            </span>
                          </span>
                          {profile.tokenRotatedAt ? (
                            <span>
                              {t("settings.externalMcp.profile.rotatedAt", {
                                date: formatDate(profile.tokenRotatedAt, locale, dateTimeFormat),
                              })}
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="external-mcp-profile-actions">
                        <input
                          className="ds-switch"
                          type="checkbox"
                          aria-label={t("settings.externalMcp.profile.enableToggle", {
                            name: profile.name,
                          })}
                          checked={profile.enabled}
                          disabled={busyAction !== null}
                          onChange={(event) =>
                            void handleToggleProfileEnabled(profile, event.currentTarget.checked)
                          }
                        />
                        <Button
                          size="small"
                          disabled={busyAction !== null}
                          onClick={() => {
                            if (isSetupOpen) {
                              setSetupProfileId(null);
                              setPreviewState(null);
                            } else {
                              setSetupProfileId(profile.id);
                            }
                          }}
                        >
                          {isSetupOpen
                            ? t("settings.externalMcp.profile.hideSetup")
                            : t("settings.externalMcp.profile.setup")}
                        </Button>
                        <Button
                          size="small"
                          variant="ghost"
                          disabled={busyAction !== null}
                          onClick={() => handleOpenEditForm(profile)}
                        >
                          {t("settings.externalMcp.profile.edit")}
                        </Button>
                        <Button
                          size="small"
                          disabled={busyAction !== null}
                          busy={busyAction === `rotate:${profile.id}`}
                          onClick={() => void handleRotateToken(profile)}
                        >
                          {t("settings.externalMcp.profile.rotateToken")}
                        </Button>
                        <Button
                          size="small"
                          variant="danger"
                          disabled={busyAction !== null}
                          busy={busyAction === `delete:${profile.id}`}
                          onClick={() => void handleDeleteProfile(profile)}
                        >
                          {t("settings.externalMcp.profile.delete")}
                        </Button>
                      </div>
                    </div>

                    {isSetupOpen ? (
                      <div className="external-mcp-setup-panel">
                        <div className="external-mcp-setup-header">
                          <h4>{t("settings.externalMcp.setup.title", { name: profile.name })}</h4>
                          {previewConfig ? (
                            <span className="external-mcp-badge">
                              {previewConfig.configFormat.toUpperCase()}
                            </span>
                          ) : null}
                        </div>

                        <div
                          className="external-mcp-tabs"
                          role="tablist"
                          aria-label={t("settings.externalMcp.setup.tabsLabel")}
                        >
                          {CLIENT_TABS.map((tab) => (
                            <button
                              key={tab.id}
                              type="button"
                              role="tab"
                              className="external-mcp-tab"
                              aria-selected={activeClient === tab.id}
                              onClick={() => setActiveClient(tab.id)}
                            >
                              {tab.label}
                            </button>
                          ))}
                        </div>

                        <p className="external-mcp-setup-note">
                          {t("settings.externalMcp.setup.redactedNotice")}
                        </p>

                        {previewLoading ? (
                          <p className="external-mcp-setup-note">
                            {t("settings.externalMcp.setup.loading")}
                          </p>
                        ) : previewConfig ? (
                          <>
                            <div className="external-mcp-setup-block">
                              <div className="external-mcp-setup-block-head">
                                <span>{t("settings.externalMcp.setup.endpoint")}</span>
                                <code>{previewConfig.endpointUrl}</code>
                              </div>
                            </div>

                            <div className="external-mcp-setup-block">
                              <div className="external-mcp-setup-block-head">
                                <span>{t("settings.externalMcp.setup.configSnippet")}</span>
                              </div>
                              <pre>
                                <code>{previewConfig.snippet}</code>
                              </pre>
                            </div>

                            {previewConfig.cliCommand ? (
                              <div className="external-mcp-setup-block">
                                <div className="external-mcp-setup-block-head">
                                  <span>{t("settings.externalMcp.setup.cliCommand")}</span>
                                </div>
                                <pre>
                                  <code>{previewConfig.cliCommand}</code>
                                </pre>
                              </div>
                            ) : null}

                            {previewConfig.envSnippet ? (
                              <div className="external-mcp-setup-block">
                                <div className="external-mcp-setup-block-head">
                                  <span>{t("settings.externalMcp.setup.envSnippet")}</span>
                                </div>
                                <pre>
                                  <code>{previewConfig.envSnippet}</code>
                                </pre>
                              </div>
                            ) : null}

                            <div className="setting-action-row">
                              {previewConfig.envSnippet ? (
                                <>
                                  <Button
                                    size="small"
                                    variant="primary"
                                    disabled={busyAction !== null}
                                    busy={busyAction === "copy-live:envSnippet"}
                                    onClick={() =>
                                      void handleCopyConfigWithToken(profile.id, "envSnippet")
                                    }
                                  >
                                    <ActionIcon name="copy" />
                                    <span>{t("settings.externalMcp.setup.copyEnvWithToken")}</span>
                                  </Button>
                                  <Button
                                    size="small"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                      void writeClipboard(
                                        previewConfig.snippet,
                                        t("settings.externalMcp.setup.copiedConfig"),
                                      )
                                    }
                                  >
                                    <ActionIcon name="copy" />
                                    <span>{t("settings.externalMcp.setup.copyConfig")}</span>
                                  </Button>
                                  {previewConfig.cliCommand ? (
                                    <Button
                                      size="small"
                                      disabled={busyAction !== null}
                                      onClick={() =>
                                        void writeClipboard(
                                          previewConfig.cliCommand ?? "",
                                          t("settings.externalMcp.setup.copiedCli"),
                                        )
                                      }
                                    >
                                      <ActionIcon name="terminal" />
                                      <span>{t("settings.externalMcp.setup.copyCli")}</span>
                                    </Button>
                                  ) : null}
                                </>
                              ) : (
                                <>
                                  <Button
                                    size="small"
                                    variant="primary"
                                    disabled={busyAction !== null}
                                    busy={busyAction === "copy-live:snippet"}
                                    onClick={() =>
                                      void handleCopyConfigWithToken(profile.id, "snippet")
                                    }
                                  >
                                    <ActionIcon name="copy" />
                                    <span>{t("settings.externalMcp.setup.copyWithToken")}</span>
                                  </Button>
                                  {previewConfig.cliCommand ? (
                                    <Button
                                      size="small"
                                      disabled={busyAction !== null}
                                      busy={busyAction === "copy-live:cliCommand"}
                                      onClick={() =>
                                        void handleCopyConfigWithToken(profile.id, "cliCommand")
                                      }
                                    >
                                      <ActionIcon name="terminal" />
                                      <span>{t("settings.externalMcp.setup.copyCliWithToken")}</span>
                                    </Button>
                                  ) : null}
                                  <Button
                                    size="small"
                                    variant="ghost"
                                    onClick={() =>
                                      void writeClipboard(
                                        previewConfig.snippet,
                                        t("settings.externalMcp.setup.copiedRedacted"),
                                      )
                                    }
                                  >
                                    {t("settings.externalMcp.setup.copyRedacted")}
                                  </Button>
                                </>
                              )}
                            </div>
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {formState ? (
            <div className="external-mcp-form">
              <div className="external-mcp-form-header">
                <h4>
                  {formState.id
                    ? t("settings.externalMcp.form.editTitle")
                    : t("settings.externalMcp.form.createTitle")}
                </h4>
              </div>
              <TextRow
                label={t("settings.externalMcp.form.name")}
                value={formState.name}
                placeholder={t("settings.externalMcp.form.namePlaceholder")}
                onChange={(name) => setFormState((prev) => (prev ? { ...prev, name } : null))}
              />
              <SelectRow
                label={t("settings.externalMcp.form.dataSource")}
                value={formState.sourceId}
                disabled={dataSources.length === 0}
                options={dataSourceOptions}
                onChange={(sourceId) => setFormState((prev) => (prev ? { ...prev, sourceId } : null))}
              />
              <SelectRow
                label={t("settings.externalMcp.form.codeProject")}
                value={formState.projectId}
                options={projectOptions}
                onChange={(projectId) =>
                  setFormState((prev) => (prev ? { ...prev, projectId } : null))
                }
              />
              <SelectRow
                label={t("settings.externalMcp.form.scope")}
                value={formState.scopeChoice}
                options={scopeOptions}
                onChange={(value) =>
                  setFormState((prev) =>
                    prev ? { ...prev, scopeChoice: value as ScopeChoice } : null,
                  )
                }
              />
              {formState.scopeChoice === "fullSchema" ? (
                <p className="external-mcp-scope-note">
                  {t("settings.externalMcp.form.fullSchemaNote")}
                </p>
              ) : (
                <div className="external-mcp-textarea-row">
                  <label htmlFor={tableKeysId}>
                    <strong>{t("settings.externalMcp.form.selectedTableKeys")}</strong>
                    <small>{t("settings.externalMcp.form.selectedTableKeysHint")}</small>
                  </label>
                  <textarea
                    id={tableKeysId}
                    value={formState.selectedTableKeysText}
                    placeholder="public.orders, public.customers"
                    onChange={(event) => {
                      const nextText = event.currentTarget.value;
                      setFormState((prev) =>
                        prev ? { ...prev, selectedTableKeysText: nextText } : null,
                      );
                    }}
                  />
                </div>
              )}
              <ToggleRow
                label={t("settings.externalMcp.form.includeComments")}
                checked={formState.includeComments}
                onChange={(includeComments) =>
                  setFormState((prev) => (prev ? { ...prev, includeComments } : null))
                }
              />
              <ToggleRow
                label={t("settings.externalMcp.form.includeConfirmedSemantics")}
                checked={formState.includeConfirmedSemantics}
                onChange={(includeConfirmedSemantics) =>
                  setFormState((prev) => (prev ? { ...prev, includeConfirmedSemantics } : null))
                }
              />
              <ToggleRow
                label={t("settings.externalMcp.form.allowLocalAdaptation")}
                checked={formState.allowLocalAdaptation}
                onChange={(allowLocalAdaptation) =>
                  setFormState((prev) => (prev ? { ...prev, allowLocalAdaptation } : null))
                }
              />
              <ToggleRow
                label={t("settings.externalMcp.form.enabled")}
                checked={formState.enabled}
                onChange={(enabled) => setFormState((prev) => (prev ? { ...prev, enabled } : null))}
              />
              <div className="external-mcp-toolbar">
                <span />
                <div className="setting-action-row">
                  <Button
                    size="small"
                    variant="ghost"
                    disabled={busyAction !== null}
                    onClick={() => setFormState(null)}
                  >
                    {t("settings.externalMcp.form.cancel")}
                  </Button>
                  <Button
                    size="small"
                    variant="primary"
                    disabled={busyAction !== null || dataSources.length === 0}
                    busy={busyAction === "save-profile"}
                    onClick={() => void handleSaveProfile()}
                  >
                    {t("settings.externalMcp.form.save")}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <div className="external-mcp-toolbar">
              <span />
              <Button size="small" disabled={busyAction !== null} onClick={handleOpenCreateForm}>
                <ActionIcon name="add" />
                <span>{t("settings.externalMcp.newProfile")}</span>
              </Button>
            </div>
          )}
        </SettingsGroup>

        <SettingsGroup
          title={t("settings.externalMcp.audit.group")}
          description={t("settings.externalMcp.audit.description")}
        >
          {auditEntries.length === 0 ? (
            <div className="external-mcp-empty">{t("settings.externalMcp.audit.empty")}</div>
          ) : (
            <ul className="external-mcp-audit-list">
              {auditEntries.map((entry) => (
                <li key={entry.id} className="external-mcp-audit-row">
                  <div className="external-mcp-audit-main">
                    <code>{entry.toolName}</code>
                    <span>{profileNameById.get(entry.profileId) ?? entry.profileId}</span>
                    <span className="external-mcp-status-meta">
                      {t("settings.externalMcp.audit.tablesCount", { count: entry.tableCount })}
                    </span>
                  </div>
                  <div className="external-mcp-audit-meta">
                    <span
                      className="external-mcp-status-pill"
                      data-tone={auditStatusTone(entry.status)}
                    >
                      {formatAuditStatus(entry.status)}
                    </span>
                    <span>{formatDate(entry.createdAt, locale, dateTimeFormat)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className="external-mcp-toolbar">
            <span />
            <div className="setting-action-row">
              <Button
                size="small"
                disabled={busyAction !== null}
                busy={busyAction === "refresh-audit"}
                onClick={() => void handleRefreshAudit()}
              >
                <ActionIcon name="refresh" />
                <span>{t("settings.externalMcp.audit.refresh")}</span>
              </Button>
              <Button
                size="small"
                variant="danger"
                disabled={busyAction !== null || auditEntries.length === 0}
                busy={busyAction === "clear-audit"}
                onClick={() => void handleClearAudit()}
              >
                {t("settings.externalMcp.audit.clear")}
              </Button>
            </div>
          </div>
        </SettingsGroup>
      </SettingsSection>
    </div>
  );
}
