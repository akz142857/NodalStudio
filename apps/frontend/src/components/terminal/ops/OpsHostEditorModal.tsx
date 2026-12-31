import { DialogGrip } from "../../../design-system/DialogGrip";
import { useRef, useState, type FormEvent } from "react";
import "../../../design-system/forms.css";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n, type Translate } from "../../../i18n";
import type {
  HostTunnelRuntime,
  OpsSshAuth,
  OpsTag,
  PortForwardKind,
  PortForwardRule,
  SaveSshHostInput,
  SshHostProfile,
  SshTestResult,
} from "../../../platform/ops";
import { ActionIcon } from "../../ActionIcon";
import { OpsAgentRecovery, type RecoveryAuth } from "./OpsAgentRecovery";
import { AuthHint, VerifiedKeys } from "./OpsAgentModal";
import { agentFailureMessage, isTunnelActive, resolveHostColor } from "./ops-store";

export type OpsHostEditorTab = "connection" | "tunnels" | "behavior" | "details";

export interface AgentRetry {
  revision: number;
  ruleIds: string[];
  error?: string;
}

// Host state can remain "connected" throughout a sibling tunnel's failed retry.
function retryStatus(t: Translate, retry: AgentRetry, runtime?: HostTunnelRuntime) {
  if (retry.error === "retryOffline") return t("ops.recovery.offline");
  if (retry.error === "retrySuperseded") return t("ops.recovery.superseded");
  if (retry.error) return t("ops.recovery.retryFailed", { reason: retry.error });
  if (!runtime || runtime.revision === retry.revision) return t("ops.recovery.retrying");
  const connected = runtime.connectedRuleIds ?? (runtime.state === "connected" ? runtime.activeRuleIds : []);
  if (retry.ruleIds.some((id) => runtime.activeRuleIds.includes(id) && !connected.includes(id))) {
    return t("ops.recovery.retrying");
  }
  return t("ops.recovery.result", {
    count: retry.ruleIds.filter((id) => connected.includes(id)).length, total: retry.ruleIds.length,
  });
}

export interface OpsHostEditorModalProps {
  initialHost?: SshHostProfile;
  initialAuth?: RecoveryAuth;
  sandboxed?: boolean;
  initialTab?: OpsHostEditorTab | "config";
  defaultTagId?: string;
  tags: OpsTag[];
  allHosts: SshHostProfile[];
  runtime?: HostTunnelRuntime;
  retry?: AgentRetry;
  onPickPrivateKey: () => Promise<string | null>;
  onSave: (input: SaveSshHostInput) => Promise<void>;
  onManageKeys?: () => void;
  onTestHost?: (input: SaveSshHostInput) => Promise<SshTestResult>;
  onToggleTunnel?: (host: SshHostProfile) => void;
  onCopySshCommand?: (host: SshHostProfile, includeTunnels: boolean) => void;
  onClose: () => void;
}

function TunnelTextField({ label, value, name = false, onChange }: {
  label: string;
  value: string;
  name?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <span className={name ? "ops-tunnel-field ops-tunnel-name-input" : "ops-tunnel-field ops-tunnel-host-input"}>
      <span aria-hidden="true">{value}</span>
      <textarea
        rows={1}
        aria-label={label}
        placeholder={name ? label : undefined}
        title={value || undefined}
        value={value}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
          }
        }}
        onChange={(event) => {
          // Wrapping is visual only. Keep pasted and dropped text single-line too.
          const field = event.currentTarget;
          const text = field.value.replace(/[\r\n\u2028\u2029]/g, "");
          if (text !== field.value) {
            const caret = field.selectionStart - (field.value.length - text.length);
            field.value = text;
            field.setSelectionRange(caret, caret);
          }
          onChange(text);
        }}
      />
    </span>
  );
}

function translateOptional(t: Translate, key: string, fallback: string): string {
  const translated = (t as (k: string) => string)(key);
  return translated === key ? fallback : translated;
}

const CUSTOM_PROXY_VALUE = "__custom__";

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-" + Math.random().toString(16).slice(2, 14).padEnd(12, "0");
}

function emptyHost(sandboxed: boolean, defaultTagId?: string): SshHostProfile {
  return {
    id: makeUuid(),
    name: "",
    host: "",
    port: 22,
    username: "root",
    auth: sandboxed ? "privateKey" : "agent",
    privateKeyPath: "",
    proxyJumpHostId: null,
    proxyJumpRaw: "",
    tagIds: defaultTagId ? [defaultTagId] : [],
    pinned: false,
    autoConnectTunnels: false,
    autoReconnect: true,
    autoReconnectShell: false,
    notifyOnStatusChange: false,
    remoteShellIntegration: "off",
    tunnels: [],
    hasSavedSecret: false,
    credentialNeedsRebind: false,
  };
}

