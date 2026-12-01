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

const PROVIDER_OPTIONS: readonly [AgentProviderKind, string][] = [
  ["openai", "OpenAI"],
  ["anthropic", "Claude (Anthropic)"],
  ["gemini", "Gemini"],
  ["openai_compatible", "OpenAI-compatible"],
];

function emptyDraft(provider: AgentProviderKind = "openai"): ConnectionDraft {
  const models = defaultModelsForProvider(provider);
  return {
    id: generateAgentRecordId("conn"),
    isNew: true,
    name: "",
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
    && editing.confirmedHost
    && currentHost
    && editing.confirmedHost !== currentHost
    && !editing.apiKeyInput.trim(),
  );

  function startCreate() {
    setFeedback(null);
    setHostReconfirmed(false);
    setEditing(emptyDraft("openai"));
  }

  function startEdit(record: AgentConnectionRecord) {
    setFeedback(null);
    setHostReconfirmed(false);
    setEditing(draftFromRecord(record));
  }

  function handleProviderChange(provider: AgentProviderKind) {
    if (!editing) return;
    const prevDefaults = defaultModelsForProvider(editing.provider);
    const nextModels = defaultModelsForProvider(provider);
    const nextEndpoint = defaultEndpointForProvider(provider);
    setHostReconfirmed(false);
    setEditing({
      ...editing,
      provider,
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

  async function handleTest(connection: AgentConnectionRecord) {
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
      {offlineMode && (
        <div className="agent-conn-banner" role="status">
          {t("settings.modelConnections.offlineWarning")}
        </div>
      )}
      {feedback && (
        <div className="agent-conn-banner" data-kind={feedback.kind} role="status">
          {feedback.text}
        </div>
      )}

      <SettingsGroup title={t("settings.modelConnections.savedListTitle")}>
        <div className="agent-conn-toolbar">
          <p className="agent-conn-hint">{t("settings.modelConnections.keychainNotice")}</p>
          <Button type="button" variant="primary" size="small" onClick={startCreate}>
            {t("settings.modelConnections.add")}
          </Button>
        </div>

        {connections.length === 0 ? (
          <p className="agent-conn-empty">{t("settings.modelConnections.empty")}</p>
        ) : (
          <ul className="agent-conn-list">
            {connections.map((conn) => {
              const hasKey = Boolean(secretStatuses[conn.id]);
              return (
                <li key={conn.id} className="agent-conn-card">
                  <div className="agent-conn-card-main">
                    <div className="agent-conn-card-header">
                      <strong>{conn.name}</strong>
                      <span className="agent-conn-pill">{conn.provider}</span>
                      <span className="agent-conn-pill" data-configured={hasKey ? "true" : "false"}>
                        {t(hasKey ? "settings.modelConnections.keyConfigured" : "settings.modelConnections.keyMissing")}
                      </span>
                    </div>
                    <div className="agent-conn-meta">
                      <span>{conn.endpoint}</span>
                      {conn.defaultModel && <span>{`· ${conn.defaultModel}`}</span>}
                    </div>
                  </div>
                  <div className="agent-conn-card-actions">
                    <Button
                      type="button"
                      size="small"
                      disabled={offlineMode || !hasKey || busyAction !== null}
                      onClick={() => void handleTest(conn)}
                    >
                      {busyAction === `test:${conn.id}` ? t("settings.modelConnections.testing") : t("settings.modelConnections.test")}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      disabled={offlineMode || !hasKey || busyAction !== null}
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
        )}
        <p className="agent-conn-cost-note">{t("settings.modelConnections.testCostNotice")}</p>
      </SettingsGroup>

      {editing && (
        <SettingsGroup title={t(editing.isNew ? "settings.modelConnections.newTitle" : "settings.modelConnections.editTitle")}>
          <TextRow
            label={t("settings.modelConnections.displayName")}
            value={editing.name}
            placeholder={t("settings.modelConnections.displayNamePlaceholder")}
            onChange={(name) => setEditing({ ...editing, name })}
          />
          <SelectRow
            label={t("settings.provider")}
            value={editing.provider}
            onChange={(value) => handleProviderChange(value as AgentProviderKind)}
            options={PROVIDER_OPTIONS.map(([val, label]) => [val, label])}
          />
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
            label={t("settings.modelConnections.defaultModel")}
            value={editing.defaultModel}
            placeholder="gpt-4.1 / claude-sonnet-4-20250514 / gemini-2.5-pro"
            onChange={(defaultModel) => setEditing({ ...editing, defaultModel })}
          />
          <TextRow
            label={t("settings.modelConnections.availableModels")}
            value={editing.availableModelsText}
            placeholder="gpt-4.1, gpt-4.1-mini"
            onChange={(availableModelsText) => setEditing({ ...editing, availableModelsText })}
          />
          <div className="setting-row">
            <label className="setting-label" htmlFor="agent-conn-api-key">
              {t("settings.aPIKey")}
            </label>
            <div className="agent-conn-key-field">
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

          {hostChangedWithExistingKey && (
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
          )}

          <div className="setting-action-row">
            <Button type="button" variant="primary" disabled={busyAction !== null} onClick={() => void handleSave()}>
              {busyAction === "save" ? t("settings.saving") : t("settings.modelConnections.save")}
            </Button>
            <Button type="button" disabled={busyAction !== null} onClick={() => setEditing(null)}>
              {t("codeReview.cancel")}
            </Button>
          </div>
        </SettingsGroup>
      )}
    </SettingsSection>
  );
}
