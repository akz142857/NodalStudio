import { useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent } from "react";
import { Button } from "../../design-system/Button";
import { useEventTranslator, useI18n } from "../../i18n";
import { invalidateAllGitHubSync, useOptionalQueryClient } from "../../lib/github-sync";
import {
  GITHUB_ACCOUNTS_CHANGED_EVENT,
  codeReviewListGitRemotes,
  githubDetectGhAccounts,
  githubGetRepoBinding,
  githubListAccounts,
  githubOAuthPoll,
  githubOAuthStart,
  githubRemoveAccount,
  githubSavePatAccount,
  githubSetRepoBinding,
  notifyGitHubAccountsChanged,
  parseGitHubError,
  type GitHubAccountSource,
  type GitHubAccountSummary,
  type GitHubRepoBinding,
  type GitRemoteInfo,
} from "../../platform/github";
import type { RuntimeInfo } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import { SelectRow, SettingsGroup, SettingsSection, TextRow } from "./SettingsControls";
import "../github/github.css";

export interface GitHubIntegrationSettingsProps {
  offlineMode: boolean;
  runtime?: RuntimeInfo;
  savedProjects?: readonly { id: string; name: string; path: string }[];
  activeProjectId?: string;
  activeRepoKey?: string;
  activeRepoName?: string;
  onOpenUrl?: (url: string) => void;
}

interface FeedbackState {
  kind: "ok" | "error";
  text: string;
  ssoUrl?: string;
}

interface ActiveOAuthSession {
  host: string;
  clientId: string | null;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  copied: boolean;
}

function sourceLabelKey(source: GitHubAccountSource) {
  if (source === "ghCli") return "settings.github.sourceGhCli" as const;
  if (source === "oauth") return "settings.github.sourceOauth" as const;
  return "settings.github.sourcePat" as const;
}