function nextFreePort(
  rules: readonly PortForwardRule[],
  kind: PortForwardKind,
  fallback: number,
): number {
  const used = new Set(
    rules
      .filter((r) => (kind === "remote" ? r.kind === "remote" : r.kind !== "remote"))
      .map((r) => r.bindPort),
  );
  let port = fallback;
  while (used.has(port) && port < 65535) {
    port += 1;
  }
  return port;
}

function newRule(kind: PortForwardKind, existing: readonly PortForwardRule[]): PortForwardRule {
  if (kind === "dynamic") {
    return {
      id: makeUuid(),
      name: "SOCKS5",
      kind,
      enabled: true,
      bindHost: "127.0.0.1",
      bindPort: nextFreePort(existing, "dynamic", 1080),
      targetHost: null,
      targetPort: null,
    };
  }
  if (kind === "remote") {
    return {
      id: makeUuid(),
      name: "",
      kind,
      enabled: true,
      bindHost: "127.0.0.1",
      bindPort: nextFreePort(existing, "remote", 8080),
      targetHost: "127.0.0.1",
      targetPort: 3000,
    };
  }
  const localPort = nextFreePort(existing, "local", 6002);
  return {
    id: makeUuid(),
    name: "",
    kind,
    enabled: true,
    bindHost: "127.0.0.1",
    bindPort: localPort,
    targetHost: "127.0.0.1",
    targetPort: localPort,
  };
}

function resolveInitialTab(
  initialTab: OpsHostEditorTab | "config" | undefined,
  isEditing: boolean,
): OpsHostEditorTab {
  if (!initialTab || initialTab === "config") return "connection";
  if (initialTab === "details" && !isEditing) return "connection";
  return initialTab;
}

