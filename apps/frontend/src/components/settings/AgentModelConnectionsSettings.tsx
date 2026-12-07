import { useCallback, useEffect, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import {
  clearAgentConnectionSecret,
  defaultEndpointForProvider,
  defaultModelsForProvider,
  extractEndpointHost,
  getAgentConnectionSecretStatuses,
  listAgentConnectionModels,
  parseAgentError,
  saveAgentConnectionSecret,
  testAgentConnection,
  type AgentProviderKind,
} from "../../platform/agent-models";
import { ActionIcon } from "../ActionIcon";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  deleteAgentConnection,
  generateAgentRecordId,
  listAgentConnections,
  saveAgentConnection,
} from "../code-view/agents/agent-storage";
import type { AgentConnectionRecord } from "../code-view/agents/agent-types";
import { SelectRow, SettingsGroup, SettingsSection, TextRow } from "./SettingsControls";
import "./agent-model-connections.css";

interface ConnectionDraft {
  id: string;
  isNew: boolean;
  name: string;
  provider: AgentProviderKind;
  endpoint: string;
  confirmedHost: string | null;
  defaultModel: string;
  availableModelsText: string;
  apiKeyInput: string;
  createdAt: string;
}

interface ProviderPreset {
  id: AgentProviderKind;
  monogram: string;
  label: string;
  subtitleKey: "settings.modelConnections.preset.openai"
    | "settings.modelConnections.preset.anthropic"
    | "settings.modelConnections.preset.gemini"
    | "settings.modelConnections.preset.openai_compatible";
  defaultName: string;
}

const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    monogram: "O",
    label: "OpenAI",
    subtitleKey: "settings.modelConnections.preset.openai",
    defaultName: "OpenAI",
  },
  {
    id: "anthropic",
    monogram: "C",
    label: "Claude (Anthropic)",
    subtitleKey: "settings.modelConnections.preset.anthropic",
    defaultName: "Claude",
  },
  {
    id: "gemini",
    monogram: "G",
    label: "Gemini",
    subtitleKey: "settings.modelConnections.preset.gemini",
    defaultName: "Gemini",
  },
  {
    id: "openai_compatible",
    monogram: "API",
    label: "OpenAI-compatible",
    subtitleKey: "settings.modelConnections.preset.openai_compatible",
    defaultName: "",
  },
];

function presetForProvider(provider: AgentProviderKind): ProviderPreset {
  return PROVIDER_PRESETS.find((p) => p.id === provider) ?? PROVIDER_PRESETS[3];
}

function emptyDraft(provider: AgentProviderKind = "openai"): ConnectionDraft {
  const models = defaultModelsForProvider(provider);
  const preset = presetForProvider(provider);
  return {
    id: generateAgentRecordId("conn"),
    isNew: true,
    name: preset.defaultName,
    provider,
    endpoint: defaultEndpointForProvider(provider),
    confirmedHost: null,
    defaultModel: models[0] ?? "",
    availableModelsText: models.join(", "),
    apiKeyInput: "",
    createdAt: new Date().toISOString(),
  };
}

function draftFromRecord(record: AgentConnectionRecord): ConnectionDraft {
  return {
    id: record.id,
    isNew: false,
    name: record.name,
    provider: record.provider,
    endpoint: record.endpoint,
    confirmedHost: record.confirmedHost,
    defaultModel: record.defaultModel,
    availableModelsText: record.availableModels.join(", "),
    apiKeyInput: "",
    createdAt: record.createdAt,
  };
}