export function GitHubIntegrationSettings({
  offlineMode,
  runtime,
  savedProjects,
  activeProjectId,
  activeRepoKey,
  activeRepoName,
  onOpenUrl,
}: GitHubIntegrationSettingsProps) {
  const { t } = useI18n();
  const translateEvent = useEventTranslator(t);
  const queryClient = useOptionalQueryClient();
  const patTokenInputId = useId();

  const [accounts, setAccounts] = useState<GitHubAccountSummary[]>([]);
  const [loadedBinding, setLoadedBinding] = useState<{
    repoKey: string;
    binding: GitHubRepoBinding | null;
  } | null>(null);
  const [detectedRemote, setDetectedRemote] = useState<{
    projectId: string;
    remote: GitRemoteInfo | null;
  } | null>(null);
  const [patHost, setPatHost] = useState("github.com");
  const [patToken, setPatToken] = useState("");
  const [oauthHost, setOauthHost] = useState("github.com");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthSession, setOauthSession] = useState<ActiveOAuthSession | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollRunIdRef = useRef(0);
  const mountedRef = useRef(true);
  const activeRepoKeyRef = useRef(activeRepoKey);
  useEffect(() => {
    activeRepoKeyRef.current = activeRepoKey;
  }, [activeRepoKey]);

  const ghCliUnavailable = runtime?.githubGhCliAvailable === false;

  const formatGitHubError = useCallback(
    (error: unknown) => {
      const parsed = parseGitHubError(error);
      return {
        ...parsed,
        message: parsed.message.trim() || translateEvent("settings.github.unexpectedError"),
      };
    },
    [translateEvent],
  );

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const reloadAccounts = useCallback(async () => {
    const list = await githubListAccounts();
    if (mountedRef.current) {
      setAccounts(list);
    }
    return list;
  }, []);

  const reloadRepoBinding = useCallback(async (repoKeyToLoad: string | undefined) => {
    if (!repoKeyToLoad) return null;
    try {
      const binding = await githubGetRepoBinding(repoKeyToLoad);
      if (mountedRef.current) {
        setLoadedBinding({ repoKey: repoKeyToLoad, binding });
      }
      return binding;
    } catch {
      if (mountedRef.current) {
        setLoadedBinding({ repoKey: repoKeyToLoad, binding: null });
      }
      return null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const load = async (includeBinding: boolean) => {
      try {
        await reloadAccounts();
        if (includeBinding && activeRepoKeyRef.current) {
          await reloadRepoBinding(activeRepoKeyRef.current);
        }
      } catch (error) {
        if (!mountedRef.current) return;
        const parsed = formatGitHubError(error);
        setFeedback({ kind: "error", text: parsed.message });
      }
    };
    void load(false);
    const onChanged = () => {
      void load(true);
    };
    window.addEventListener(GITHUB_ACCOUNTS_CHANGED_EVENT, onChanged);
    return () => {
      mountedRef.current = false;
      pollRunIdRef.current += 1;
      clearPollTimer();
      window.removeEventListener(GITHUB_ACCOUNTS_CHANGED_EVENT, onChanged);
    };
  }, [clearPollTimer, formatGitHubError, reloadAccounts, reloadRepoBinding]);

  useEffect(() => {
    if (!activeRepoKey) {
      return;
    }
    let active = true;
    void githubGetRepoBinding(activeRepoKey)
      .then((binding) => {
        if (active) setLoadedBinding({ repoKey: activeRepoKey, binding });
      })
      .catch(() => {
        if (active) setLoadedBinding({ repoKey: activeRepoKey, binding: null });
      });
    return () => {
      active = false;
    };
  }, [activeRepoKey]);

  useEffect(() => {
    if (!activeProjectId) return;
    let active = true;
    void codeReviewListGitRemotes(activeProjectId)
      .then((remotes) => {
        if (!active) return;
        const ghRemote = remotes.find((r) => r.isGithubLike && Boolean(r.owner) && Boolean(r.repo)) ?? null;
        setDetectedRemote({ projectId: activeProjectId, remote: ghRemote });
      })
      .catch(() => {
        if (active) setDetectedRemote({ projectId: activeProjectId, remote: null });
      });
    return () => {
      active = false;
    };
  }, [activeProjectId]);

  const repoBinding = activeRepoKey && loadedBinding?.repoKey === activeRepoKey
    ? loadedBinding.binding
    : null;

  const resolvedRepoName = useMemo(() => {
    if (activeRepoName) return activeRepoName;
    if (!activeRepoKey) return "";
    const match = savedProjects?.find(
      (project) => project.id === activeRepoKey || project.path === activeRepoKey,
    );
    return match?.name ?? activeRepoKey;
  }, [activeRepoKey, activeRepoName, savedProjects]);

  const handleExternalLinkClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, url: string) => {
      if (onOpenUrl) {
        event.preventDefault();
        onOpenUrl(url);
      }
    },
    [onOpenUrl],
  );

  const cancelOAuth = useCallback(() => {
    pollRunIdRef.current += 1;
    clearPollTimer();
    setOauthSession(null);
  }, [clearPollTimer]);

  const startOAuthPolling = useCallback(
    (
      runId: number,
      host: string,
      deviceCode: string,
      clientId: string | null,
      initialIntervalSeconds: number,
    ) => {
      const scheduleNext = (intervalSeconds: number) => {
        clearPollTimer();
        const delayMs = intervalSeconds > 0 ? Math.round(intervalSeconds * 1000) : 5000;
        pollTimerRef.current = setTimeout(() => {
          void (async () => {
            if (!mountedRef.current || pollRunIdRef.current !== runId) return;
            try {
              const response = await githubOAuthPoll(host, deviceCode, clientId);
              if (!mountedRef.current || pollRunIdRef.current !== runId) return;
              if (response.status === "authorized") {
                setOauthSession(null);
                await reloadAccounts();
                void invalidateAllGitHubSync(queryClient);
                notifyGitHubAccountsChanged();
                if (!mountedRef.current) return;
                setFeedback({
                  kind: "ok",
                  text: translateEvent("settings.github.oauthAuthorized", {
                    login: response.account?.login ?? "",
                  }),
                });
                return;
              }
              if (response.status === "pending") {
                scheduleNext(response.interval ?? intervalSeconds);
                return;
              }
              if (response.status === "slow_down") {
                scheduleNext(response.interval ?? intervalSeconds + 5);
                return;
              }
              setOauthSession(null);
              setFeedback({
                kind: "error",
                text: response.status === "expired"
                  ? translateEvent("settings.github.oauthExpired")
                  : translateEvent("settings.github.oauthDenied"),
              });
            } catch (error) {
              if (!mountedRef.current || pollRunIdRef.current !== runId) return;
              const parsed = formatGitHubError(error);
              setOauthSession(null);
              setFeedback({
                kind: "error",
                text: parsed.message,
                ssoUrl: parsed.code === "sso_required" ? parsed.ssoUrl : undefined,
              });
            }
          })();
        }, delayMs);
      };
      scheduleNext(initialIntervalSeconds);
    },
    [clearPollTimer, formatGitHubError, queryClient, reloadAccounts, translateEvent],
  );

  async function handleDetectGh() {
    if (offlineMode || ghCliUnavailable) return;
    setBusyAction("detect-gh");
    setFeedback(null);
    try {
      const detected = await githubDetectGhAccounts();
      await reloadAccounts();
      void invalidateAllGitHubSync(queryClient);
      notifyGitHubAccountsChanged();
      if (!mountedRef.current) return;
      setFeedback({
        kind: "ok",
        text: detected.length > 0
          ? t("settings.github.ghDetected", { count: detected.length })
          : t("settings.github.ghNoneFound"),
      });
    } catch (error) {
      if (!mountedRef.current) return;
      const parsed = formatGitHubError(error);
      setFeedback({
        kind: "error",
        text: parsed.message,
        ssoUrl: parsed.code === "sso_required" ? parsed.ssoUrl : undefined,
      });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleRemoveAccount(account: GitHubAccountSummary) {
    setBusyAction(`remove:${account.id}`);
    setFeedback(null);
    try {
      await githubRemoveAccount(account.id);
      void invalidateAllGitHubSync(queryClient);
      notifyGitHubAccountsChanged();
      await reloadAccounts();
      if (activeRepoKey) {
        setLoadedBinding((prev) => {
          if (prev?.repoKey === activeRepoKey && prev.binding?.accountId === account.id) {
            return { repoKey: activeRepoKey, binding: { ...prev.binding, accountId: null } };
          }
          return prev;
        });
        const refreshed = await reloadRepoBinding(activeRepoKey);
        if (mountedRef.current && refreshed?.accountId === account.id) {
          setLoadedBinding({
            repoKey: activeRepoKey,
            binding: { ...refreshed, accountId: null },
          });
        }
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const parsed = formatGitHubError(error);
      setFeedback({ kind: "error", text: parsed.message });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleSavePat() {
    const host = patHost.trim() || "github.com";
    const token = patToken.trim();
    if (offlineMode || !token) return;
    setBusyAction("save-pat");
    setFeedback(null);
    try {
      const saved = await githubSavePatAccount(host, token);
      if (!mountedRef.current) return;
      setPatToken("");
      await reloadAccounts();
      void invalidateAllGitHubSync(queryClient);
      notifyGitHubAccountsChanged();
      if (!mountedRef.current) return;
      setFeedback({
        kind: "ok",
        text: t("settings.github.patSaved", { login: saved.login, host: saved.host }),
      });
    } catch (error) {
      if (!mountedRef.current) return;
      const parsed = formatGitHubError(error);
      setFeedback({
        kind: "error",
        text: parsed.message,
        ssoUrl: parsed.code === "sso_required" ? parsed.ssoUrl : undefined,
      });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleStartOAuth() {
    if (offlineMode) return;
    const host = oauthHost.trim() || "github.com";
    const clientId = oauthClientId.trim() || null;
    setBusyAction("oauth-start");
    setFeedback(null);
    try {
      const started = await githubOAuthStart(host, clientId);
      if (!mountedRef.current) return;
      const runId = pollRunIdRef.current + 1;
      pollRunIdRef.current = runId;
      setOauthSession({
        host,
        clientId,
        deviceCode: started.deviceCode,
        userCode: started.userCode,
        verificationUri: started.verificationUri,
        copied: false,
      });
      startOAuthPolling(runId, host, started.deviceCode, clientId, started.interval);
    } catch (error) {
      if (!mountedRef.current) return;
      const rawParsed = parseGitHubError(error);
      const parsed = formatGitHubError(error);
      setFeedback({
        kind: "error",
        text: rawParsed.code === "oauth_unconfigured"
          ? (rawParsed.message.trim() || t("settings.github.oauthDescription"))
          : parsed.message,
        ssoUrl: parsed.code === "sso_required" ? parsed.ssoUrl : undefined,
      });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleCopyOAuthCode() {
    if (!oauthSession) return;
    try {
      await navigator.clipboard?.writeText(oauthSession.userCode);
      if (mountedRef.current) {
        setOauthSession((prev) => (prev ? { ...prev, copied: true } : null));
      }
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  async function handleRepoBindingChange(accountIdValue: string) {
    if (!activeRepoKey) return;
    const nextAccountId = accountIdValue || null;
    const matchedAccount = accounts.find((account) => account.id === nextAccountId);
    const activeRemote = activeProjectId && detectedRemote?.projectId === activeProjectId
      ? detectedRemote.remote
      : null;
    const resolvedOwner = repoBinding?.owner || activeRemote?.owner || "";
    const resolvedRepo = repoBinding?.repo || activeRemote?.repo || "";
    if (!resolvedOwner || !resolvedRepo) {
      setFeedback({ kind: "error", text: t("codeReview.tasks.noRemoteBody") });
      return;
    }
    const payload: GitHubRepoBinding = {
      repoKey: activeRepoKey,
      host: repoBinding?.host || activeRemote?.host || matchedAccount?.host || "github.com",
      owner: resolvedOwner,
      repo: resolvedRepo,
      remoteName: repoBinding?.remoteName || activeRemote?.name || "origin",
      accountId: nextAccountId,
      branchPattern: repoBinding?.branchPattern ?? null,
      lastFilter: repoBinding?.lastFilter ?? null,
      updatedAt: new Date().toISOString(),
    };
    setBusyAction("repo-binding");
    setFeedback(null);
    try {
      const saved = await githubSetRepoBinding(payload);
      if (mountedRef.current) {
        setLoadedBinding({ repoKey: activeRepoKey, binding: saved });
      }
      void invalidateAllGitHubSync(queryClient);
      notifyGitHubAccountsChanged();
    } catch (error) {
      if (!mountedRef.current) return;
      const parsed = formatGitHubError(error);
      setFeedback({ kind: "error", text: parsed.message });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  const repoBindingOptions = useMemo<readonly (readonly [string, string])[]>(
    () => [
      ["", t("settings.github.defaultAccount")],
      ...accounts.map((account) => [account.id, `@${account.login} (${account.host})`] as const),
    ],
    [accounts, t],
  );

  return (
    <SettingsSection
      title={t("settings.github.title")}
      description={t("settings.github.description")}
    >
      {offlineMode && (
        <div className="github-settings-banner" data-kind="warning" role="status">
          <div className="github-settings-banner-main">
            <ActionIcon name="warning" />
            <span>{t("settings.github.offlineNotice")}</span>
          </div>
        </div>
      )}

      {feedback && (
        <div
          className="github-settings-banner"
          data-kind={feedback.kind}
          role={feedback.kind === "error" ? "alert" : "status"}
        >
          <div className="github-settings-banner-main">
            <ActionIcon name={feedback.kind === "error" ? "warning" : "check"} />
            <span>{feedback.text}</span>
          </div>
          {feedback.ssoUrl && (
            <a
              className="github-settings-sso-link"
              href={feedback.ssoUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => handleExternalLinkClick(event, feedback.ssoUrl!)}
            >
              <span>{t("settings.github.ssoAction")}</span>
              <ActionIcon name="externalLink" />
            </a>
          )}
        </div>
      )}

      <SettingsGroup title={t("settings.github.connectedAccounts")}>
        {accounts.length === 0 ? (
          <div className="github-settings-empty">{t("settings.github.noAccounts")}</div>
        ) : (
          <ul className="github-settings-account-list">
            {accounts.map((account) => (
              <li key={account.id} className="github-settings-account-row">
                <span className="github-settings-avatar" aria-hidden="true">
                  <ActionIcon name="github" />
                </span>
                <div className="github-settings-account-main">
                  <div className="github-settings-account-title">
                    <strong>{`@${account.login}`}</strong>
                    <span className="github-settings-source-badge">
                      {t(sourceLabelKey(account.source))}
                    </span>
                  </div>
                  <div className="github-settings-account-meta">
                    <span>{account.host}</span>
                    {account.scopes.length > 0 && (
                      <span>{t("settings.github.scopes", { scopes: account.scopes.join(", ") })}</span>
                    )}
                  </div>
                </div>
                <div className="github-settings-account-actions">
                  <Button
                    size="small"
                    variant="danger"
                    disabled={busyAction !== null}
                    onClick={() => void handleRemoveAccount(account)}
                  >
                    {t("settings.github.removeAccount")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="github-settings-toolbar">
          {ghCliUnavailable ? (
            <p className="github-settings-note">{t("settings.github.detectGhUnavailable")}</p>
          ) : (
            <span />
          )}
          <Button
            size="small"
            disabled={offlineMode || ghCliUnavailable || busyAction !== null}
            busy={busyAction === "detect-gh"}
            onClick={() => void handleDetectGh()}
          >
            {t("settings.github.detectGh")}
          </Button>
        </div>
      </SettingsGroup>

      <SettingsGroup
        title={t("settings.github.patTitle")}
        description={t("settings.github.patDescription")}
      >
        <TextRow
          searchKey="settings.github.hostLabel" label={t("settings.github.hostLabel")}
          value={patHost}
          placeholder="github.com"
          onChange={setPatHost}
        />
        <div className="setting-row">
          <label htmlFor={patTokenInputId}>
            <strong>{t("settings.github.tokenLabel")}</strong>
          </label>
          <input
            id={patTokenInputId}
            className="github-settings-token-input"
            type="password"
            autoComplete="off"
            value={patToken}
            placeholder={t("settings.github.tokenPlaceholder")}
            onChange={(event) => setPatToken(event.currentTarget.value)}
          />
        </div>
        <div className="github-settings-actions-row">
          <Button
            variant="primary"
            size="small"
            disabled={offlineMode || !patHost.trim() || !patToken.trim() || busyAction !== null}
            busy={busyAction === "save-pat"}
            onClick={() => void handleSavePat()}
          >
            {t("settings.github.savePat")}
          </Button>
        </div>
      </SettingsGroup>

      <SettingsGroup
        title={t("settings.github.oauthTitle")}
        description={t("settings.github.oauthDescription")}
      >
        <TextRow
          searchKey="settings.github.hostLabel" label={t("settings.github.hostLabel")}
          value={oauthHost}
          placeholder="github.com"
          onChange={setOauthHost}
        />
        <TextRow
          label={t("settings.github.oauthClientIdLabel")}
          value={oauthClientId}
          placeholder="Ov23li…"
          onChange={setOauthClientId}
        />
        {oauthSession ? (
          <div className="github-settings-oauth-card" role="status">
            <p className="github-settings-note">
              {t("settings.github.oauthCodePrompt", { code: oauthSession.userCode })}
            </p>
            <div className="github-settings-oauth-code-row">
              <code className="github-settings-oauth-code">{oauthSession.userCode}</code>
              <Button size="small" onClick={() => void handleCopyOAuthCode()}>
                <ActionIcon name={oauthSession.copied ? "check" : "copy"} />
                <span>{oauthSession.copied ? t("codeReview.copied") : t("settings.github.oauthCopyCode")}</span>
              </Button>
              <a
                className="github-settings-oauth-link"
                href={oauthSession.verificationUri}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => handleExternalLinkClick(event, oauthSession.verificationUri)}
              >
                <span>{t("settings.github.oauthOpenBrowser")}</span>
                <ActionIcon name="externalLink" />
              </a>
            </div>
            <div className="github-settings-oauth-code-row">
              <span className="github-settings-oauth-status">
                {t("settings.github.oauthPolling")}
              </span>
              <Button size="small" variant="ghost" onClick={cancelOAuth}>
                {t("settings.github.oauthCancel")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="github-settings-actions-row">
            <Button
              size="small"
              disabled={offlineMode || busyAction !== null}
              busy={busyAction === "oauth-start"}
              onClick={() => void handleStartOAuth()}
            >
              {t("settings.github.oauthStart")}
            </Button>
          </div>
        )}
      </SettingsGroup>

      {activeRepoKey && accounts.length > 0 && (
        <SettingsGroup
          title={t("settings.github.repoBindingsTitle")}
          description={t("settings.github.repoBindingsDescription")}
        >
          <SelectRow
            label={resolvedRepoName}
            value={repoBinding?.accountId ?? ""}
            disabled={busyAction !== null}
            options={repoBindingOptions}
            onChange={(value) => void handleRepoBindingChange(value)}
          />
        </SettingsGroup>
      )}
    </SettingsSection>
  );
}