export function OpsHostEditorModal({
  initialHost,
  initialAuth,
  sandboxed = false,
  initialTab = "connection",
  defaultTagId,
  tags,
  allHosts,
  runtime,
  retry,
  onPickPrivateKey,
  onSave,
  onManageKeys,
  onTestHost,
  onToggleTunnel,
  onCopySshCommand,
  onClose,
}: OpsHostEditorModalProps) {
  const { t } = useI18n();
  const isEditing = Boolean(initialHost);
  const [activeTab, setActiveTab] = useState<OpsHostEditorTab>(() =>
    resolveInitialTab(initialTab, isEditing),
  );
  const [draft, setDraft] = useState<SshHostProfile>(() =>
    initialHost && initialAuth ? { ...initialHost, auth: initialAuth }
      : initialHost ?? emptyHost(sandboxed, defaultTagId),
  );
  const [portText, setPortText] = useState(() => String(initialHost?.port ?? 22));
  const [useCustomProxy, setUseCustomProxy] = useState(
    () => Boolean(!initialHost?.proxyJumpHostId && initialHost?.proxyJumpRaw?.trim()),
  );
  const [secret, setSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);
  const [saving, setSaving] = useState(false);
  const [retryNotice, setRetryNotice] = useState(retry);
  const secretInput = useRef<HTMLInputElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SshTestResult | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  const testRevision = useRef(0);
  function resetTest() {
    testRevision.current += 1;
    setTestResult(undefined);
  }

  const jumpCandidates = allHosts.filter((item) => item.id !== draft.id);
  const running = isTunnelActive(runtime);
  const state = runtime?.state ?? "disconnected";
  const headerColor = resolveHostColor(draft, tags);
  const diagnosis = initialHost && agentFailureMessage(t, initialHost, runtime);
  const retryRevision = diagnosis && initialHost && draft.auth !== "agent"
    && draft.host.trim().toLowerCase() === initialHost.host.toLowerCase()
    && Number(portText) === initialHost.port && draft.username.trim() === initialHost.username
    && draft.proxyJumpHostId === initialHost.proxyJumpHostId
    && (useCustomProxy ? draft.proxyJumpRaw?.trim() : "") === (initialHost.proxyJumpRaw ?? "")
    && draft.autoReconnect === initialHost.autoReconnect
    && draft.autoReconnectShell === initialHost.autoReconnectShell
    && draft.tunnels === initialHost.tunnels
    ? runtime?.revision : undefined;

  function switchAuth(auth: OpsSshAuth) {
    if (draft.auth !== auth) {
      // A login password must never become a key passphrase, or vice versa.
      setSecret("");
      setClearSecret(false);
      updateDraft({ auth }, true);
    }
    setError(undefined);
    setActiveTab("connection");
    window.requestAnimationFrame(() => {
      if (auth === "password") secretInput.current?.focus();
      if (auth === "privateKey") keyInput.current?.focus();
    });
  }

  const recovery = diagnosis && initialHost && draft.auth === "agent" && (
    <OpsAgentRecovery host={initialHost} runtime={runtime} disabled={saving} onSwitch={switchAuth} />
  );

  const proxySelectValue = draft.proxyJumpHostId
    ? draft.proxyJumpHostId
    : useCustomProxy
      ? CUSTOM_PROXY_VALUE
      : "";

  function updateDraft(patch: Partial<SshHostProfile>, clearTest = false) {
    setDraft((prev) => ({ ...prev, ...patch }));
    if (clearTest) resetTest();
  }

  function buildNormalizedInput():
    | SaveSshHostInput
    | { validationError: string; targetTab: OpsHostEditorTab } {
    const trimmedHost = draft.host.trim();
    if (!trimmedHost) {
      return { validationError: t("ops.editor.hostRequired"), targetTab: "connection" };
    }
    const trimmedUser = draft.username.trim();
    if (!trimmedUser) {
      return { validationError: t("ops.editor.usernameRequired"), targetTab: "connection" };
    }
    const parsedPort = Number.parseInt(portText.trim(), 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return { validationError: t("ops.editor.portInvalid"), targetTab: "connection" };
    }
    if (sandboxed && !draft.knownHostsPath) {
      return { validationError: t("ops.editor.knownHostsRequired"), targetTab: "connection" };
    }
    if (retryRevision !== undefined && draft.auth === "password" && !secret) {
      return { validationError: t("ops.recovery.passwordRequired"), targetTab: "connection" };
    }
    if (retryRevision !== undefined && draft.auth === "privateKey" && !draft.privateKeyPath?.trim()) {
      return { validationError: t("ops.recovery.keyRequired"), targetTab: "connection" };
    }
    const trimmedName = draft.name.trim() || `${trimmedUser}@${trimmedHost}`;
    const profile: SshHostProfile = {
      ...draft,
      name: trimmedName,
      host: trimmedHost,
      port: parsedPort,
      username: trimmedUser,
      privateKeyPath: draft.auth === "privateKey" ? (draft.privateKeyPath?.trim() || null) : null,
      proxyJumpHostId: sandboxed ? null : (draft.proxyJumpHostId || null),
      proxyJumpRaw:
        !sandboxed && !draft.proxyJumpHostId && useCustomProxy ? (draft.proxyJumpRaw?.trim() || null) : null,
      tunnels: draft.tunnels.map((rule) => ({
        ...rule,
        name: rule.name.trim(),
        bindHost: rule.bindHost.trim() || "127.0.0.1",
        targetHost: rule.kind === "dynamic" ? null : (rule.targetHost?.trim() || "127.0.0.1"),
        targetPort: rule.kind === "dynamic" ? null : (rule.targetPort ?? null),
      })),
    };
    return {
      profile,
      secret: secret || undefined,
      clearSecret,
    };
  }

  async function pickSshFile(field: "privateKeyPath" | "knownHostsPath") {
    try {
      const path = await onPickPrivateKey();
      if (path) {
        updateDraft({ [field]: path }, true);
        setError(undefined);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleTestConnection() {
    if (!onTestHost || testing) return;
    setError(undefined);
    const built = buildNormalizedInput();
    if ("validationError" in built) {
      setActiveTab(built.targetTab);
      setTestResult({
        ok: false,
        latencyMs: 0,
        message: built.validationError,
      });
      return;
    }
    setTesting(true);
    resetTest();
    const revision = testRevision.current;
    try {
      const result = await onTestHost(built);
      if (revision === testRevision.current) setTestResult(result);
    } catch (err) {
      if (revision !== testRevision.current) return;
      setTestResult({
        ok: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  }

  function toggleTag(tagId: string) {
    setDraft((prev) => ({
      ...prev,
      tagIds: prev.tagIds.includes(tagId)
        ? prev.tagIds.filter((id) => id !== tagId)
        : [...prev.tagIds, tagId],
    }));
  }

  function addRule(kind: PortForwardKind) {
    setDraft((prev) => ({
      ...prev,
      tunnels: [...prev.tunnels, newRule(kind, prev.tunnels)],
    }));
  }

  function updateRule(ruleId: string, patch: Partial<PortForwardRule>) {
    setDraft((prev) => ({
      ...prev,
      tunnels: prev.tunnels.map((rule) => (rule.id === ruleId ? { ...rule, ...patch } : rule)),
    }));
  }

  function removeRule(ruleId: string) {
    setDraft((prev) => ({
      ...prev,
      tunnels: prev.tunnels.filter((rule) => rule.id !== ruleId),
    }));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving || testing) return;
    setError(undefined);

    const built = buildNormalizedInput();
    if ("validationError" in built) {
      setActiveTab(built.targetTab);
      setError(built.validationError);
      return;
    }

    const seenLocalBinds = new Set<string>();
    for (const rule of built.profile.tunnels) {
      if (rule.bindPort < 1 || rule.bindPort > 65535) {
        setActiveTab("tunnels");
        setError(t("ops.editor.portInvalid"));
        return;
      }
      if (rule.kind !== "dynamic") {
        const tp = rule.targetPort ?? 0;
        if (tp < 1 || tp > 65535) {
          setActiveTab("tunnels");
          setError(t("ops.editor.portInvalid"));
          return;
        }
      }
      if (rule.enabled && rule.kind !== "remote") {
        const key = `${rule.bindHost}:${rule.bindPort}`;
        if (seenLocalBinds.has(key)) {
          setActiveTab("tunnels");
          setError(
            t("ops.editor.duplicateLocalPort", {
              value0: rule.bindHost,
              value1: rule.bindPort,
            }),
          );
          return;
        }
        seenLocalBinds.add(key);
      }
    }

    setSaving(true);
    try {
      if (retryRevision !== undefined) {
        await onSave({ ...built, retryAgentRevision: retryRevision });
      } else {
        await onSave(built);
        onClose();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message === "retryHostChanged" ? t("ops.recovery.hostChanged")
        : message === "retryPasswordRequired" ? t("ops.recovery.passwordRequired") : message);
    } finally {
      setSaving(false);
    }
  }

  const localRules = draft.tunnels.filter((rule) => rule.kind === "local");
  const remoteRules = draft.tunnels.filter((rule) => rule.kind === "remote");
  const dynamicRules = draft.tunnels.filter((rule) => rule.kind === "dynamic");

  return (
    <ModalSurface
      label={t(isEditing ? "ops.editor.editTitle" : "ops.editor.createTitle")}
      onDismiss={() => { if (!saving) onClose(); }}
    >
      <div
        className="ops-modal-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !saving) onClose();
        }}
      >
        <div className="ops-modal ops-modal-tabbed ds-surface">
          <header className="ops-modal-header">
            <div className="ops-modal-heading">
              <span
                className="ops-modal-icon-badge"
                data-color={headerColor !== "none" ? headerColor : undefined}
                aria-hidden="true"
              >
                <ActionIcon name="server" />
              </span>
              <h2>{t(isEditing ? "ops.editor.editTitle" : "ops.editor.createTitle")}</h2>
            </div>

            <button
              type="button"
              className="ops-modal-close"
              disabled={saving}
              aria-label={t("terminal.menu.close")}
              onClick={onClose}
            >
              <ActionIcon name="close" />
            </button>
          </header>

          <nav className="ops-modal-tabbar" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "connection"}
              className="ops-modal-tab"
              data-active={activeTab === "connection" || undefined}
              onClick={() => setActiveTab("connection")}
            >
              {t("ops.editor.tabConnection")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "tunnels"}
              className="ops-modal-tab"
              data-active={activeTab === "tunnels" || undefined}
              onClick={() => setActiveTab("tunnels")}
            >
              <span>{t("ops.editor.tabTunnels")}</span>
              {draft.tunnels.length > 0 && (
                <span className="ops-tab-count-pill">{draft.tunnels.length}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "behavior"}
              className="ops-modal-tab"
              data-active={activeTab === "behavior" || undefined}
              onClick={() => setActiveTab("behavior")}
            >
              {t("ops.editor.tabBehavior")}
            </button>
            {isEditing && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "details"}
                className="ops-modal-tab"
                data-active={activeTab === "details" || undefined}
                onClick={() => setActiveTab("details")}
              >
                {t("ops.editor.tabDetails")}
              </button>
            )}
          </nav>

          {activeTab === "details" && initialHost ? (
            <div className="ops-modal-form">
              <div className="ops-modal-body ops-details-body">
                <div className="ops-details-summary-card">
                  <div className="ops-details-endpoint">
                    <span className="ops-host-status-dot" data-state={state} />
                    <div>
                      <strong>{initialHost.name}</strong>
                      <span>{`${initialHost.username}@${initialHost.host}:${initialHost.port}`}</span>
                    </div>
                  </div>
                  <div className="ops-details-actions">
                    {onToggleTunnel && initialHost.tunnels.length > 0 && (
                      <Button
                        type="button"
                        size="small"
                        variant={running ? "secondary" : "primary"}
                        onClick={() => {
                          setRetryNotice(undefined);
                          onToggleTunnel(initialHost);
                        }}
                      >
                        {t(running ? "ops.menu.disconnectTunnels" : "ops.menu.connectTunnels")}
                      </Button>
                    )}
                    {onCopySshCommand && (
                      <Button
                        type="button"
                        size="small"
                        onClick={() => onCopySshCommand(initialHost, true)}
                      >
                        <ActionIcon name="copy" />
                        {t("ops.menu.copyTunnelCommand")}
                      </Button>
                    )}
                  </div>
                </div>

                {retryNotice && (
                  <div className={retryNotice.error ? "ops-modal-error" : "ops-section-hint"}
                    role={retryNotice.error ? "alert" : "status"}>
                    {retryStatus(t, retryNotice, runtime)}
                  </div>
                )}
                {recovery}
                {running && <VerifiedKeys tunnel fingerprints={runtime?.authenticatedKeys} />}
                {!diagnosis && !retryNotice?.error && runtime?.lastError && (!retryNotice || runtime.revision !== retryNotice.revision) && (
                  <div className="ops-modal-error" role="alert">
                    {runtime.lastError} <AuthHint auth={initialHost.auth} message={runtime.lastError} />
                  </div>
                )}

                <div className="ops-details-logs-section">
                  <h3>{t("ops.editor.diagnosticLogs")}</h3>
                  <pre className="ops-details-logs">
                    {runtime?.recentLogs.length
                      ? runtime.recentLogs.join("\n")
                      : t("ops.editor.noLogsYet")}
                  </pre>
                </div>
              </div>

              <footer className="ops-modal-footer">
                <Button type="button" onClick={onClose}>
                  {t("terminal.menu.close")}
                </Button>
              </footer>
            </div>
          ) : (
            <form className="ops-modal-form" noValidate onSubmit={(event) => void handleSubmit(event)}>
              {activeTab === "tunnels" && (
                <div className="ops-tunnels-toolbar">
                  <p className="ops-section-hint">{t("ops.editor.tunnelsHint")}</p>
                  <div className="ops-tunnel-add-buttons">
                    <Button type="button" size="small" onClick={() => addRule("local")}>
                      <span className="ops-tunnel-kind-badge" data-kind="local" aria-hidden="true">
                        L
                      </span>
                      {t("ops.editor.addLocal")}
                    </Button>
                    <Button type="button" size="small" onClick={() => addRule("remote")}>
                      <span className="ops-tunnel-kind-badge" data-kind="remote" aria-hidden="true">
                        R
                      </span>
                      {t("ops.editor.addRemote")}
                    </Button>
                    <Button type="button" size="small" onClick={() => addRule("dynamic")}>
                      <span
                        className="ops-tunnel-kind-badge"
                        data-kind="dynamic"
                        aria-hidden="true"
                      >
                        D
                      </span>
                      {t("ops.editor.addDynamic")}
                    </Button>
                  </div>
                </div>
              )}

              <div className="ops-modal-body">
                {error && (
                  <div className="ops-modal-error" role="alert">
                    {error}
                  </div>
                )}

                {activeTab === "connection" && recovery}
                {activeTab === "connection" && (
                  <div className="ops-form-card">
                    <label className="ops-field">
                      <span>{t("ops.editor.name")}</span>
                      <input
                        data-modal-focus={initialAuth ? undefined : true}
                        type="text"
                        placeholder={t("ops.editor.namePlaceholder")}
                        value={draft.name}
                        onChange={(event) => updateDraft({ name: event.target.value })}
                      />
                    </label>

                    <div className="ops-host-port-row">
                      <label className="ops-field">
                        <span>{t("ops.editor.host")}</span>
                        <input
                          type="text"
                          required
                          placeholder="64.23.157.26"
                          value={draft.host}
                          onChange={(event) => updateDraft({ host: event.target.value }, true)}
                        />
                      </label>

                      <label className="ops-field">
                        <span>{t("ops.editor.port")}</span>
                        <input
                          type="number"
                          className="ops-port-input"
                          min={1}
                          max={65535}
                          required
                          value={portText}
                          onChange={(event) => {
                            setPortText(event.target.value);
                            resetTest();
                          }}
                        />
                      </label>
                    </div>

                    <div className="ops-form-grid">
                      <label className="ops-field">
                        <span>{t("ops.editor.username")}</span>
                        <input
                          type="text"
                          required
                          placeholder="root"
                          value={draft.username}
                          onChange={(event) => updateDraft({ username: event.target.value }, true)}
                        />
                      </label>

                      <label className="ops-field">
                        <span>{t("ops.editor.auth")}</span>
                        <select
                          className="ds-select"
                          value={draft.auth}
                          onChange={(event) => switchAuth(event.target.value as OpsSshAuth)}
                        >
                          {!sandboxed && <option value="agent">{t("ops.editor.authAgent")}</option>}
                          <option value="privateKey">{t("ops.editor.authPrivateKey")}</option>
                          <option value="password">{t("ops.editor.authPassword")}</option>
                        </select>
                      </label>
                    </div>

                    {onManageKeys && draft.auth !== "password" && (
                      <div>
                        <Button size="small" onClick={onManageKeys}>
                          <ActionIcon name="key" />{t("ops.keys.title")}
                        </Button>
                      </div>
                    )}

                    {draft.auth === "privateKey" && (
                      <div className="ops-key-row">
                        <label className="ops-field ops-field-grow">
                          <span>{t("ops.editor.privateKeyPath")}</span>
                          <input
                            type="text"
                            data-modal-focus={initialAuth === "privateKey" ? true : undefined}
                            ref={keyInput}
                            placeholder="~/.ssh/id_ed25519"
                            readOnly={sandboxed}
                            value={draft.privateKeyPath ?? ""}
                            onChange={(event) =>
                              updateDraft({ privateKeyPath: event.target.value }, true)
                            }
                          />
                        </label>
                        <Button
                          type="button"
                          onClick={() => void pickSshFile("privateKeyPath")}
                        >
                          {t("ops.editor.chooseKey")}
                        </Button>
                      </div>
                    )}

                    {sandboxed && (
                      <div className="ops-key-row">
                        <label className="ops-field ops-field-grow">
                          <span>{t("ops.editor.knownHosts")}</span>
                          <input type="text" readOnly value={draft.knownHostsPath ?? ""} />
                        </label>
                        <Button type="button" onClick={() => void pickSshFile("knownHostsPath")}>
                          {t("ops.editor.chooseKnownHosts")}
                        </Button>
                      </div>
                    )}

                    {draft.auth !== "agent" && draft.credentialNeedsRebind && !clearSecret && !secret && (
                      <div className="ops-modal-error" role="status" data-rebind-notice="true">
                        {draft.auth === "password"
                          ? translateOptional(
                              t,
                              "ops.editor.credentialRebindNoticePassword",
                              "A saved password from an earlier version must be re-entered and saved to bind it to this host, port, username, and ProxyJump settings.",
                            )
                          : translateOptional(
                              t,
                              "ops.editor.credentialRebindNoticePassphrase",
                              "A saved key passphrase from an earlier version must be re-entered and saved to bind it to this host, port, username, and key file (or clear it if no passphrase is needed).",
                            )}
                      </div>
                    )}

                    {draft.auth !== "agent" && (
                      <div className="ops-key-row">
                        <label className="ops-field ops-field-grow">
                          <span>
                            {t(
                              draft.auth === "password"
                                ? "ops.editor.password"
                                : "ops.editor.passphrase",
                            )}
                          </span>
                          <input
                            data-modal-focus={initialAuth === "password" ? true : undefined}
                            ref={secretInput}
                            type="password"
                            autoComplete="new-password"
                            placeholder={
                              draft.credentialNeedsRebind && !clearSecret
                                ? translateOptional(
                                    t,
                                    "ops.editor.secretRebindPlaceholder",
                                    "Re-enter credential to bind to this host",
                                  )
                                : draft.hasSavedSecret && !clearSecret
                                  ? t("ops.editor.secretSavedPlaceholder")
                                  : t("ops.editor.secretPlaceholder")
                            }
                            value={secret}
                            onChange={(event) => {
                              setSecret(event.target.value);
                              resetTest();
                              if (event.target.value) setClearSecret(false);
                            }}
                          />
                        </label>
                        {(draft.hasSavedSecret || draft.credentialNeedsRebind) && !clearSecret && (
                          <Button
                            type="button"
                            variant="ghost"
                            onClick={() => {
                              setSecret("");
                              setClearSecret(true);
                              resetTest();
                            }}
                          >
                            {t("ops.editor.clearSecret")}
                          </Button>
                        )}
                      </div>
                    )}

                    {!sandboxed && (
                      <div className={useCustomProxy ? "ops-form-grid" : "ops-proxy-single-row"}>
                        <label className="ops-field">
                          <span>{t("ops.editor.proxyJump")}</span>
                          <select
                            className="ds-select"
                            value={proxySelectValue}
                            onChange={(event) => {
                              const val = event.target.value;
                              if (val === CUSTOM_PROXY_VALUE) {
                                setUseCustomProxy(true);
                                updateDraft({ proxyJumpHostId: null }, true);
                              } else if (val === "") {
                                setUseCustomProxy(false);
                                updateDraft({ proxyJumpHostId: null, proxyJumpRaw: "" }, true);
                              } else {
                                setUseCustomProxy(false);
                                updateDraft({ proxyJumpHostId: val, proxyJumpRaw: "" }, true);
                              }
                            }}
                          >
                            <option value="">{t("ops.editor.proxyJumpNone")}</option>
                            {jumpCandidates.map((candidate) => (
                              <option key={candidate.id} value={candidate.id}>
                                {`${candidate.name} (${candidate.username}@${candidate.host})`}
                              </option>
                            ))}
                            <option value={CUSTOM_PROXY_VALUE}>
                              {t("ops.editor.proxyJumpCustom")}
                            </option>
                          </select>
                        </label>

                        {useCustomProxy && (
                          <label className="ops-field">
                            <span>{t("ops.editor.proxyJumpRaw")}</span>
                            <input
                              type="text"
                              placeholder="bastion@10.0.0.1:22"
                              value={draft.proxyJumpRaw ?? ""}
                              onChange={(event) =>
                                updateDraft({ proxyJumpRaw: event.target.value }, true)
                              }
                            />
                          </label>
                        )}
                      </div>
                    )}

                    {tags.length > 0 && (
                      <div className="ops-tag-picker-block">
                        <span className="ops-field-caption">{t("ops.editor.tags")}</span>
                        <div className="ops-tag-chips">
                          {tags.map((tag) => {
                            const selected = draft.tagIds.includes(tag.id);
                            return (
                              <button
                                key={tag.id}
                                type="button"
                                className="ops-tag-chip"
                                data-color={tag.color !== "none" ? tag.color : undefined}
                                aria-pressed={selected}
                                onClick={() => toggleTag(tag.id)}
                              >
                                <ActionIcon name={tag.icon} />
                                <span>{tag.name}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {activeTab === "tunnels" &&
                  (draft.tunnels.length === 0 ? (
                    <div className="ops-tunnels-empty-card">
                      <ActionIcon name="tunnel" />
                      <p>{t("ops.editor.noTunnelsConfigured")}</p>
                    </div>
                  ) : (
                    <div className="ops-tunnel-groups">
                      {[
                        {
                          kind: "local" as const,
                          title: t("ops.editor.localForwarding"),
                          rules: localRules,
                        },
                        {
                          kind: "remote" as const,
                          title: t("ops.editor.remoteForwarding"),
                          rules: remoteRules,
                        },
                        {
                          kind: "dynamic" as const,
                          title: t("ops.editor.dynamicForwarding"),
                          rules: dynamicRules,
                        },
                      ]
                        .filter((group) => group.rules.length > 0)
                        .map((group) => (
                          <div key={group.kind} className="ops-tunnel-group">
                            <div className="ops-tunnel-group-title">
                              <span
                                className="ops-tunnel-kind-badge"
                                data-kind={group.kind}
                                aria-hidden="true"
                              >
                                {group.kind === "local" ? "L" : group.kind === "remote" ? "R" : "D"}
                              </span>
                              <span>{group.title}</span>
                              <span className="ops-group-count">{group.rules.length}</span>
                            </div>
                            {group.rules.map((rule) => (
                              <div key={rule.id} className="ops-tunnel-rule-row">
                                <input
                                  type="checkbox"
                                  className="ops-tunnel-chip-check"
                                  checked={rule.enabled}
                                  aria-label={t("ops.toggleTunnelRule", {
                                    value0: rule.name || group.title,
                                  })}
                                  onChange={(event) =>
                                    updateRule(rule.id, { enabled: event.target.checked })
                                  }
                                />
                                <TunnelTextField
                                  label={t("ops.editor.ruleNamePlaceholder")}
                                  name
                                  value={rule.name}
                                  onChange={(value) => updateRule(rule.id, { name: value })}
                                />
                                <div className="ops-tunnel-mapping">
                                  <span className="ops-tunnel-endpoint-tag">
                                    {t(
                                      rule.kind === "remote"
                                        ? "ops.editor.fromRemote"
                                        : "ops.editor.fromLocal",
                                    )}
                                  </span>
                                  <TunnelTextField
                                    label={t("ops.editor.bindHost")}
                                    value={rule.bindHost}
                                    onChange={(value) => updateRule(rule.id, { bindHost: value })}
                                  />
                                  <span className="ops-tunnel-colon">:</span>
                                  <input
                                    type="number"
                                    className="ops-tunnel-port-input"
                                    aria-label={t("ops.editor.bindPort")}
                                    min={1}
                                    max={65535}
                                    value={rule.bindPort || ""}
                                    onChange={(event) =>
                                      updateRule(rule.id, {
                                        bindPort: Number.parseInt(event.target.value, 10) || 0,
                                      })
                                    }
                                  />

                                  {rule.kind !== "dynamic" && (
                                    <>
                                      <span className="ops-tunnel-arrow" aria-hidden="true">
                                        →
                                      </span>
                                      <span className="ops-tunnel-endpoint-tag">
                                        {t(
                                          rule.kind === "remote"
                                            ? "ops.editor.toLocal"
                                            : "ops.editor.toTarget",
                                        )}
                                      </span>
                                      <TunnelTextField
                                        label={t("ops.editor.targetHost")}
                                        value={rule.targetHost ?? "127.0.0.1"}
                                        onChange={(value) => updateRule(rule.id, { targetHost: value })}
                                      />
                                      <span className="ops-tunnel-colon">:</span>
                                      <input
                                        type="number"
                                        className="ops-tunnel-port-input"
                                        aria-label={t("ops.editor.targetPort")}
                                        min={1}
                                        max={65535}
                                        value={rule.targetPort || ""}
                                        onChange={(event) =>
                                          updateRule(rule.id, {
                                            targetPort: Number.parseInt(event.target.value, 10) || 0,
                                          })
                                        }
                                      />
                                    </>
                                  )}
                                </div>

                                <button
                                  type="button"
                                  className="ops-rule-delete-btn"
                                  aria-label={t("ops.editor.removeRule")}
                                  onClick={() => removeRule(rule.id)}
                                >
                                  <ActionIcon name="trash" />
                                </button>
                              </div>
                            ))}
                          </div>
                        ))}
                    </div>
                  ))}

                {activeTab === "behavior" && (
                  <div className="settings-group-content ops-behavior-group">
                    <label className="setting-row setting-toggle ops-setting-row">
                      <span>
                        <strong>{t("ops.editor.autoConnect")}</strong>
                        <small>{t("ops.editor.autoConnectDesc")}</small>
                      </span>
                      <input
                        type="checkbox"
                        className="ds-switch"
                        checked={draft.autoConnectTunnels}
                        onChange={(event) =>
                          updateDraft({ autoConnectTunnels: event.target.checked })
                        }
                      />
                    </label>

                    <label className="setting-row setting-toggle ops-setting-row">
                      <span>
                        <strong>{t("ops.editor.autoReconnect")}</strong>
                        <small>{t("ops.editor.autoReconnectDesc")}</small>
                      </span>
                      <input
                        type="checkbox"
                        className="ds-switch"
                        checked={draft.autoReconnect}
                        onChange={(event) => updateDraft({ autoReconnect: event.target.checked })}
                      />
                    </label>

                    <label className="setting-row setting-toggle ops-setting-row">
                      <span>
                        <strong>{t("ops.editor.autoReconnectShell")}</strong>
                        <small>{t("ops.editor.autoReconnectShellDesc")}</small>
                      </span>
                      <input
                        type="checkbox"
                        className="ds-switch"
                        checked={draft.autoReconnectShell === true}
                        onChange={(event) => updateDraft({ autoReconnectShell: event.target.checked })}
                      />
                    </label>

                    <label className="setting-row setting-toggle ops-setting-row">
                      <span>
                        <strong>{t("ops.editor.notifyStatus")}</strong>
                        <small>{t("ops.editor.notifyStatusDesc")}</small>
                      </span>
                      <input
                        type="checkbox"
                        className="ds-switch"
                        checked={draft.notifyOnStatusChange}
                        onChange={(event) =>
                          updateDraft({ notifyOnStatusChange: event.target.checked })
                        }
                      />
                    </label>

                    <label className="setting-row setting-toggle ops-setting-row">
                      <span>
                        <strong>{t("ops.editor.remoteShellIntegration")}</strong>
                        <small>{t("ops.editor.remoteShellIntegrationDesc")}</small>
                      </span>
                      <input
                        type="checkbox"
                        className="ds-switch"
                        checked={draft.remoteShellIntegration === "sessionOnly"}
                        onChange={(event) =>
                          updateDraft({
                            remoteShellIntegration: event.target.checked ? "sessionOnly" : "off",
                          })
                        }
                      />
                    </label>
                  </div>
                )}
              </div>

              {testResult && (
                <div
                  className="ops-test-banner"
                  data-status={testResult.ok ? "ok" : "error"}
                  role={testResult.ok ? "status" : "alert"}
                >
                  <ActionIcon name={testResult.ok ? "check" : "warning"} />
                  <span>
                    {testResult.ok
                      ? testResult.remoteInfo
                        ? t("ops.editor.testSuccessWithInfo", {
                            value0: testResult.latencyMs,
                            value1: testResult.remoteInfo,
                          })
                        : t("ops.editor.testSuccess", { value0: testResult.latencyMs })
                      : t("ops.editor.testFailed", { value0: testResult.message })}{" "}
                    {testResult.ok
                      ? testResult.authenticatedKey && <VerifiedKeys fingerprints={[testResult.authenticatedKey]} />
                      : <AuthHint auth={draft.auth} message={testResult.message} />}
                  </span>
                </div>
              )}

              <footer className="ops-modal-footer">
                {onTestHost && (
                  <Button
                    type="button"
                    variant="secondary"
                    busy={testing}
                    disabled={saving || !draft.host.trim() || !draft.username.trim()}
                    onClick={() => void handleTestConnection()}
                  >
                    {t(testing ? "ops.editor.testingConnection" : "ops.editor.testConnection")}
                  </Button>
                )}
                <span className="ops-modal-footer-spacer" />
                <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>
                  {t("ops.cancel")}
                </Button>
                <Button type="submit" variant="primary" busy={saving} disabled={testing}>
                  {t(retryRevision !== undefined ? "ops.recovery.saveRetry" : "ops.save")}
                </Button>
              </footer>
            </form>
          )}
          <DialogGrip windowKey="ssh-host" minWidth={480} />
        </div>
      </div>
    </ModalSurface>
  );
}