export function AgentModelConnectionsSettings({ offlineMode }: { offlineMode: boolean }) {
  const { t } = useI18n();
  const [connections, setConnections] = useState<AgentConnectionRecord[]>([]);
  const [secretStatuses, setSecretStatuses] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<ConnectionDraft | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [hostReconfirmed, setHostReconfirmed] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const reload = useCallback(async () => {
    const list = await listAgentConnections();
    setConnections(list);
    if (list.length > 0) {
      const statuses = await getAgentConnectionSecretStatuses(list.map((c) => c.id));
      setSecretStatuses(statuses);
    } else {
      setSecretStatuses({});
    }
  }, []);

  useEffect(() => {
    let active = true;
    const load = async () => {
      const list = await listAgentConnections();
      if (!active) return;
      setConnections(list);
      if (list.length > 0) {
        const statuses = await getAgentConnectionSecretStatuses(list.map((c) => c.id));
        if (active) setSecretStatuses(statuses);
      } else {
        setSecretStatuses({});
      }
    };
    void load();
    const onChange = () => {
      void load();
    };
    window.addEventListener(AGENT_RECORDS_CHANGED_EVENT, onChange);
    return () => {
      active = false;
      window.removeEventListener(AGENT_RECORDS_CHANGED_EVENT, onChange);
    };
  }, []);

  const editingHasKey = editing ? Boolean(secretStatuses[editing.id]) : false;
  const currentHost = editing ? extractEndpointHost(editing.endpoint) : null;
  const hostChangedWithExistingKey = Boolean(
    editing
    && !editing.isNew
    && editingHasKey
    && currentHost
    && editing.confirmedHost?.toLowerCase() !== currentHost.toLowerCase()
    && !editing.apiKeyInput.trim(),
  );

  const configuredCount = connections.filter((c) => Boolean(secretStatuses[c.id])).length;

  function startCreate(provider: AgentProviderKind = "openai") {
    setFeedback(null);
    setHostReconfirmed(false);
    setAdvancedOpen(provider === "openai_compatible");
    setEditing(emptyDraft(provider));
  }

  function startEdit(record: AgentConnectionRecord) {
    setFeedback(null);
    setHostReconfirmed(false);
    setAdvancedOpen(
      record.provider === "openai_compatible"
      || record.endpoint !== defaultEndpointForProvider(record.provider),
    );
    setEditing(draftFromRecord(record));
  }

  function handleProviderChange(provider: AgentProviderKind) {
    if (!editing) return;
    const prevDefaults = defaultModelsForProvider(editing.provider);
    const nextModels = defaultModelsForProvider(provider);
    const nextEndpoint = defaultEndpointForProvider(provider);
    const prevPreset = presetForProvider(editing.provider);
    const nextPreset = presetForProvider(provider);
    setHostReconfirmed(false);
    if (provider === "openai_compatible") setAdvancedOpen(true);
    setEditing({
      ...editing,
      provider,
      name: editing.isNew && (!editing.name || editing.name === prevPreset.defaultName)
        ? nextPreset.defaultName
        : editing.name,
      endpoint: editing.isNew || editing.endpoint === defaultEndpointForProvider(editing.provider) ? nextEndpoint : editing.endpoint,
      defaultModel: editing.isNew || !editing.defaultModel || prevDefaults.includes(editing.defaultModel)
        ? (nextModels[0] ?? "")
        : editing.defaultModel,
      availableModelsText: editing.isNew ? nextModels.join(", ") : editing.availableModelsText,
    });
  }

  async function handleSave() {
    if (!editing) return;
    const name = editing.name.trim();
    const endpoint = editing.endpoint.trim();
    if (!name) {
      setFeedback({ kind: "error", text: t("settings.modelConnections.nameRequired") });
      return;
    }
    const host = extractEndpointHost(endpoint);
    if (!host) {
      setFeedback({ kind: "error", text: t("settings.modelConnections.invalidEndpoint") });
      return;
    }
    if (hostChangedWithExistingKey && !hostReconfirmed) {
      setFeedback({ kind: "error", text: t("settings.modelConnections.confirmHostChangeRequired") });
      return;
    }
    setBusyAction("save");
    setFeedback(null);
    try {
      const trimmedKey = editing.apiKeyInput.trim();
      if (trimmedKey) {
        await saveAgentConnectionSecret(editing.id, trimmedKey);
      }
      const models = editing.availableModelsText
        .split(/[,\n]/)
        .map((m) => m.trim())
        .filter(Boolean);
      const defaultModel = editing.defaultModel.trim() || models[0] || "";
      if (defaultModel && !models.includes(defaultModel)) {
        models.unshift(defaultModel);
      }
      await saveAgentConnection({
        id: editing.id,
        name,
        provider: editing.provider,
        endpoint,
        confirmedHost: trimmedKey || editingHasKey ? host : null,
        defaultModel,
        availableModels: models,
        credentialRef: `nodalstudio.agent.connection.${editing.id}`,
        createdAt: editing.createdAt,
        updatedAt: new Date().toISOString(),
      });
      await reload();
      setEditing(null);
      setHostReconfirmed(false);
      setFeedback({ kind: "ok", text: t("settings.modelConnections.saved", { name }) });
    } catch (error) {
      setFeedback({ kind: "error", text: parseAgentError(error).message });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleClearKey(connection: AgentConnectionRecord) {
    setBusyAction(`clear:${connection.id}`);
    setFeedback(null);
    try {
      await clearAgentConnectionSecret(connection.id);
      await saveAgentConnection({ ...connection, confirmedHost: null });
      await reload();
      setFeedback({ kind: "ok", text: t("settings.modelConnections.keyCleared", { name: connection.name }) });
    } catch (error) {
      setFeedback({ kind: "error", text: parseAgentError(error).message });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDelete(connection: AgentConnectionRecord) {
    if (!window.confirm(t("settings.modelConnections.confirmDelete", { name: connection.name }))) return;
    setBusyAction(`delete:${connection.id}`);
    setFeedback(null);
    try {
      await clearAgentConnectionSecret(connection.id).catch(() => undefined);
      await deleteAgentConnection(connection.id);
      if (editing?.id === connection.id) setEditing(null);
      await reload();
      setFeedback({ kind: "ok", text: t("settings.modelConnections.deleted", { name: connection.name }) });
    } catch (error) {
      setFeedback({ kind: "error", text: parseAgentError(error).message });
    } finally {
      setBusyAction(null);
    }
  }

  function isConnectionHostConfirmed(connection: AgentConnectionRecord): boolean {
    const host = extractEndpointHost(connection.endpoint);
    return Boolean(
      host
      && connection.confirmedHost
      && connection.confirmedHost.toLowerCase() === host.toLowerCase(),
    );
  }

  async function handleTest(connection: AgentConnectionRecord) {
    if (!isConnectionHostConfirmed(connection)) {
      setFeedback({ kind: "error", text: t("settings.modelConnections.confirmHostChangeRequired") });
      return;
    }
    setBusyAction(`test:${connection.id}`);
    setFeedback(null);
    try {
      const result = await testAgentConnection({
        connectionId: connection.id,
        provider: connection.provider,
        endpoint: connection.endpoint,
        model: connection.defaultModel || undefined,
      });
      setFeedback({
        kind: "ok",
        text: t("settings.modelConnections.testSucceeded", {
          name: connection.name,
          ms: result.latencyMs,
        }),
      });
    } catch (error) {
      setFeedback({ kind: "error", text: parseAgentError(error).message });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleFetchModels(connection: AgentConnectionRecord) {
    if (!isConnectionHostConfirmed(connection)) {
      setFeedback({ kind: "error", text: t("settings.modelConnections.confirmHostChangeRequired") });
      return;
    }
    setBusyAction(`models:${connection.id}`);
    setFeedback(null);
    try {
      const res = await listAgentConnectionModels({
        connectionId: connection.id,
        provider: connection.provider,
        endpoint: connection.endpoint,
      });
      if (!res.supported || res.models.length === 0) {
        setFeedback({ kind: "ok", text: t("settings.modelConnections.modelsNotSupported") });
        return;
      }
      await saveAgentConnection({
        ...connection,
        availableModels: res.models,
        defaultModel: connection.defaultModel || res.models[0] || "",
      });
      await reload();
      setFeedback({
        kind: "ok",
        text: t("settings.modelConnections.modelsFetched", { count: res.models.length }),
      });
    } catch (error) {
      setFeedback({ kind: "error", text: parseAgentError(error).message });
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <SettingsSection
      title={t("settings.category.model-connections")}
      description={t("settings.modelConnections.description")}
    >
      {!editing && (
        <div className="settings-status-card agent-conn-summary" role="status">
          <div className="agent-conn-summary-row">
            <span className="agent-conn-summary-icon" aria-hidden="true">
              <ActionIcon name="shield" />
            </span>
            <div className="agent-conn-summary-text">
              <strong>
                {offlineMode
                  ? t("settings.offline")
                  : connections.length === 0
                    ? t("settings.modelConnections.empty")
                    : t("settings.modelConnections.summaryCount", {
                      total: connections.length,
                      ready: configuredCount,
                    })}
              </strong>
              <span>
                {offlineMode
                  ? t("settings.modelConnections.offlineWarning")
                  : t("settings.modelConnections.keychainNotice")}
              </span>
            </div>
            <Button type="button" variant="primary" size="small" data-setting-key="settings.modelConnections.add" onClick={() => startCreate("openai")}>
              {t("settings.modelConnections.add")}
            </Button>
          </div>
        </div>
      )}

      {feedback && (
        <div className="agent-conn-banner" data-kind={feedback.kind} role="status">
          {feedback.text}
        </div>
      )}

      {editing && (
        <div className="agent-conn-block agent-conn-editor">
          <SettingsGroup title={t(editing.isNew ? "settings.modelConnections.newTitle" : "settings.modelConnections.editTitle")}>
            <SelectRow
              label={t("settings.provider")}
              value={editing.provider}
              onChange={(value) => handleProviderChange(value as AgentProviderKind)}
              options={PROVIDER_PRESETS.map((preset) => [preset.id, preset.label])}
            />
            <TextRow
              label={t("settings.modelConnections.displayName")}
              value={editing.name}
              placeholder={t("settings.modelConnections.displayNamePlaceholder")}
              onChange={(name) => setEditing({ ...editing, name })}
            />
            <div className="setting-row agent-conn-form-row">
              <label className="setting-label" htmlFor="agent-conn-api-key">
                {t("settings.aPIKey")}
              </label>
              <div className="agent-conn-control">
                <input
                  id="agent-conn-api-key"
                  type="password"
                  autoComplete="off"
                  value={editing.apiKeyInput}
                  placeholder={editingHasKey
                    ? t("settings.modelConnections.keyConfiguredPlaceholder")
                    : t("settings.modelConnections.keyPlaceholder")}
                  onChange={(e) => setEditing({ ...editing, apiKeyInput: e.currentTarget.value })}
                />
              </div>
            </div>
            <div className="setting-row agent-conn-form-row">
              <label className="setting-label" htmlFor="agent-conn-default-model">
                {t("settings.modelConnections.defaultModel")}
              </label>
              <div className="agent-conn-control">
                <input
                  id="agent-conn-default-model"
                  type="text"
                  list="agent-conn-model-suggestions"
                  value={editing.defaultModel}
                  placeholder="gpt-5.4 / claude-sonnet-4-6 / gemini-3.1-pro"
                  onChange={(e) => setEditing({ ...editing, defaultModel: e.currentTarget.value })}
                />
                <datalist id="agent-conn-model-suggestions">
                  {[
                    ...new Set([
                      ...defaultModelsForProvider(editing.provider),
                      ...editing.availableModelsText
                        .split(",")
                        .map((m) => m.trim())
                        .filter(Boolean),
                    ]),
                  ].map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </div>
            </div>
            <div className="agent-conn-disclosure-row">
              <button
                type="button"
                className="agent-conn-disclosure-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((open) => !open)}
              >
                <span>{t("settings.modelConnections.advancedSection")}</span>
                <span className="agent-conn-disclosure-summary">
                  {extractEndpointHost(editing.endpoint) ?? editing.endpoint}
                </span>
              </button>
            </div>
            {advancedOpen && (
              <>
                <TextRow
                  label={t("settings.endpoint")}
                  value={editing.endpoint}
                  placeholder="https://api.openai.com/v1"
                  onChange={(endpoint) => {
                    setHostReconfirmed(false);
                    setEditing({ ...editing, endpoint });
                  }}
                />
                <TextRow
                  label={t("settings.modelConnections.availableModels")}
                  value={editing.availableModelsText}
                  placeholder="gpt-5.4, gpt-5.4-mini, o4-mini"
                  onChange={(availableModelsText) => setEditing({ ...editing, availableModelsText })}
                />
              </>
            )}

            {hostChangedWithExistingKey && (
              <div className="agent-conn-reconfirm-row">
                <label className="agent-conn-reconfirm">
                  <input
                    type="checkbox"
                    checked={hostReconfirmed}
                    onChange={(e) => setHostReconfirmed(e.currentTarget.checked)}
                  />
                  <span>
                    {t("settings.modelConnections.hostChangeWarning", {
                      previous: editing.confirmedHost ?? "",
                      next: currentHost ?? "",
                    })}
                  </span>
                </label>
              </div>
            )}
          </SettingsGroup>

          <div className="agent-conn-editor-footer">
            <p className="agent-conn-group-footer">{t("settings.modelConnections.keychainNotice")}</p>
            <div className="agent-conn-editor-buttons">
              <Button type="button" disabled={busyAction !== null} onClick={() => setEditing(null)}>
                {t("codeReview.cancel")}
              </Button>
              <Button type="button" variant="primary" disabled={busyAction !== null} onClick={() => void handleSave()}>
                {busyAction === "save" ? t("settings.saving") : t("settings.modelConnections.save")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {connections.length > 0 && (
        <div className="agent-conn-block">
          <SettingsGroup title={t("settings.modelConnections.savedListTitle")}>
            <ul className="agent-conn-list">
              {connections.map((conn) => {
                const hasKey = Boolean(secretStatuses[conn.id]);
                const hostConfirmed = isConnectionHostConfirmed(conn);
                const canUseSavedKey = hasKey && hostConfirmed;
                const preset = presetForProvider(conn.provider);
                const host = extractEndpointHost(conn.endpoint) ?? conn.endpoint;
                return (
                  <li key={conn.id} className="agent-conn-row">
                    <span className="agent-conn-avatar" data-provider={conn.provider} aria-hidden="true">
                      {preset.monogram}
                    </span>
                    <div className="agent-conn-row-main">
                      <div className="agent-conn-row-title">
                        <strong>{conn.name}</strong>
                        <span className="agent-conn-status-dot" data-configured={canUseSavedKey ? "true" : "false"}>
                          {t(hasKey ? "settings.modelConnections.keyConfigured" : "settings.modelConnections.keyMissing")}
                        </span>
                      </div>
                      <div className="agent-conn-row-meta">
                        <span>{host}</span>
                        {conn.defaultModel && <span>{`· ${conn.defaultModel}`}</span>}
                      </div>
                    </div>
                    <div className="agent-conn-row-actions">
                      <Button
                        type="button"
                        size="small"
                        disabled={offlineMode || !canUseSavedKey || busyAction !== null}
                        title={hasKey && !hostConfirmed ? t("settings.modelConnections.confirmHostChangeRequired") : undefined}
                        onClick={() => void handleTest(conn)}
                      >
                        {busyAction === `test:${conn.id}` ? t("settings.modelConnections.testing") : t("settings.modelConnections.test")}
                      </Button>
                      <Button
                        type="button"
                        size="small"
                        disabled={offlineMode || !canUseSavedKey || busyAction !== null}
                        title={hasKey && !hostConfirmed ? t("settings.modelConnections.confirmHostChangeRequired") : undefined}
                        onClick={() => void handleFetchModels(conn)}
                      >
                        {busyAction === `models:${conn.id}` ? t("settings.modelConnections.fetchingModels") : t("settings.modelConnections.fetchModels")}
                      </Button>
                      <Button type="button" size="small" disabled={busyAction !== null} onClick={() => startEdit(conn)}>
                        {t("settings.modelConnections.edit")}
                      </Button>
                      {hasKey && (
                        <Button type="button" size="small" disabled={busyAction !== null} onClick={() => void handleClearKey(conn)}>
                          {t("settings.modelConnections.clearKey")}
                        </Button>
                      )}
                      <Button type="button" size="small" variant="danger" disabled={busyAction !== null} onClick={() => void handleDelete(conn)}>
                        {t("settings.modelConnections.delete")}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </SettingsGroup>
          <p className="agent-conn-group-footer">{t("settings.modelConnections.testCostNotice")}</p>
        </div>
      )}

      {!editing && (
        <div className="agent-conn-block">
          <SettingsGroup title={t("settings.modelConnections.quickAddTitle")}>
            <ul className="agent-conn-list">
              {PROVIDER_PRESETS.map((preset) => (
                <li key={preset.id} className="agent-conn-row agent-conn-preset-row">
                  <span className="agent-conn-avatar" data-provider={preset.id} aria-hidden="true">
                    {preset.monogram}
                  </span>
                  <div className="agent-conn-row-main">
                    <strong>{preset.label}</strong>
                    <span className="agent-conn-row-meta">{t(preset.subtitleKey)}</span>
                  </div>
                  <Button type="button" size="small" onClick={() => startCreate(preset.id)}>
                    {t("settings.modelConnections.addPreset")}
                  </Button>
                </li>
              ))}
            </ul>
          </SettingsGroup>
          <p className="agent-conn-group-footer">{t("settings.modelConnections.testCostNotice")}</p>
        </div>
      )}
    </SettingsSection>
  );
}
