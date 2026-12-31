import { QueryClientContext } from "@tanstack/react-query";
import { LocalSemanticSettings, PersonalAliasSettings } from "./settings/PersonalAliasSettings";
import { discardAdaptationForSource, resetLocalAdaptation } from "../platform/local-adaptation";
import { invalidateSemanticIndex, notifySemanticStatusChanged, resetSemanticSyncState } from "../platform/local-semantic";
import { clearWorkingSet } from "../platform/working-set";
import { AiReplyPreferences } from "./settings/AiReplyPreferences";
import { AgentModelConnectionsSettings } from "./settings/AgentModelConnectionsSettings";
import { GitHubIntegrationSettings } from "./settings/GitHubIntegrationSettings";
import { ExternalMcpSettings } from "./settings/ExternalMcpSettings";
import { Button } from "../design-system/Button";
import { ModalSurface } from "../design-system/ModalSurface";
import { I18nProvider, useI18n, type Locale, formatDate } from "../i18n";
import { clearSavedTerminalWorkspaceLayout } from "./terminal/terminal-persistence";
import applicationLicense from "../../../../LICENSE?raw";
import { PrivacyPolicy } from "./settings/PrivacyPolicy";
import { UpdatePanel } from "./settings/UpdatePanel";
import { ConnectionFolderSettings } from "./settings/ConnectionFolderSettings";
import { CloudProjectSync } from "./settings/CloudProjectSync";
import type { ConnectionFolderStatus, FactoryResetReceipt } from "../platform/types";
import type { ConnectionSyncErrorMessage } from "./connection-sync-messages";
import { isSavedConnection, isServerConnection } from "../platform/database-server";
import { useUpdateBlocker } from "../platform/update-guard";
import { lazy, Suspense, useContext, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { ActionIcon, type ActionIconName } from "./ActionIcon";
import { CODE_SHORTCUTS, DESKTOP_SHORTCUTS, databaseNewSqlShortcuts, formatCommandShortcut, QUERY_SAVE_SHORTCUT, shortcutBindingId, tabIndexShortcutBinding, terminalNewTabShortcut, usesAppleKeyboard } from "./command-shortcuts";
import { QUERY_RUN_CURRENT_SHORTCUT, QUERY_RUN_ENTER_SHORTCUT, QUERY_RUN_SHORTCUT, QUERY_STOP_SHORTCUT } from "./query/query-shortcuts";
import { SettingsSection, SettingsGroup, ToggleRow, SelectRow, RangeRow, NumberRow, TextRow, SecretRow } from "./settings/SettingsControls";
import { settingsFieldScore, settingsFields } from "./settings/settings-search";
import { isKeyboardComposing } from "./keyboard-composition";
import "./settings/settings.css";
import { CapabilitiesMatrix } from "./CapabilitiesMatrix";
import {
  defaultAppSettings,
  defaultProjectSettings,
  type AppSettings,
  type DataSourceProfile,
  type DataSourceSettings,
  type DatabaseInfo,
  type EffectiveSettings,
  type RuntimeInfo,
  type NodalStudioPlatform,
  type StorageUsage,
  type SecurityStatus,
  type MergeDriverStatus,
  type AiProviderTestResult,
  type DiagnosticInfo,
  type CloudShareSummary,
  type ExternalAccessRecord,
} from "../platform";

const ThirdPartyNotices = lazy(() => import("./settings/ThirdPartyNotices"));

const categories = [
  ["general", "General", "language theme startup date time"],
  ["appearance", "Appearance", "density font sidebar inspector motion contrast"],
  ["canvas", "Canvas & ER", "field foreign key index relation layout comment"],
  ["terminal", "Terminal", "shell console zsh bash powershell font cursor scrollback"],
  ["data-sources", "Data Sources", "database refresh timeout ssl connection"],
  ["history", "History & Storage", "snapshot retention backup cache disk"],
  ["git", "Git", "repository merge driver conflict fingerprint"],
  ["integrations", "Integrations", "github issues pull requests pr tasks pat oauth token cli mcp claude codex antigravity opencode external local context"],
  ["ai", "AI", "provider model context privacy explanation reply preferences instructions language detail terminology"],
  ["model-connections", "Model Connections", "openai claude anthropic gemini api key model connection agent provider"],
  ["cloud", "Cloud Sync", "iCloud Drive Google Drive connection folder personal team project sync offline queue conflict"],
  ["privacy", "Privacy & Security", "offline diagnostics token keychain log database read-only readonly write alias aliases search adaptation habits semantic"],
  ["notifications", "Notifications", "schema change conflict warning quiet"],
  ["shortcuts", "Keyboard Shortcuts", "keyboard command focus refresh sidebar"],
  ["updates", "Updates & About", "version update channel license logs"],
  ["capabilities", "Capabilities", "support scope matrix PostgreSQL MySQL Desktop Web query diagram export preflight limitations"],
  ["advanced", "Advanced", "performance worker beta reset factory"],
] as const;

export type SettingsCategory = (typeof categories)[number][0];
export type SettingsLeaveRequest = (leave: () => void) => void;

const categoryIcons: Record<SettingsCategory, ActionIconName> = {
  general: "settings", appearance: "appearance", canvas: "canvas", terminal: "terminal", "data-sources": "database",
  history: "history", git: "git", integrations: "github", ai: "ai", "model-connections": "server", cloud: "cloud", privacy: "shield",
  notifications: "bell", shortcuts: "keyboard", updates: "info", capabilities: "grid", advanced: "sliders",
};
const categoryMessages = {"general":"settings.category.general","appearance":"settings.category.appearance","canvas":"settings.category.canvas","terminal":"settings.category.terminal","data-sources":"settings.category.data-sources","history":"settings.category.history","git":"settings.category.git","integrations":"settings.category.integrations","ai":"settings.category.ai","model-connections":"settings.category.model-connections","cloud":"settings.category.cloud","privacy":"settings.category.privacy","notifications":"settings.category.notifications","shortcuts":"settings.category.shortcuts","updates":"settings.category.updates","capabilities":"settings.category.capabilities","advanced":"settings.category.advanced"} as const;
const codeShortcutRows = [
  ["codeReview.menu.close", CODE_SHORTCUTS["close-tab"]],
  ["codeReview.menu.closeAll", CODE_SHORTCUTS["close-all-tabs"]],
  ["settings.codeShortcut.reopen", CODE_SHORTCUTS["reopen-tab"]],
  ["settings.codeShortcut.next", CODE_SHORTCUTS["next-tab"]],
  ["settings.codeShortcut.previous", CODE_SHORTCUTS["previous-tab"]],
  ["codeReview.newDraft", CODE_SHORTCUTS["new-draft"]],
  ["codeReview.quickOpen", "Mod+P"],
  ["settings.codeShortcut.palette", "Mod+Shift+P", "F1"],
  ["codeReview.projectFiles", CODE_SHORTCUTS.files],
  ["navigation.toggleLeftSidebar", "Mod+B"],
  ["codeReview.searchProject", CODE_SHORTCUTS["project-search"]],
  ["codeReview.changesLabel", CODE_SHORTCUTS.changes],
  ["codeReview.checks.title", CODE_SHORTCUTS.checks],
  ["codeReview.goToLine", CODE_SHORTCUTS["go-to-line"]],
  ["settings.codeShortcut.wrap", CODE_SHORTCUTS["word-wrap"]],
  ["codeReview.definition", "F12"],
] as const;
const debugShortcutRows = [
  ["codeReview.debug.title", CODE_SHORTCUTS["debug-panel"]],
  ["settings.codeShortcut.startDebug", CODE_SHORTCUTS["debug-start"]],
  ["settings.codeShortcut.breakpoint", CODE_SHORTCUTS["debug-breakpoint"]],
  ["codeReview.debug.stepOver", CODE_SHORTCUTS["debug-step-over"]],
  ["codeReview.debug.stepIn", CODE_SHORTCUTS["debug-step-in"]],
  ["codeReview.debug.stepOut", CODE_SHORTCUTS["debug-step-out"]],
  ["settings.codeShortcut.stopDebug", CODE_SHORTCUTS["debug-stop"]],
] as const;
const categoryAliases: Record<SettingsCategory, string> = {"general":"语言 主题 启动 日期 时间 language theme startup date time","appearance":"密度 字体 侧栏 详情 动效 对比度","canvas":"字段 外键 索引 关系 布局 注释","terminal":"终端 命令行 光标 字体 回滚 shell zsh bash powershell","data-sources":"数据库 刷新 超时 连接","history":"快照 保留 备份 缓存 磁盘","git":"仓库 合并 冲突 指纹","integrations":"集成 github 任务 仓库 pr issue 令牌 mcp claude codex antigravity opencode 外部 本地 上下文","ai":"提供方 模型 上下文 隐私 解释 回复 偏好 附加 指令 语言 详略 术语","model-connections":"模型连接 多模型 供应商 openai claude gemini 密钥 智能体 agent","cloud":"个人 连接 目录 团队 项目 同步 离线 队列 冲突","privacy":"诊断 令牌 密钥 凭据 日志 安全 数据库 只读 全局只读 写入 别名 个人别名 搜索 习惯 语义 离线 semantic offline","notifications":"结构 变更 冲突 警告 免打扰","shortcuts":"键盘 命令 聚焦 刷新 侧栏","updates":"版本 更新 通道 许可证 日志","capabilities":"支持 范围 矩阵 查询 图 导出 预检 限制","advanced":"性能 实验 重置 恢复"};
type SettingsCategoryEntry = (typeof categories)[number];
const categoriesById = new Map<SettingsCategory, SettingsCategoryEntry>(
  categories.map((entry) => [entry[0], entry]),
);
function selectCategories(ids: readonly SettingsCategory[]): readonly SettingsCategoryEntry[] {
  return ids.map((id) => categoriesById.get(id)!);
}
const navigationGroups = [
  {
    title: "settings.group.workspace",
    items: selectCategories(["general", "appearance", "canvas", "terminal", "data-sources", "history"]),
  },
  {
    title: "settings.group.services",
    items: selectCategories(["git", "integrations", "ai", "model-connections", "cloud"]),
  },
  {
    title: "settings.group.application",
    items: selectCategories(["privacy", "notifications", "shortcuts", "updates", "capabilities", "advanced"]),
  },
] as const;

type SettingsPageProps = {
  settings: EffectiveSettings;
  runtime?: RuntimeInfo;
  dataSources: DataSourceProfile[];
  activeConnectionId?: string;
  activeSourceId?: string;
  activeDatabase?: DatabaseInfo;
  activeRepoKey?: string;
  activeRepoName?: string;
  activeProjectId?: string;
  activeSavedProjectId?: string;
  onOpenExternalUrl?: (url: string) => void;
  personalAliasesAvailable?: boolean;
  connectionFolderStatus?: ConnectionFolderStatus;
  onConnectionFolderStatus?: (status: ConnectionFolderStatus) => void;
  connectionFolderMergeError?: ConnectionSyncErrorMessage;
  onConnectionFolderMergeError?: (error: ConnectionSyncErrorMessage | undefined) => void;
  initialCategory?: SettingsCategory;
  onCategoryChange?: (category: SettingsCategory) => void;
  leaveRef?: Ref<SettingsLeaveRequest>;
  desktopShortcutRows?: readonly (readonly [(typeof DESKTOP_SHORTCUTS)[number][0], string])[];
  onClose: () => void;
  onUpdateApp: (settings: AppSettings) => Promise<AppSettings | void>;
  onCheckForUpdates?: NodalStudioPlatform["checkForUpdates"];
  onUpdateSource: (settings: DataSourceSettings) => Promise<void>;
  onResetApp: () => Promise<void>;
  onResetSource: () => Promise<void>;
  platform: NodalStudioPlatform;
  onReload: () => Promise<void>;
  onDataSourcesChanged: () => Promise<void>;
  onFactoryReset: (receipt: FactoryResetReceipt) => Promise<void>;
  globalReadOnlyStatus?: import("../platform").GlobalReadOnlyStatus;
  onLockGlobalReadOnly?: () => void;
  onRequestUnlockGlobalReadOnly?: () => void;
};

export function SettingsPage(props: SettingsPageProps) {
  const i18n = useI18n(props.settings.app.general.language);
  return <I18nProvider value={i18n}><SettingsContent {...props} /></I18nProvider>;
}

function SettingsContent({
  settings,
  runtime,
  dataSources,
  activeConnectionId,
  activeSourceId,
  activeDatabase,
  activeRepoKey,
  activeRepoName,
  activeProjectId,
  activeSavedProjectId,
  onOpenExternalUrl,
  personalAliasesAvailable,
  connectionFolderStatus,
  onConnectionFolderStatus,
  connectionFolderMergeError,
  onConnectionFolderMergeError,
  initialCategory = "general",
  onCategoryChange,
  leaveRef,
  desktopShortcutRows = DESKTOP_SHORTCUTS,
  onClose,
  onUpdateApp,
  onCheckForUpdates,
  onUpdateSource,
  onResetApp,
  onResetSource,
  platform,
  onReload,
  onDataSourcesChanged,
  onFactoryReset,
  globalReadOnlyStatus,
  onLockGlobalReadOnly,
  onRequestUnlockGlobalReadOnly,
}: SettingsPageProps) {
  const { t, locale, plural } = useI18n();
  const queryClient = useContext(QueryClientContext);
  const connections = dataSources.filter(isSavedConnection);
  const activeProfile = dataSources.find((profile) => profile.id === activeSourceId);
  const currentConnection = connections.find((profile) => profile.id === (activeConnectionId ?? activeProfile?.serverSourceId ?? activeProfile?.id));

  const isMas = runtime?.distribution === "macAppStore";
  const showTeamCloudSync = !isMas && import.meta.env.VITE_ENABLE_TEAM_CLOUD_SYNC === "true";
  const commandLabels: Record<string, string> = { openSettings: t("settings.command.openSettings"), focusSearch: t("settings.command.focusSearch"), refreshSchema: t("settings.command.refreshSchema"), toggleLeftSidebar: t("settings.command.toggleLeftSidebar"), toggleRightInspector: t("settings.command.toggleRightInspector"), fitCanvas: t("settings.command.fitCanvas"), focusSelectedTable: t("settings.command.focusSelectedTable"), relayoutCanvas: t("settings.command.relayoutCanvas"), largeModelVirtualization: t("settings.command.largeModelVirtualization"), relationshipInferenceV2: t("settings.command.relationshipInferenceV2"), environmentDrift: t("settings.command.environmentDrift"), migrationProvenance: t("settings.command.migrationProvenance"), codeLineage: t("settings.command.codeLineage") };
  const commandLabel = (key: string) => {
    const workspace = DESKTOP_SHORTCUTS.find(([label]) => label === key);
    return workspace ? t(workspace[0]) : commandLabels[key] ?? humanize(key);
  };
  const contentRef = useRef<HTMLElement>(null);
  const [category, setCategory] = useState<SettingsCategory>(initialCategory);
  const [previousInitialCategory, setPreviousInitialCategory] = useState(initialCategory);
  const [query, setQuery] = useState("");
  const [targetSetting, setTargetSetting] = useState<{ key: string; nonce: number }>();
  const targetSettingNonceRef = useRef(0);
  const lastFocusedTargetNonceRef = useRef(0);
  const [pendingLeave, setPendingLeave] = useState<() => void>();
  if (previousInitialCategory !== initialCategory) {
    setPreviousInitialCategory(initialCategory);
    if (category !== initialCategory) {
      setCategory(initialCategory);
      setQuery("");
      setTargetSetting(undefined);
    }
  }
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState<string>();
  const appSaveQueue = useRef<Promise<{ error?: string }> | undefined>(undefined);
  const savedApp = useRef(settings.app);
  useLayoutEffect(() => { savedApp.current = settings.app; }, [settings.app]);
  const [storageUsage, setStorageUsage] = useState<StorageUsage>();
  const [securityStatus, setSecurityStatus] = useState<SecurityStatus>();
  const [mergeStatus, setMergeStatus] = useState<MergeDriverStatus>();
  const [conflictReport, setConflictReport] = useState<{ path: string; contents: string }>();
  const draftSavePending = useRef(false);
  const [aiSecret, setAiSecret] = useState("");
  const [cloudSecret, setCloudSecret] = useState("");
  const [operationError, setOperationError] = useState("");
  const [settingsFilePath, setSettingsFilePath] = useState("");
  const [operationMessage, setOperationMessage] = useState("");
  const [backupPath, setBackupPath] = useState("");
  const [externalAccess, setExternalAccess] = useState<ExternalAccessRecord[]>([]);
  const [aiTestResult, setAiTestResult] = useState<AiProviderTestResult>();
  const [diagnosticInfo, setDiagnosticInfo] = useState<DiagnosticInfo>();
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [aboutDocument, setAboutDocument] = useState<"releaseNotes" | "license" | "notices">();
  const [performanceSnapshot, setPerformanceSnapshot] = useState<{ uptimeMs: number; domNodes: number; resourceEntries: number; heapBytes: number | null }>();
  const [eventTriggerScript, setEventTriggerScript] = useState("");
  const [cloudEmail, setCloudEmail] = useState("");
  const [cloudDisplayName, setCloudDisplayName] = useState("");
  const [cloudTeamName, setCloudTeamName] = useState("");
  const [cloudBootstrapSecret, setCloudBootstrapSecret] = useState("");
  const [cloudProjectName, setCloudProjectName] = useState("");
  const [aiDraft, setAiDraft] = useState(settings.source?.ai);
  const [cloudDraft, setCloudDraft] = useState(settings.source?.cloud);
  const savedAi = JSON.stringify([settings.source?.sourceId, settings.source?.ai]);
  // A background receipt updates the saved version, not the editable fields.
  // A draft started after Publish must survive that refresh.
  const cloudConfigKey = (value: typeof cloudDraft) => JSON.stringify(value && {
    ...value, baseVersion: undefined, lastSuccessAt: undefined,
  });
  const savedCloud = JSON.stringify([settings.source?.sourceId, cloudConfigKey(settings.source?.cloud)]);
  const cloudEdited = cloudConfigKey(cloudDraft) !== cloudConfigKey(settings.source?.cloud);
  const [previousSavedAi, setPreviousSavedAi] = useState(savedAi);
  const [previousSavedCloud, setPreviousSavedCloud] = useState(savedCloud);
  // Settings reloads can clone the source without changing either saved configuration.
  if (savedAi !== previousSavedAi) {
    setPreviousSavedAi(savedAi);
    setAiDraft(settings.source?.ai);
  }
  if (savedCloud !== previousSavedCloud) {
    setPreviousSavedCloud(savedCloud);
    setCloudDraft(settings.source?.cloud);
  }
  const [shortcutQuery, setShortcutQuery] = useState("");
  const postgresSetupSetting = runtime?.kind !== "web" ? t("settings.postgresBatchReadSetup") : "";
  const terminalAvailable = runtime?.kind === "desktop" && (runtime.terminalAvailable ?? !isMas) && Boolean(platform.terminal);
  const cloudAvailable = runtime?.kind !== "web" || showTeamCloudSync;
  const availableCategories = categories.filter(([id]) => (id !== "terminal" || terminalAvailable) && (id !== "cloud" || cloudAvailable));
  const normalized = query.trim().toLowerCase();
  const hasSource = Boolean(settings.source);
  const canEditSource = hasSource && runtime?.kind !== "web";
  const fieldResults = normalized ? availableCategories.flatMap(([id]) => {
    const fields = settingsFields[id];
    if ((!canEditSource && (id === "ai" || id === "git")) || (id === "updates" && (isMas || runtime?.kind === "web"))) return [];
    return fields.flatMap((field) => {
      if (id === "data-sources" && !canEditSource && field !== "settings.defaultDatabaseEngine" && field !== "settings.defaultSSLMode") return [];
      if (field === "settings.cloudEndpoint" && (!showTeamCloudSync || !hasSource)) return [];
      if (id === "cloud" && field !== "settings.cloudEndpoint" && runtime?.kind !== "desktop") return [];
      if (field === "globalReadOnly.settingsLabel" && (runtime?.kind !== "desktop" || !globalReadOnlyStatus)) return [];
      if ((field === "settings.externalMcp.enable" || field === "settings.externalMcp.port") && (runtime?.kind === "web" || isMas || runtime?.externalMcpAvailable === false)) return [];
      const score = settingsFieldScore(field, normalized);
      return score ? [{ id, field, score }] : [];
    });
  }).sort((first, second) => second.score - first.score) : [];
  const filteredCategories = availableCategories.filter(([id, name, keywords]) => {
      if (fieldResults.some((result) => result.id === id)) return true;
      const searchable = `${name} ${keywords} ${t(categoryMessages[id])} ${categoryAliases[id]} ${id === "advanced" ? postgresSetupSetting : ""}`.toLowerCase();
      return normalized.split(/\s+/).every((term) => searchable.includes(term));
  });
  const unavailableCloudLink = category === "cloud" && !cloudAvailable && !normalized;
  const visibleCategory = filteredCategories.some(([id]) => id === category)
    ? category
    : unavailableCloudLink ? "cloud" : fieldResults[0]?.id ?? filteredCategories[0]?.[0];
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [visibleCategory]);
  useLayoutEffect(() => {
    if (!targetSetting || lastFocusedTargetNonceRef.current === targetSetting.nonce) return;
    const row = contentRef.current?.querySelector<HTMLElement>(`[data-setting-key="${targetSetting.key}"]`);
    if (!row) return;
    const disclosure = row.closest("details");
    if (disclosure) disclosure.open = true;
    const control = row.querySelector<HTMLElement>("input:not(:disabled), select:not(:disabled), textarea:not(:disabled)");
    (control ?? row).focus({ preventScroll: true });
    if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
    lastFocusedTargetNonceRef.current = targetSetting.nonce;
  }, [targetSetting, visibleCategory]);
  const hasAiSecret = Boolean(aiSecret.trim());
  const hasCloudSecret = Boolean(cloudSecret.trim());
  useUpdateBlocker(t("settings.saveOrDiscardAISettingsEdits"), JSON.stringify(aiDraft) !== JSON.stringify(settings.source?.ai) || hasAiSecret);
  useUpdateBlocker(t("settings.saveOrDiscardCloudSettingsEdits"), cloudEdited || hasCloudSecret);
  useUpdateBlocker(t("settings.waitForSettingsToFinishSaving"), saveState === "saving");
  const shortcutConflicts = useMemo(() => {
    const byBinding = new Map<string, string[]>();
    if (runtime?.kind === "desktop") {
      for (const [label, binding] of desktopShortcutRows) byBinding.set(shortcutBindingId(binding), [label]);
    }
    for (const [command, binding] of Object.entries(settings.app.shortcuts.bindings)) {
      const normalized = shortcutBindingId(binding);
      if (!normalized) continue;
      byBinding.set(normalized, [...(byBinding.get(normalized) ?? []), command]);
    }
    return new Map([...byBinding].filter(([, commands]) => commands.length > 1));
  }, [desktopShortcutRows, runtime?.kind, settings.app.shortcuts.bindings]);

  function saveApp(next: AppSettings | ((current: AppSettings) => AppSettings)) {
    setSaveError(undefined);
    setSaveState("saving");
    const commit = async (): Promise<{ error?: string }> => {
      try {
        const current = savedApp.current;
        // Snapshot-based callers edit other categories and may predate a queued Terminal or External MCP save.
        const target = typeof next === "function" ? next(current) : { ...next, terminal: current.terminal, externalMcp: current.externalMcp };
        savedApp.current = (await onUpdateApp(target)) ?? target;
        return {};
      } catch (reason) {
        return { error: reason instanceof Error ? reason.message : String(reason) };
      }
    };
    const pending = appSaveQueue.current;
    const save = pending ? pending.then(commit) : commit();
    appSaveQueue.current = save;
    return save.then(({ error }) => {
      if (appSaveQueue.current === save) {
        appSaveQueue.current = undefined;
        setSaveError(error);
        setSaveState(error === undefined ? "saved" : "error");
      }
      return error === undefined;
    });
  }

  async function saveSource(next: DataSourceSettings) {
    setSaveError(undefined);
    setSaveState("saving");
    try {
      await onUpdateSource(next);
      setSaveState("saved");
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : String(reason));
      setSaveState("error");
    }
  }

  function chooseCategory(next: SettingsCategory) {
    setCategory(next);
    setTargetSetting(undefined);
    onCategoryChange?.(next);
    setOperationError("");
    setOperationMessage("");
    window.history.replaceState(null, "", `#/settings/${next}`);
  }

  function openSetting(category: SettingsCategory, field: string) {
    chooseCategory(category);
    setQuery("");
    targetSettingNonceRef.current += 1;
    setTargetSetting({ key: field, nonce: targetSettingNonceRef.current });
  }

  const app = settings.app;
  const source = settings.source;
  const ai = aiDraft ?? source?.ai;
  const aiDirty = JSON.stringify(ai) !== JSON.stringify(source?.ai) || hasAiSecret;
  const cloud = cloudDraft ?? source?.cloud;
  const cloudDirty = showTeamCloudSync && (cloudEdited || hasCloudSecret);
  // A committed sync must reload even after leaving Settings. Keep the last
  // target on unmount, but invalidate older callbacks on every target change,
  // including a switch away and back to the same configuration.
  const syncScopeKey = JSON.stringify([activeSourceId, savedCloud, source?.cloud.baseVersion, settings.project, settings.managed]);
  const syncScope = useMemo(() => ({ key: syncScopeKey }), [syncScopeKey]);
  const currentSyncScope = useRef(syncScope);
  useLayoutEffect(() => { currentSyncScope.current = syncScope; }, [syncScope]);

  async function saveDrafts(saveAi: boolean, saveCloud: boolean) {
    if (!source || draftSavePending.current) return false;
    draftSavePending.current = true;
    setSaveError(undefined);
    setSaveState("saving");
    try {
      const savingAiSecret = saveAi && hasAiSecret;
      const savingCloudSecret = saveCloud && hasCloudSecret;
      const next = {
        ...source,
        ai: saveAi && ai ? { ...ai, credentialConfigured: source.ai.credentialConfigured } : source.ai,
        cloud: saveCloud && cloud ? { ...cloud, enabled: source.cloud.enabled, credentialConfigured: source.cloud.credentialConfigured, baseVersion: source.cloud.baseVersion, lastSuccessAt: source.cloud.lastSuccessAt } : source.cloud,
      };
      await onUpdateSource(next);
      if (savingAiSecret) {
        await platform.saveAiCredential(source.sourceId, aiSecret);
      }
      if (saveAi) {
        setAiSecret("");
      }
      if (savingCloudSecret) {
        await platform.saveCloudCredential(source.sourceId, cloudSecret);
      }
      if (saveCloud) {
        setCloudSecret("");
      }
      if (savingAiSecret || savingCloudSecret) {
        try {
          await onReload();
        } catch (reason) {
          setSaveError(reason instanceof Error ? reason.message : String(reason));
          setSaveState("error");
          return true;
        }
      }
      setSaveState("saved");
      return true;
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : String(reason));
      setSaveState("error");
      return false;
    } finally {
      draftSavePending.current = false;
    }
  }

  function requestLeave(leave: () => void) {
    if (saveState === "saving" || pendingLeave) return;
    if (aiDirty || cloudDirty) {
      setSaveError(undefined);
      setPendingLeave(() => leave);
    } else {
      leave();
    }
  }

  useImperativeHandle(leaveRef, () => requestLeave);
  const requestClose = () => requestLeave(onClose);
  const historySettings = source?.storage ?? app.history;
  const refreshIntervals: [string, string][] = [["0",t("settings.off")],["30",t("settings.30Seconds")],["60",t("settings.1Minute")],["300",t("settings.5Minutes")],["900",t("settings.15Minutes")]];
  if (source && !refreshIntervals.some(([value]) => Number(value) === source.refresh.intervalSeconds)) {
    refreshIntervals.push([String(source.refresh.intervalSeconds), t("settings.customRefresh")]);
  }
  const isManaged = (path: string) => settings.managed.find((item) => item.path === path || path.startsWith(`${item.path}.`));

  function saveHistory(patch: Partial<DataSourceSettings["storage"]>) {
    if (source) {
      void saveSource({ ...source, storage: { ...source.storage, ...patch } });
    } else {
      void saveApp({ ...app, history: { ...app.history, ...patch } });
    }
  }

  async function runOperation(operation: () => Promise<void>) {
    setOperationError("");
    setOperationMessage("");
    try {
      await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : error;
      if (typeof message === "string" && message.endsWith("[credential-cleanup-pending]")) {
        setOperationError(t("settings.restoreCredentialCleanupPending"));
        return;
      }
      setOperationError(error instanceof Error ? error.message : t("settings.operationFailed"));
    }
  }

  async function resetLocalData() {
    const confirmation = window.prompt(t("settings.factoryResetDeletesAllLocalConnectionsSnapshotsSemantics"));
    if (confirmation !== "DELETE LOCAL DATA") return;
    const receipt = await platform.factoryReset(confirmation);
    await onFactoryReset(receipt);
  }

  async function confirmSourceDeletion(profile: DataSourceProfile, kind: "history" | "semantics" | "connection") {
    const impact = await platform.previewSourceDataDeletion(profile.id);
    const detail = kind === "connection" && isServerConnection(profile) ? t("serverConnection.removeImpact") : kind === "history"
      ? t("settings.snapshotRecordsApproximately", { value0: impact.snapshotRecords, value1: formatBytes(impact.snapshotBytes) })
      : kind === "semantics"
        ? t("settings.semanticLayoutRecordsAndPendingSyncItemsApproximately", { value0: impact.semanticRecords, value1: impact.pendingSyncRecords, value2: formatBytes(impact.semanticBytes + impact.syncQueueBytes) })
        : t("settings.connectionRecordAndItsDatabaseSystemCredentialStore", { value0: impact.connectionRecords, value1: impact.snapshotRecords, value2: impact.semanticRecords });
    return window.confirm(t("settings.forAffectedCloudProjectDataIsNotDeleted", { value0: kind === "connection" ? t("settings.delete.connection") : kind === "history" ? t("settings.delete.history") : t("settings.delete.semantics"), value1: profile.displayName, value2: detail }));
  }

  function deleteWorkspaceData(profile: DataSourceProfile, kind: "history" | "semantics") {
    void runOperation(async () => {
      if (!await confirmSourceDeletion(profile, kind)) return;
      const count = await platform.deleteSourceData(profile.id, {
        deleteConnection: false, deleteHistory: kind === "history", deleteSemantics: kind === "semantics", removeDatabaseCredential: false,
      });
      await onReload();
      setOperationMessage(t(kind === "history" ? "settings.deletedHistoryRecords" : "settings.deletedSemanticRecords", { value0: count }));
    });
  }

  function workspaceMaintenance(profile: DataSourceProfile) {
    return <>
      <Button type="button" variant="danger" onClick={() => deleteWorkspaceData(profile, "history")}>{t("settings.deleteHistory")}</Button>
      <Button type="button" variant="danger" onClick={() => deleteWorkspaceData(profile, "semantics")}>{t("settings.deleteSemantics")}</Button>
    </>;
  }

  async function updateSystemNotifications(enabled: boolean) {
    if (enabled && "Notification" in window) {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setOperationError(t("settings.systemNotificationPermissionWasNotGranted"));
        return;
      }
    }
    await saveApp({ ...app, notifications: { ...app.notifications, systemNotifications: enabled } });
  }



  function updateShortcut(command: string, binding: string) {
    const normalized = shortcutBindingId(binding);
    const workspace = runtime?.kind === "desktop" && desktopShortcutRows.find(([, key]) => shortcutBindingId(key) === normalized);
    if (workspace) {
      setOperationError(t("settings.isAlreadyAssignedTo", { value0: binding, value1: t(workspace[0]) }));
      return;
    }
    const duplicate = Object.entries(app.shortcuts.bindings).find(
      ([otherCommand, otherBinding]) =>
        otherCommand !== command && normalized && shortcutBindingId(otherBinding) === normalized,
    );
    if (duplicate) {
      setOperationError(t("settings.isAlreadyAssignedTo", { value0: binding, value1: commandLabel(duplicate[0]) }));
      return;
    }
    setOperationError("");
    void saveApp({ ...app, shortcuts: { bindings: { ...app.shortcuts.bindings, [command]: binding } } });
  }

  return (
    <ModalSurface label={t("settings.settings")} onDismiss={requestClose}>
    <section className="ds-surface settings-page">
      <header className="settings-header" data-tauri-drag-region="">
        <Button variant="ghost" className="settings-back" onClick={requestClose}>{t("settings.back")}</Button>
        <h1>{t("settings.settings")}</h1>
        <div className="settings-save-state" role="status">
          {saveState === "saving" ? t("settings.saving") : saveState === "saved" ? t("settings.savedLocally") : null}
        </div>
        <label className="settings-search">
          <span className="settings-visually-hidden">{t("settings.searchSettings")}</span>
          <ActionIcon name="search" />
          <input
            data-modal-focus
            type="search"
            placeholder={t("settings.searchSettingsDetail")}
            value={query}
            onChange={(event) => { setTargetSetting(undefined); setQuery(event.target.value); }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isKeyboardComposing(event.nativeEvent) || !fieldResults.length) return;
              event.preventDefault();
              openSetting(fieldResults[0].id, fieldResults[0].field);
            }}
          />
        </label>
      </header>

      <div className="settings-layout">
        <nav className="settings-navigation" aria-label={t("settings.settingsCategories")}>
          <label className="settings-category-picker">{t("settings.category")}<select className="ds-select" value={unavailableCloudLink ? "" : visibleCategory ?? ""} onChange={(event) => chooseCategory(event.target.value as SettingsCategory)} disabled={!filteredCategories.length}>
              {!filteredCategories.length ? <option value="">{t("settings.noResults")}</option> : null}
              {unavailableCloudLink ? <option value="" disabled>{t("settings.cloudSync")}</option> : null}
              {filteredCategories.map(([id]) => <option key={id} value={id}>{t(categoryMessages[id])}</option>)}
            </select>
          </label>
          <div className="settings-navigation-list" onKeyDown={(event) => {
            if (!(event.target instanceof HTMLButtonElement)) return;
            const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
            const index = buttons.indexOf(event.target);
            const next = event.key === "ArrowDown" ? (index + 1) % buttons.length : event.key === "ArrowUp" ? (index - 1 + buttons.length) % buttons.length : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : -1;
            if (next < 0) return;
            event.preventDefault();
            buttons[next]?.focus();
          }}>
            {navigationGroups.map((group) => {
              const items = group.items.filter(([id]) => filteredCategories.some(([visible]) => id === visible));
              return items.length ? <div className="settings-navigation-group" key={group.title}>
                <p>{t(group.title)}</p>
                {items.map(([id]) => <Button type="button" key={id} aria-current={visibleCategory === id ? "page" : undefined} onClick={() => chooseCategory(id)}>
                  <ActionIcon name={categoryIcons[id]} /><span>{t(categoryMessages[id])}</span>
                </Button>)}
              </div> : null;
            })}
          </div>
          <footer>
            <span>{runtime?.kind === "web" ? t("settings.webViewer") : t("settings.desktop")}</span>
            <small>v{runtime?.version ?? "0.1.0"}</small>
          </footer>
        </nav>

        <div className="settings-detail-pane">
        <main className="settings-content" ref={contentRef} tabIndex={-1}>
          {fieldResults.length ? <section className="settings-search-results" aria-label={t("settings.search.matches")}>
            {fieldResults.slice(0, 8).map((result) => <Button key={`${result.id}:${result.field}`} variant="ghost" onClick={() => openSetting(result.id, result.field)}>
              <span>{t(result.field)}</span><small>{t(categoryMessages[result.id])}</small>
            </Button>)}
          </section> : null}
          {unavailableCloudLink ? <SettingsSection title={t("settings.cloudSync")} description={t("settings.cloudUnavailableInViewer")}>
            <Button onClick={() => chooseCategory("general")}>{t("settings.general")}</Button>
          </SettingsSection> : null}
          {!filteredCategories.length ? <div className="settings-no-results"><ActionIcon name="search" /><h2>{t("settings.noSettingsFound")}</h2><p>{t("settings.tryAnotherSearchTerm")}</p><Button type="button" onClick={() => setQuery("")}>{t("settings.clearSearch")}</Button></div> : null}
          {saveState === "error" ? <p className="settings-operation-error" role="alert">{t("settings.saveFailed")}{saveError ? ` · ${saveError}` : null}</p> : null}
          {operationError ? <p className="settings-operation-error" role="alert">{t("settings.operationFailed")} <span>{operationError}</span></p> : null}
          {operationMessage ? <p className="settings-operation-message" role="status">{operationMessage}</p> : null}
          {visibleCategory === "general" ? (
            <SettingsSection title={t("settings.general")} description={t("settings.languageThemeStartupAndDatePreferences")}>
              <SettingsGroup title={t("settings.display")}>
              <SelectRow disabled={saveState === "saving"} searchKey="settings.language" label={t("settings.language")} value={app.general.language} onChange={(language) => void saveApp({ ...app, general: { ...app.general, language: language as AppSettings["general"]["language"] } })} options={[['system',t("settings.followSystem")],['zhCn','简体中文'],['en','English']]} />
              <SelectRow searchKey="settings.theme" label={t("settings.theme")} value={app.general.theme} onChange={(theme) => void saveApp({ ...app, general: { ...app.general, theme: theme as AppSettings["general"]["theme"] } })} options={[['system',t("settings.followSystem")],['dark',t("settings.dark")],['light',t("settings.light")]]} />
              <RangeRow searchKey="settings.uIScale" label={t("settings.uIScale")} value={app.general.uiScalePercent} min={90} max={125} unit="%" onChange={(uiScalePercent) => void saveApp({ ...app, general: { ...app.general, uiScalePercent } })} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.startup")}>
              <SelectRow searchKey="settings.startPage" label={t("settings.startPage")} value={app.general.startPage} onChange={(startPage) => void saveApp({ ...app, general: { ...app.general, startPage: startPage as AppSettings["general"]["startPage"] } })} options={[['lastDataSource',t("settings.lastDataSource")],['connection',t("settings.connectionPage")],['blank',t("settings.blankWorkspace")]]} />
              <ToggleRow searchKey="settings.reopenLastWorkspace" label={t("settings.reopenLastWorkspace")} description={t("settings.restoreTheLastSourceAndViewModeOn")} checked={app.general.reopenLastWorkspace} onChange={(reopenLastWorkspace) => void saveApp({ ...app, general: { ...app.general, reopenLastWorkspace } })} />
              <ToggleRow searchKey="settings.confirmBeforeQuit" label={t("settings.confirmBeforeQuit")} description={t(runtime?.kind === "desktop" && usesAppleKeyboard() ? "settings.doublePressQuitShortcut" : "settings.preventQuittingWhileAnImportSyncOrWrite")} checked={app.general.confirmBeforeQuit} onChange={(confirmBeforeQuit) => void saveApp({ ...app, general: { ...app.general, confirmBeforeQuit } })} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.dateTime")}>
              <SelectRow searchKey="settings.dateAndTimeFormat" label={t("settings.dateAndTimeFormat")} value={app.general.dateTimeFormat} onChange={(dateTimeFormat) => void saveApp({ ...app, general: { ...app.general, dateTimeFormat: dateTimeFormat as AppSettings["general"]["dateTimeFormat"] } })} options={[['local',t("settings.localFormat")],['iso8601','ISO 8601']]} />
              </SettingsGroup>
              <CategoryReset onReset={() => void saveApp({ ...app, general: defaultAppSettings().general })} />
            </SettingsSection>
          ) : null}

          {visibleCategory === "appearance" ? (
            <SettingsSection title={t("settings.appearance")} description={t("settings.workspaceDensityAccessibilityAndPanelDefaults")}>
              <SettingsGroup title={t("settings.textDensity")}>
              <SelectRow searchKey="settings.informationDensity" label={t("settings.informationDensity")} value={app.appearance.density} onChange={(density) => void saveApp({ ...app, appearance: { ...app.appearance, density: density as AppSettings["appearance"]["density"] } })} options={[['comfortable',t("settings.comfortable")],['compact',t("settings.compact")]]} />
              <RangeRow searchKey="settings.uIFontSize" label={t("settings.uIFontSize")} value={app.appearance.uiFontSize} min={11} max={18} unit=" px" onChange={(uiFontSize) => void saveApp({ ...app, appearance: { ...app.appearance, uiFontSize } })} />
              <RangeRow searchKey="settings.tableNodeFontSize" label={t("settings.tableNodeFontSize")} value={app.appearance.nodeFontSize} min={9} max={18} unit=" px" onChange={(nodeFontSize) => void saveApp({ ...app, appearance: { ...app.appearance, nodeFontSize } })} />
              <RangeRow searchKey="settings.monospaceFontSize" label={t("settings.monospaceFontSize")} value={app.appearance.monospaceFontSize} min={9} max={18} unit=" px" onChange={(monospaceFontSize) => void saveApp({ ...app, appearance: { ...app.appearance, monospaceFontSize } })} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.fileViewing")}>
                <SelectRow searchKey="settings.documentLayout" label={t("settings.documentLayout")}
                  description={t("settings.documentLayoutHint")} value={app.appearance.centerDocuments ? "center" : "fit"}
                  options={[["fit", t("settings.fitPane")], ["center", t("settings.centered")]]}
                  onChange={(mode) => void saveApp((current) => ({ ...current, appearance: { ...current.appearance, centerDocuments: mode === "center" } }))} />
                <SelectRow searchKey="settings.videoLayout" label={t("settings.videoLayout")}
                  description={t("settings.videoLayoutHint")} value={app.appearance.centerVideos ? "center" : "fit"}
                  options={[["fit", t("settings.fitPane")], ["center", t("settings.centered")]]}
                  onChange={(mode) => void saveApp((current) => ({ ...current, appearance: { ...current.appearance, centerVideos: mode === "center" } }))} />
                <NumberRow searchKey="settings.readingWidth" label={t("settings.readingWidth")} unit="320–3840 px"
                  min={320} max={3840} value={app.appearance.readingWidth ?? defaultAppSettings().appearance.readingWidth}
                  onChange={(readingWidth) => void saveApp((current) => ({ ...current, appearance: { ...current.appearance, readingWidth } }))} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.accessibility")}>
              <ToggleRow searchKey="settings.reduceMotion" label={t("settings.reduceMotion")} checked={app.appearance.reduceMotion} onChange={(reduceMotion) => void saveApp({ ...app, appearance: { ...app.appearance, reduceMotion } })} />
              <ToggleRow searchKey="settings.highContrastRelations" label={t("settings.highContrastRelations")} checked={app.appearance.highContrastRelations} onChange={(highContrastRelations) => void saveApp({ ...app, appearance: { ...app.appearance, highContrastRelations } })} />
              <ToggleRow searchKey="settings.colorBlindFriendlyRiskPalette" label={t("settings.colorBlindFriendlyRiskPalette")} checked={app.appearance.colorBlindPalette} onChange={(colorBlindPalette) => void saveApp({ ...app, appearance: { ...app.appearance, colorBlindPalette } })} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.workspacePanels")}>
              <RangeRow searchKey="settings.leftSidebarDefaultWidth" label={t("settings.leftSidebarDefaultWidth")} value={app.appearance.leftSidebarWidth} min={220} max={480} unit=" px" onChange={(leftSidebarWidth) => void saveApp({ ...app, appearance: { ...app.appearance, leftSidebarWidth } })} />
              <ToggleRow label={t("settings.leftSidebarExpandedByDefault")} checked={app.appearance.leftSidebarExpanded} onChange={(leftSidebarExpanded) => void saveApp({ ...app, appearance: { ...app.appearance, leftSidebarExpanded } })} />
              <RangeRow searchKey="settings.rightInspectorDefaultWidth" label={t("settings.rightInspectorDefaultWidth")} value={app.appearance.rightSidebarWidth} min={240} max={520} unit=" px" onChange={(rightSidebarWidth) => void saveApp({ ...app, appearance: { ...app.appearance, rightSidebarWidth } })} />
              <ToggleRow label={t("settings.rightInspectorExpandedByDefault")} checked={app.appearance.rightSidebarExpanded} onChange={(rightSidebarExpanded) => void saveApp({ ...app, appearance: { ...app.appearance, rightSidebarExpanded } })} />
              <ToggleRow searchKey="settings.restoreSidebarState" label={t("settings.restoreSidebarState")} checked={app.appearance.restoreSidebarState} onChange={(restoreSidebarState) => void saveApp({ ...app, appearance: { ...app.appearance, restoreSidebarState } })} />
              </SettingsGroup>
              <Button type="button" className="secondary-setting-action" onClick={() => void saveApp({ ...app, appearance: defaultAppSettings().appearance })}>{t("settings.resetWorkspacePanels")}</Button>
            </SettingsSection>
          ) : null}

          {visibleCategory === "canvas" ? (
            <SettingsSection title={t("settings.canvasER")} description={t("settings.chooseWhatTheModelShowsAndHowRelationships")} managed={isManaged("canvas")}>
              <SettingsGroup title={t("settings.tableContents")}>
              <ToggleRow label={t("settings.showSchemaInTableHeaders")} checked={app.canvas.showSchema} onChange={(showSchema) => void saveApp({ ...app, canvas: { ...app.canvas, showSchema } })} />
              <ToggleRow label={t("settings.showTableAndFieldComments")} checked={app.canvas.showColumnComments} onChange={(showColumnComments) => void saveApp({ ...app, canvas: { ...app.canvas, showColumnComments, showTableComments: showColumnComments } })} />
              <ToggleRow searchKey="settings.showColumnTypes" label={t("settings.showColumnTypes")} checked={app.canvas.showColumnTypes} onChange={(showColumnTypes) => void saveApp({ ...app, canvas: { ...app.canvas, showColumnTypes } })} />
              <ToggleRow searchKey="settings.showNullability" label={t("settings.showNullability")} checked={app.canvas.showColumnNullable} onChange={(showColumnNullable) => void saveApp({ ...app, canvas: { ...app.canvas, showColumnNullable } })} />
              <ToggleRow searchKey="settings.showDefaultValues" label={t("settings.showDefaultValues")} checked={app.canvas.showColumnDefaults} onChange={(showColumnDefaults) => void saveApp({ ...app, canvas: { ...app.canvas, showColumnDefaults } })} />
              <ToggleRow searchKey="settings.showKeyBadges" label={t("settings.showKeyBadges")} checked={app.canvas.showKeyBadges} onChange={(showKeyBadges) => void saveApp({ ...app, canvas: { ...app.canvas, showKeyBadges } })} />
              <SelectRow searchKey="settings.indexes" label={t("settings.indexes")} value={app.canvas.indexes} onChange={(indexes) => void saveApp({ ...app, canvas: { ...app.canvas, indexes: indexes as AppSettings["canvas"]["indexes"] } })} options={[['expanded',t("settings.alwaysVisible")],['collapsed',t("settings.collapsed")],['hidden',t("settings.hidden")]]} />
              <RangeRow label={t("settings.columnsInitiallyVisible")} value={app.canvas.maxInitialColumns} min={10} max={200} unit={t("settings.fields")} onChange={(maxInitialColumns) => void saveApp({ ...app, canvas: { ...app.canvas, maxInitialColumns } })} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.relationships")}>
              <ToggleRow searchKey="settings.physicalForeignKeys" label={t("settings.physicalForeignKeys")} checked={app.canvas.showDeclaredRelationships} onChange={(showDeclaredRelationships) => void saveApp({ ...app, canvas: { ...app.canvas, showDeclaredRelationships } })} />
              <ToggleRow searchKey="settings.inferredRelationships" label={t("settings.inferredRelationships")} description={t("settings.suggestionsRemainVisuallyDistinctFromDatabaseConstraints")} checked={app.canvas.showInferredRelationships} onChange={(showInferredRelationships) => void saveApp({ ...app, canvas: { ...app.canvas, showInferredRelationships } })} />
              <ToggleRow label={t("settings.fieldToFieldEdges")} checked={app.canvas.fieldLevelEdges} onChange={(fieldLevelEdges) => void saveApp({ ...app, canvas: { ...app.canvas, fieldLevelEdges } })} />
              <ToggleRow label={t("settings.relationshipNames")} checked={app.canvas.showRelationNames} onChange={(showRelationNames) => void saveApp({ ...app, canvas: { ...app.canvas, showRelationNames } })} />
              <ToggleRow label={t("settings.cardinality")} checked={app.canvas.showCardinality} onChange={(showCardinality) => void saveApp({ ...app, canvas: { ...app.canvas, showCardinality } })} />
              <ToggleRow label={t("settings.referentialActions")} checked={app.canvas.showReferentialActions} onChange={(showReferentialActions) => void saveApp({ ...app, canvas: { ...app.canvas, showReferentialActions } })} />
              <RangeRow label={t("settings.relationshipHighlightDepth")} value={app.canvas.relationshipHighlightDepth} min={0} max={2} unit={t("settings.hops")} onChange={(relationshipHighlightDepth) => void saveApp({ ...app, canvas: { ...app.canvas, relationshipHighlightDepth } })} />
              <SelectRow searchKey="settings.edgeStyle" label={t("settings.edgeStyle")} value={app.canvas.edgeStyle} onChange={(edgeStyle) => void saveApp({ ...app, canvas: { ...app.canvas, edgeStyle: edgeStyle as AppSettings["canvas"]["edgeStyle"] } })} options={[['orthogonal',t("settings.orthogonal")],['curved',t("settings.curved")]]} />
              <SelectRow label={t("settings.edgeNotation")} value={app.canvas.edgeNotation ?? "arrow"} onChange={(edgeNotation) => void saveApp({ ...app, canvas: { ...app.canvas, edgeNotation: edgeNotation as NonNullable<AppSettings["canvas"]["edgeNotation"]> } })} options={[['arrow',t("settings.arrowNotation")],['crowsFoot',t("settings.crowsFootNotation")]]} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.layout")}>
              <SelectRow searchKey="settings.layoutDirection" label={t("settings.layoutDirection")} value={app.canvas.layoutDirection} onChange={(layoutDirection) => void saveApp({ ...app, canvas: { ...app.canvas, layoutDirection: layoutDirection as AppSettings["canvas"]["layoutDirection"] } })} options={[['leftToRight',t("settings.leftToRight")],['topToBottom',t("settings.topToBottom")]]} />
              <RangeRow searchKey="settings.nodeSpacing" label={t("settings.nodeSpacing")} value={app.canvas.nodeSpacing} min={30} max={180} unit=" px" onChange={(nodeSpacing) => void saveApp({ ...app, canvas: { ...app.canvas, nodeSpacing } })} />
              <RangeRow label={t("settings.layerSpacing")} value={app.canvas.layerSpacing} min={40} max={300} unit=" px" onChange={(layerSpacing) => void saveApp({ ...app, canvas: { ...app.canvas, layerSpacing } })} />
              <RangeRow label={t("settings.edgeSpacing")} value={app.canvas.edgeSpacing} min={8} max={100} unit=" px" onChange={(edgeSpacing) => void saveApp({ ...app, canvas: { ...app.canvas, edgeSpacing } })} />
              <RangeRow label={t("settings.largeModelThreshold")} value={app.canvas.largeModelThreshold} min={100} max={2000} unit={t("settings.tables")} onChange={(largeModelThreshold) => void saveApp({ ...app, canvas: { ...app.canvas, largeModelThreshold } })} />
              </SettingsGroup>
            </SettingsSection>
          ) : null}

          {visibleCategory === "terminal" && terminalAvailable ? (() => {
            const term = app.terminal ?? defaultAppSettings().terminal!;
            const saveTerminal = (patch: Partial<NonNullable<AppSettings["terminal"]>>) =>
              saveApp((current) => ({
                ...current, terminal: { ...(current.terminal ?? defaultAppSettings().terminal!), ...patch },
              }));
            return (
              <SettingsSection title={t("settings.terminal.title")} description={t("settings.terminal.description")}>
                <SettingsGroup title={t("settings.terminal.appearanceGroup")}>
                  <SelectRow searchKey="settings.terminal.palette" label={t("settings.terminal.palette")} value={term.palette ?? "application"}
                    onChange={(palette) => void saveTerminal({ palette: palette as NonNullable<AppSettings["terminal"]>["palette"] })}
                    options={[["application", t("settings.terminal.paletteApplication")], ["nord", t("settings.terminal.paletteNord")], ["solarizedLight", t("settings.terminal.paletteSolarizedLight")]]} />
                  <TextRow searchKey="settings.terminal.fontFamily" label={t("settings.terminal.fontFamily")} value={term.fontFamily} placeholder={t("settings.terminal.fontFamilyPlaceholder")} onChange={(fontFamily) => void saveTerminal({ fontFamily })} />
                  <RangeRow searchKey="settings.terminal.fontSize" label={t("settings.terminal.fontSize")} value={term.fontSize} min={10} max={28} unit=" px" onChange={(fontSize) => void saveTerminal({ fontSize })} />
                  <SelectRow searchKey="settings.terminal.cursorStyle" label={t("settings.terminal.cursorStyle")} value={term.cursorStyle} onChange={(cursorStyle) => void saveTerminal({ cursorStyle: cursorStyle as NonNullable<AppSettings["terminal"]>["cursorStyle"] })} options={[["block", t("settings.terminal.cursorBlock")], ["bar", t("settings.terminal.cursorBar")], ["underline", t("settings.terminal.cursorUnderline")]]} />
                  <SelectRow label={t("settings.terminal.cursorWidth")} description={t("settings.terminal.cursorWidthHint")}
                    value={String(term.cursorWidth ?? 1)} disabled={term.cursorStyle !== "bar"}
                    onChange={(cursorWidth) => void saveTerminal({ cursorWidth: Number(cursorWidth) })}
                    options={[1, 2, 3, 4, 5].map((width) => [String(width), `${width} px`])} />
                  <ToggleRow label={t("settings.terminal.cursorBlink")} checked={term.cursorBlink} onChange={(cursorBlink) => void saveTerminal({ cursorBlink })} />
                  <SelectRow
                    label={t("settings.terminal.cursorInactiveStyle")}
                    description={t("settings.terminal.cursorInactiveStyleHint")}
                    value={term.cursorInactiveStyle ?? "outline"}
                    onChange={(cursorInactiveStyle) => void saveTerminal({ cursorInactiveStyle: cursorInactiveStyle as NonNullable<AppSettings["terminal"]>["cursorInactiveStyle"] })}
                    options={[
                      ["outline", t("settings.terminal.cursorInactiveOutline")],
                      ["none", t("settings.terminal.cursorInactiveNone")],
                      ["block", t("settings.terminal.cursorBlock")],
                      ["bar", t("settings.terminal.cursorBar")],
                      ["underline", t("settings.terminal.cursorUnderline")],
                    ]}
                  />
                  <div className="setting-row">
                    <span>
                      <strong>{t("settings.terminal.cursorColor")}</strong>
                      <small>{t("settings.terminal.cursorColorHint")}</small>
                    </span>
                    <span className="terminal-color-control">
                      <input
                        type="color"
                        aria-label={t("settings.terminal.cursorColor")}
                        value={term.cursorColor || "#007aff"}
                        onChange={(event) => void saveTerminal({ cursorColor: event.target.value })}
                      />
                      <code>{term.cursorColor || t("settings.terminal.colorThemeDefault")}</code>
                      {term.cursorColor ? (
                        <Button type="button" size="small" onClick={() => void saveTerminal({ cursorColor: "" })}>
                          {t("settings.terminal.resetColor")}
                        </Button>
                      ) : null}
                    </span>
                  </div>
                  <div className="setting-row">
                    <span>
                      <strong>{t("settings.terminal.cursorTextColor")}</strong>
                      <small>{t("settings.terminal.cursorTextColorHint")}</small>
                    </span>
                    <span className="terminal-color-control">
                      <input
                        type="color"
                        aria-label={t("settings.terminal.cursorTextColor")}
                        disabled={term.cursorStyle !== "block"}
                        value={term.cursorTextColor || "#ffffff"}
                        onChange={(event) => void saveTerminal({ cursorTextColor: event.target.value })}
                      />
                      <code>{term.cursorTextColor || t("settings.terminal.colorThemeDefault")}</code>
                      {term.cursorTextColor ? (
                        <Button type="button" size="small" onClick={() => void saveTerminal({ cursorTextColor: "" })}>
                          {t("settings.terminal.resetColor")}
                        </Button>
                      ) : null}
                    </span>
                  </div>
                </SettingsGroup>
                <SettingsGroup title={t("settings.terminal.behaviorGroup")}>
                  <NumberRow searchKey="settings.terminal.scrollback" label={t("settings.terminal.scrollback")} value={term.scrollback} min={500} max={50000} unit={t("settings.terminal.scrollbackLines")} onChange={(scrollback) => void saveTerminal({ scrollback })} />
                  <TextRow searchKey="settings.terminal.defaultShell" label={t("settings.terminal.defaultShell")} value={term.defaultShell} placeholder={t("settings.terminal.defaultShellPlaceholder")} onChange={(defaultShell) => void saveTerminal({ defaultShell })} />
                  <ToggleRow label={t("settings.terminal.copyOnSelect")} checked={term.copyOnSelect} onChange={(copyOnSelect) => void saveTerminal({ copyOnSelect })} />
                  <ToggleRow
                    label={t("settings.terminal.optionAsMeta")}
                    description={t("settings.terminal.optionAsMetaHint")}
                    checked={Boolean(term.optionAsMeta)}
                    onChange={(optionAsMeta) => void saveTerminal({ optionAsMeta })}
                  />
                  <ToggleRow
                    label={t("terminal.restore.settingLabel")}
                    description={t("terminal.restore.settingHint")}
                    checked={term.restoreWorkspaceLayout !== false}
                    onChange={(restoreWorkspaceLayout) => {
                      if (!restoreWorkspaceLayout) clearSavedTerminalWorkspaceLayout();
                      void saveTerminal({ restoreWorkspaceLayout });
                    }}
                  />
                  <div className="setting-action-row">
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        clearSavedTerminalWorkspaceLayout();
                        setOperationMessage(t("terminal.restore.cleared"));
                      }}
                    >
                      {t("terminal.restore.clearSaved")}
                    </Button>
                  </div>
                </SettingsGroup>
                {isMas ? (
                  <SettingsGroup title={t("settings.terminal.sandboxGroup")}>
                    <StatusCard
                      status={term.defaultCwd ? t("settings.terminal.folderAuthorized") : t("settings.terminal.folderContainerDefault")}
                      label={term.defaultCwd || t("settings.terminal.folderContainerHint")}
                    />
                    <div className="setting-action-row">
                      <Button
                        type="button"
                        onClick={() => void runOperation(async () => {
                          const picked = await platform.pickWorkspacePath("terminalFolder");
                          if (!picked) return;
                          if (!await saveTerminal({ defaultCwd: picked })) return;
                          setOperationMessage(t("settings.terminal.folderSaved", { value0: picked }));
                        })}
                      >
                        {t("settings.terminal.chooseDefaultFolder")}
                      </Button>
                      {term.defaultCwd ? (
                        <Button
                          type="button"
                          variant="danger"
                          onClick={() => void runOperation(async () => {
                            const target = term.defaultCwd ?? "";
                            const receipt = platform.terminal?.revokeFolderAccess
                              ? await platform.terminal.revokeFolderAccess(target)
                              : { revoked: true, activeSessions: 0 };
                            if (!await saveTerminal({ defaultCwd: "" })) return;
                            setOperationMessage(
                              receipt.activeSessions > 0
                                ? t("settings.terminal.folderRevokedWithActiveSessions", { value0: receipt.activeSessions })
                                : t("settings.terminal.folderRevoked"),
                            );
                          })}
                        >
                          {t("settings.terminal.revokeFolder")}
                        </Button>
                      ) : null}
                    </div>
                    <ToggleRow
                      label={t("settings.terminal.useUserShellConfig")}
                      checked={Boolean(term.useUserShellConfig)}
                      onChange={(useUserShellConfig) => void saveTerminal({ useUserShellConfig })}
                    />
                    {term.useUserShellConfig ? (
                      <div className="setting-action-row">
                        <p className="settings-empty-inline">{t("settings.terminal.userShellConfigBoundaryHint")}</p>
                        <Button
                          type="button"
                          onClick={() => void saveTerminal({ useUserShellConfig: false })}
                        >
                          {t("settings.terminal.revertToBuiltinConfig")}
                        </Button>
                      </div>
                    ) : null}
                    <details className="settings-disclosure">
                      <summary>{t("settings.terminal.optionalHomeSummary")}</summary>
                      <p className="settings-empty-inline">{t("settings.terminal.optionalHomeHint")}</p>
                      <StatusCard
                        status={term.customHomeDir ? t("settings.terminal.homeAuthorized") : t("settings.terminal.homeContainerDefault")}
                        label={term.customHomeDir || t("settings.terminal.homeContainerLabel")}
                      />
                      <div className="setting-action-row">
                        <Button
                          type="button"
                          onClick={() => void runOperation(async () => {
                            const picked = await platform.pickWorkspacePath("terminalHomeFolder");
                            if (!picked) return;
                            if (!await saveTerminal({ customHomeDir: picked })) return;
                            setOperationMessage(t("settings.terminal.homeSaved", { value0: picked }));
                          })}
                        >
                          {t("settings.terminal.chooseHomeFolder")}
                        </Button>
                        {term.customHomeDir ? (
                          <Button
                            type="button"
                            variant="danger"
                            onClick={() => void runOperation(async () => {
                              const target = term.customHomeDir ?? "";
                              const receipt = platform.terminal?.revokeFolderAccess
                                ? await platform.terminal.revokeFolderAccess(target)
                                : { revoked: true, activeSessions: 0 };
                              if (!await saveTerminal({ customHomeDir: "" })) return;
                              setOperationMessage(
                                receipt.activeSessions > 0
                                  ? t("settings.terminal.folderRevokedWithActiveSessions", { value0: receipt.activeSessions })
                                  : t("settings.terminal.homeRevoked"),
                              );
                            })}
                          >
                            {t("settings.terminal.revokeHomeFolder")}
                          </Button>
                        ) : null}
                      </div>
                    </details>
                  </SettingsGroup>
                ) : null}
                <Button type="button" className="secondary-setting-action" onClick={() => void saveApp((current) => ({ ...current, terminal: defaultAppSettings().terminal }))}>{t("settings.terminal.reset")}</Button>
              </SettingsSection>
            );
          })() : null}

          {visibleCategory === "data-sources" ? (
            <SettingsSection title={t("settings.dataSources")} description={t("settings.connectionBehaviorAndSchemaRefreshPolicy")}>
              <StatusCard status={currentConnection ? t("settings.configured") : t("settings.noActiveSource")} label={t(plural(connections.length) === "one" ? "settings.sources.count.one" : "settings.sources.count.other", { count: connections.length })} />
              <SettingsGroup title={t("settings.connectionDefaults")}>
              <SelectRow searchKey="settings.defaultDatabaseEngine" label={t("settings.defaultDatabaseEngine")} value={app.connectionDefaults.databaseEngine} onChange={(databaseEngine) => void saveApp({ ...app, connectionDefaults: { ...app.connectionDefaults, databaseEngine: databaseEngine as AppSettings["connectionDefaults"]["databaseEngine"] } })} options={[['postgreSql','PostgreSQL'],['mySql','MySQL'],['sqlite','SQLite']]} />
              <SelectRow searchKey="settings.defaultSSLMode" label={t("settings.defaultSSLMode")} value={app.connectionDefaults.sslMode} onChange={(sslMode) => void saveApp({ ...app, connectionDefaults: { ...app.connectionDefaults, sslMode: sslMode as AppSettings["connectionDefaults"]["sslMode"] } })} options={[['disable',t("settings.disable")],['prefer',t("settings.prefer")],['require',t("settings.require")],['verifyCa',t("settings.verifyCA")],['verifyFull',t("settings.verifyFull")]]} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.savedConnections")}>
              <div className="data-source-settings-list">{connections.length === 0 ? <p className="settings-empty-inline">{t("settings.noSavedConnectionsAddADataSourceFrom")}</p> : null}{connections.map((profile) => <article key={profile.id}><div><header><strong>{profile.displayName}</strong>{currentConnection?.id === profile.id ? <small>{t("settings.activeConnection")}</small> : null}</header><span>{profile.databaseType === "sqlite" ? "SQLite" : profile.databaseType === "mySql" ? "MySQL" : "PostgreSQL"} · {profile.databaseType === "sqlite" ? profile.sqlite?.path ?? t("sqlite.unbound") : `${profile.host}:${profile.port}${profile.database ? `/${profile.database}` : ""} · SSL ${profile.sslMode}`}</span></div>
                <div className="setting-action-row"><Button type="button" onClick={() => void runOperation(async () => { const displayName = window.prompt(t("settings.renameDataSource"), profile.displayName)?.trim(); if (!displayName || displayName === profile.displayName) return; await platform.renameDataSource(profile.id, displayName); await onDataSourcesChanged(); setOperationMessage(t("settings.dataSourceRenamed")); })}>{t("settings.rename")}</Button><Button type="button" onClick={() => void runOperation(async () => { const copy = await platform.duplicateDataSource(profile.id); await onDataSourcesChanged(); setOperationMessage(t("settings.createdWithoutCredentialsSelectItInTheConnection", { value0: copy.displayName })); })}>{t("settings.duplicateParameters")}</Button></div>
                <details className="settings-disclosure"><summary>{t("settings.connectionMaintenance")}</summary><div className="setting-action-row"><Button type="button" variant="danger" disabled={profile.databaseType === "sqlite"} onClick={() => void runOperation(async () => { if (!window.confirm(t("settings.forgetTheSavedDatabaseAndSSHPasswordsFor", { value0: profile.displayName }))) return; await platform.clearCredentials(profile.id, { database: true, ai: false, cloud: false }); setOperationMessage(t("settings.databaseAndSSHCredentialsRemovedFromSystemCredential")); })}>{t("settings.forgetPassword")}</Button>{!isServerConnection(profile) ? workspaceMaintenance(profile) : null}<Button type="button" variant="danger" className="danger-setting-action" onClick={() => void runOperation(async () => { if (!await confirmSourceDeletion(profile, "connection")) return; await platform.deleteSourceData(profile.id, { deleteConnection: true, deleteHistory: false, deleteSemantics: false, removeDatabaseCredential: true }); const removedIds = [profile.id, ...dataSources.filter((item) => item.serverSourceId === profile.id).map((item) => item.id)]; discardAdaptationForSource(removedIds); for (const removedId of removedIds) { clearWorkingSet({ type: "database", sourceId: removedId }); resetSemanticSyncState(removedId); } notifySemanticStatusChanged(); if (queryClient) await queryClient.invalidateQueries({ queryKey: ["personal-search-aliases"] }); await onDataSourcesChanged(); await onReload(); setOperationMessage(t("settings.dataSourceConnectionRemoved")); })}>{t("settings.removeConnection")}</Button></div></details>
              </article>)}</div>
              </SettingsGroup>
              {currentConnection && activeProfile?.serverSourceId === currentConnection.id ? <SettingsGroup title={t("settings.currentDatabaseMaintenance", { database: activeProfile.database })}>
                <div className="setting-action-row">{workspaceMaintenance(activeProfile)}</div>
              </SettingsGroup> : null}
              {source ? <>
              <SettingsGroup title={t("settings.refreshNotifications")}>
                <SelectRow searchKey="settings.automaticRefresh" label={t("settings.automaticRefresh")} value={String(source.refresh.intervalSeconds)} onChange={(value) => void saveSource({ ...source, refresh: { ...source.refresh, intervalSeconds: Number(value) } })} options={refreshIntervals} />
                <NumberRow searchKey="settings.customRefreshInterval" label={t("settings.customRefreshInterval")} value={source.refresh.intervalSeconds} min={0} max={86400} unit={t("settings.seconds0Disables")} onChange={(intervalSeconds) => void saveSource({ ...source, refresh: { ...source.refresh, intervalSeconds } })} />
                <ToggleRow label={t("settings.pauseRefreshInBackground")} checked={source.refresh.pauseInBackground} onChange={(pauseInBackground) => void saveSource({ ...source, refresh: { ...source.refresh, pauseInBackground } })} />
                <SelectRow label={t("settings.schemaChangeNotificationsForThisSource")} value={source.refresh.changeNotifications} onChange={(changeNotifications) => void saveSource({ ...source, refresh: { ...source.refresh, changeNotifications: changeNotifications as DataSourceSettings["refresh"]["changeNotifications"] } })} options={[['all',t("settings.allChanges")],['highRisk',t("settings.highRiskOnly")],['off',t("settings.off")]]} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.connectionBehavior")}>
                <NumberRow searchKey="settings.connectionTimeout" label={t("settings.connectionTimeout")} value={source.refresh.connectionTimeoutSeconds} min={1} max={120} unit={t("settings.seconds")} onChange={(connectionTimeoutSeconds) => void saveSource({ ...source, refresh: { ...source.refresh, connectionTimeoutSeconds } })} />
                <NumberRow label={t("settings.introspectionTimeout")} value={source.refresh.introspectionTimeoutSeconds} min={1} max={600} unit={t("settings.seconds")} onChange={(introspectionTimeoutSeconds) => void saveSource({ ...source, refresh: { ...source.refresh, introspectionTimeoutSeconds } })} />
                <ToggleRow label={t("settings.autoConnectOnLaunch")} description={t("dbContext.autoConnectHint")} checked={source.refresh.autoConnect} onChange={(autoConnect) => void saveSource({ ...source, refresh: { ...source.refresh, autoConnect } })} />
              </SettingsGroup>
                <div className="data-boundary"><h3>{t("settings.postgreSQLEventTriggerEnhancement")}</h3><p>{t("settings.statusNotInstalledOrInspectedNodalStudioOnly")}</p><Button type="button" disabled={!activeSourceId || dataSources.find((profile) => profile.id === activeSourceId)?.databaseType !== "postgreSql"} onClick={() => void runOperation(async () => { if (!activeSourceId) return; setEventTriggerScript(await platform.generateEventTriggerScript(activeSourceId)); })}>{t("settings.generateReviewScript")}</Button>{eventTriggerScript ? <><pre>{eventTriggerScript}</pre><Button type="button" onClick={() => void navigator.clipboard.writeText(eventTriggerScript)}>{t("settings.copyScript")}</Button></> : null}</div>
              </> : <Unavailable runtime={runtime} />}
            </SettingsSection>
          ) : null}

          {visibleCategory === "history" ? (
            <SettingsSection title={t("settings.historyStorage")} description={t("settings.snapshotCaptureRetentionAndLocalDiskLimits")}>
              <SettingsGroup title={t("settings.captureRetention")}>
              <SelectRow searchKey="settings.captureSnapshots" label={t("settings.captureSnapshots")} value={historySettings.capturePolicy} onChange={(capturePolicy) => saveHistory({ capturePolicy: capturePolicy as AppSettings["history"]["capturePolicy"] })} options={[['onChange',t("settings.onStructuralChange")],['interval',t("settings.fixedInterval")],['manual',t("settings.manualOnly")]]} />
              <SelectRow searchKey="settings.retention" label={t("settings.retention")} value={historySettings.retention} onChange={(retention) => saveHistory({ retention: retention as AppSettings["history"]["retention"] })} options={[['forever',t("settings.keepForever")],['count',t("settings.keepLatestCount")],['days',t("settings.keepRecentDays")]]} />
              {historySettings.retention !== "forever" ? <NumberRow label={historySettings.retention === "days" ? t("settings.daysToKeep") : t("settings.snapshotsToKeep")} value={historySettings.retentionValue} min={1} max={3650} onChange={(retentionValue) => saveHistory({ retentionValue })} /> : null}
              <ToggleRow label={t("settings.preserveHighRiskChanges")} checked={historySettings.preserveHighRisk} onChange={(preserveHighRisk) => saveHistory({ preserveHighRisk })} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.diskUsage")}>
              <NumberRow searchKey="settings.storageWarning" label={t("settings.storageWarning")} value={app.history.storageWarningMegabytes} min={128} max={102400} unit="MB" onChange={(storageWarningMegabytes) => void saveApp({ ...app, history: { ...app.history, storageWarningMegabytes } })} />
              <div className="setting-action-row"><Button type="button" onClick={() => void runOperation(async () => setStorageUsage(await platform.getStorageUsage()))}>{t("settings.viewStorageUsage")}</Button><Button type="button" onClick={() => void runOperation(async () => { const cleared = await resetLocalAdaptation(); clearWorkingSet(); invalidateSemanticIndex(); notifySemanticStatusChanged(); setOperationMessage(cleared ? t("settings.clearedCacheRecords", { value0: cleared }) : t("settings.noRegenerableCacheIsCurrentlyStored")); })}>{t("settings.clearCache")}</Button><Button type="button" onClick={() => void runOperation(async () => { if (!window.confirm(t("settings.clearSavedCanvasLayoutsSnapshotsAndSemanticsWill"))) return; await platform.clearLayouts(activeSourceId); setStorageUsage(await platform.getStorageUsage()); })}>{t("settings.clearLayouts")}</Button><Button type="button" onClick={() => void runOperation(async () => { const info = await platform.getDiagnosticInfo(); setDiagnosticInfo(info); setOperationMessage(t("settings.localDatabaseDirectory", { value0: info.dataDirectory })); })}>{t("settings.showLocalDatabaseLocation")}</Button></div>
              {storageUsage ? <StorageUsageCard usage={storageUsage} /> : null}
              </SettingsGroup>
              <SettingsGroup title={t("settings.portableBackups")}>
              <TextRow readOnly={isMas} searchKey="settings.portableBackupPath" label={t("settings.portableBackupPath")} value={backupPath} placeholder="/absolute/path/model.nodalmodel" onChange={setBackupPath} />
              <div className="setting-action-row"><Button onClick={() => void runOperation(async () => { const path = await platform.pickWorkspacePath("saveBackup"); if (path) setBackupPath(path); })}>{t("submission.saveLocation")}</Button><Button onClick={() => void runOperation(async () => { const path = await platform.pickWorkspacePath("openBackup"); if (path) setBackupPath(path); })}>{t("submission.openFile")}</Button></div>
              <div className="setting-action-row"><Button type="button" disabled={!activeSourceId || !backupPath || runtime?.kind === "web"} onClick={() => void runOperation(async () => { if (!activeSourceId) return; const receipt = await platform.exportPortableBackup(activeSourceId, backupPath); setOperationMessage(t("settings.backedUpSnapshotsAndAnnotations", { value0: receipt.snapshots, value1: receipt.annotations })); })}>{t("settings.exportBackup")}</Button><Button type="button" disabled={!backupPath || runtime?.kind === "web"} onClick={() => void runOperation(async () => { const preview = await platform.previewPortableBackup(backupPath); const identity = [preview.sourceLabel, preview.databaseName, preview.databaseType].filter(Boolean).join(" · "); const accepted = window.confirm(t("settings.importBackupFormatVExportedSnapshotsAnnotationsViews", { value0: identity || preview.sourceId, value1: preview.formatVersion, value2: formatDate(preview.exportedAt, locale, app.general.dateTimeFormat), value3: preview.snapshots, value4: preview.annotations, value5: preview.savedViews, value6: preview.willUpdateExistingSource ? t("settings.backup.updateSource") : t("settings.backup.createSource"), value7: preview.conflictStrategy })); if (!accepted) return; const receipt = await platform.importPortableBackup(backupPath); await Promise.all([onDataSourcesChanged(), onReload()]); setOperationMessage(t("settings.restoredSnapshotsAndAnnotations", { value0: receipt.snapshots, value1: receipt.annotations })); })}>{t("settings.previewImport")}</Button></div>
              </SettingsGroup>
            </SettingsSection>
          ) : null}

          {visibleCategory === "git" ? (
            <SettingsSection title={t("settings.gitCollaboration")} description={t("settings.reviewableSemanticsWithoutMonolithicModelConflicts")}>
              <details className="settings-disclosure"><summary>{t("settings.howSharedDescriptionsAreReviewed")}</summary><p>{t("settings.sharedDescriptionsContainTextOnlyWithoutPerObject")}</p></details>
              <StatusCard status={source?.git.repositoryPath ? t("settings.configured") : t("settings.off")} label={t("settings.manualExportAndImportNodalStudioNeverCommits")} />
              {source ? <>
              <SettingsGroup title={t("settings.repository")}>
                <TextRow readOnly={isMas} searchKey="settings.repositoryPath" label={t("settings.repositoryPath")} value={source.git.repositoryPath} placeholder="/path/to/repository" onChange={(repositoryPath) => void saveSource({ ...source, git: { ...source.git, repositoryPath } })} />
                <div className="setting-action-row"><Button onClick={() => void runOperation(async () => { const path = await platform.pickWorkspacePath("repository"); if (path) await saveSource({ ...source, git: { ...source.git, repositoryPath: path } }); })}>{t("submission.chooseFolder")}</Button></div>
                <ToggleRow searchKey="settings.commitReminder" label={t("settings.commitReminder")} checked={source.git.commitReminders} onChange={(commitReminders) => void saveSource({ ...source, git: { ...source.git, commitReminders } })} />
                <div className="setting-action-row"><Button type="button" disabled={!activeSourceId || !source.git.repositoryPath} onClick={() => void runOperation(async () => { if (!activeSourceId) return; setMergeStatus(await platform.checkMergeDriver(activeSourceId, source.git.repositoryPath)); })}>{t(isMas ? "submission.checkGit" : "settings.checkRepositoryMergeDriver")}</Button><Button type="button" disabled={!activeSourceId || !source.git.repositoryPath} onClick={() => void runOperation(async () => { if (!activeSourceId) return; const preview = await platform.previewGitExport(activeSourceId, source.git.repositoryPath); if (!window.confirm(t("settings.exportGitWorkspaceAddedModifiedRemovedUnchangedManaged", { value0: preview.addedFiles, value1: preview.modifiedFiles, value2: preview.removedFiles, value3: preview.unchangedFiles, value4: preview.schemaFingerprint }))) return; const receipt = await platform.exportGitWorkspace(activeSourceId, source.git.repositoryPath); setOperationMessage(t("settings.exportedManagedFilesRemovedStaleFiles", { value0: receipt.writtenFiles, value1: receipt.removedStaleFiles })); })}>{t("settings.previewExport")}</Button><Button type="button" disabled={!activeSourceId || !source.git.repositoryPath} onClick={() => void runOperation(async () => { if (!activeSourceId) return; const preview = await platform.previewGitImport(activeSourceId, source.git.repositoryPath); if (!window.confirm(t("settings.importReviewedSemanticsAnnotationsDomainsViewsProvenanceRecords", { value0: preview.annotations, value1: preview.domainGroups, value2: preview.savedViews, value3: preview.provenance, value4: preview.lineageLinks, value5: preview.logicalRelationships, value6: preview.relationshipConflicts.length, value7: preview.relationshipConflicts.length ? `\n${preview.relationshipConflicts.join("\n")}` : "", value8: preview.fingerprintMatches ? t("settings.git.fingerprintMatches") : t("settings.git.fingerprintWarning"), value9: preview.workspaceFingerprint }))) return; const receipt = await platform.importGitWorkspace(activeSourceId, source.git.repositoryPath); await onReload(); setOperationMessage(t("settings.importedAnnotationsViewsAndLogicalRelationships", { value0: receipt.importedAnnotations, value1: receipt.importedSavedViews, value2: receipt.importedLogicalRelationships })); })}>{t("settings.previewImport")}</Button></div>
              </SettingsGroup>
                {mergeStatus ? <><MergeStatusCard status={mergeStatus} isMas={isMas} />{!isMas ? <div className="setting-action-row"><Button type="button" disabled={!mergeStatus.installCommand} onClick={() => void runOperation(async () => { await navigator.clipboard.writeText(mergeStatus.installCommand); setOperationMessage(t("settings.mergeDriverInstallationCommandCopiedReviewAndRun")); })}>{t("settings.copyInstallCommand")}</Button></div> : <p>{t("submission.masGit")}</p>}{mergeStatus.conflictReports.map((report) => <div className="settings-status-card" key={report}><strong>{report}</strong><span>{t("settings.semanticMergeConflictsRequireExplicitReview")}</span><div className="setting-action-row"><Button type="button" onClick={() => void runOperation(async () => setConflictReport({ path: report, contents: await platform.readGitConflictReport(source.git.repositoryPath, report) }))}>{t("settings.reviewReport")}</Button><Button type="button" variant="danger" className="danger-setting-action" onClick={() => void runOperation(async () => { if (!window.confirm(t("settings.deleteOnlyAfterResolvingEveryListedSemanticField", { value0: report }))) return; await platform.deleteGitConflictReport(source.git.repositoryPath, report); setConflictReport(undefined); if (activeSourceId) setMergeStatus(await platform.checkMergeDriver(activeSourceId, source.git.repositoryPath)); })}>{t("settings.confirmResolvedDelete")}</Button></div></div>)}{conflictReport ? <div className="data-boundary"><h3>{conflictReport.path}</h3><pre>{conflictReport.contents}</pre></div> : null}</> : null}
                <DataBoundary />
              </> : <Unavailable runtime={runtime} />}
            </SettingsSection>
          ) : null}

          {visibleCategory === "integrations" ? (
            <>
              <GitHubIntegrationSettings
                offlineMode={app.privacy.offlineMode}
                runtime={runtime}
                activeProjectId={activeProjectId}
                activeRepoKey={activeRepoKey}
                activeRepoName={activeRepoName}
                onOpenUrl={onOpenExternalUrl}
              />
              <ExternalMcpSettings
                platform={platform}
                runtime={runtime}
                offlineMode={app.privacy.offlineMode}
                dataSources={dataSources}
                activeSourceId={activeSourceId}
                activeSavedProjectId={activeSavedProjectId}
                dateTimeFormat={app.general.dateTimeFormat}
                onConfigChanged={() => void onReload()}
              />
            </>
          ) : null}

          {visibleCategory === "model-connections" ? (
            <AgentModelConnectionsSettings offlineMode={app.privacy.offlineMode} />
          ) : null}

          {visibleCategory === "ai" ? (
            <SettingsSection title="AI" disabled={saveState === "saving"} description={t("settings.explanationsAreOptionalAndAlwaysRequireConfirmationBefore")}>
              <StatusCard status={app.privacy.offlineMode ? t("settings.offline") : source?.ai.enabled ? t("settings.configured") : t("settings.off")} label={t("settings.noDatabaseCredentialsOrRowDataAreSent")} />
              {source && ai ? <>
              <SettingsGroup title={t("settings.provider")}>
                <ToggleRow searchKey="settings.enableAIExplanations" label={t("settings.enableAIExplanations")} checked={ai.enabled} managed={isManaged("ai.enabled")} onChange={(enabled) => setAiDraft({ ...ai, enabled })} />
                <SelectRow searchKey="settings.provider" label={t("settings.provider")} value={ai.provider} onChange={(provider) => setAiDraft({ ...ai, provider: provider as DataSourceSettings["ai"]["provider"] })} options={[['offline',t("settings.offlineProvider")],['openAiCompatible',t("settings.provider.openAiCompatible")]]} />
                {ai.provider === "openAiCompatible" ? <><TextRow label={t("settings.endpoint")} value={ai.endpoint} placeholder="https://…" onChange={(endpoint) => setAiDraft({ ...ai, endpoint })} /><TextRow label={t("settings.model")} value={ai.model} onChange={(model) => setAiDraft({ ...ai, model })} /><SecretRow label={t("settings.aPIKey")} value={aiSecret} configured={source.ai.credentialConfigured} onChange={setAiSecret} showSave={false} onSave={() => undefined} /></> : null}
              </SettingsGroup>
              <SettingsGroup title={t("settings.context")}>
                <SelectRow searchKey="settings.contextScope" label={t("settings.contextScope")} value={ai.contextScope} onChange={(contextScope) => setAiDraft({ ...ai, contextScope: contextScope as DataSourceSettings["ai"]["contextScope"] })} options={[['currentTable',t("settings.currentTable")],['oneHop',t("settings.oneRelationshipHop")],['domain',t("settings.currentBusinessDomain")]]} />
                <ToggleRow label={t("settings.includeComments")} checked={ai.includeComments} onChange={(includeComments) => setAiDraft({ ...ai, includeComments })} />
                <ToggleRow label={t("settings.includeConfirmedSemantics")} checked={ai.includeConfirmedSemantics} onChange={(includeConfirmedSemantics) => setAiDraft({ ...ai, includeConfirmedSemantics })} />
              </SettingsGroup>
              <AiReplyPreferences value={ai.replyPreferences} onChange={(replyPreferences) => setAiDraft({ ...ai, replyPreferences })} />
              <SettingsGroup title={t("settings.requestLimits")}>
                <NumberRow searchKey="settings.requestTimeout" label={t("settings.requestTimeout")} value={ai.timeoutSeconds} min={1} max={300} unit={t("settings.seconds")} onChange={(timeoutSeconds) => setAiDraft({ ...ai, timeoutSeconds })} />
                <NumberRow label={t("settings.maximumRetries")} value={ai.maxRetries} min={0} max={5} onChange={(maxRetries) => setAiDraft({ ...ai, maxRetries })} />
                <NumberRow label={t("settings.maximumConcurrency")} value={ai.maxConcurrency} min={1} max={8} onChange={(maxConcurrency) => setAiDraft({ ...ai, maxConcurrency })} />
              </SettingsGroup>
                <AiRequestBoundary ai={ai} />

                <div className="setting-action-row"><Button type="button" disabled={aiDirty || !activeSourceId || !source.ai.enabled || (app.privacy.offlineMode && source.ai.provider !== "offline")} onClick={() => void runOperation(async () => { if (!activeSourceId) return; setAiTestResult(await platform.testAiProvider(activeSourceId)); })}>{t("settings.testProvider")}</Button></div>
                {aiTestResult ? <p className="setting-inline-note">{t("settings.ai.testResult", { provider: aiTestResult.provider, model: aiTestResult.model ? ` · ${aiTestResult.model}` : "", date: formatSettingsDate(aiTestResult.testedAt, app.general.dateTimeFormat, locale), network: aiTestResult.networkUsed ? "" : t("settings.noNetworkUsed") })}</p> : null}
              </> : <Unavailable runtime={runtime} />}
            </SettingsSection>
          ) : null}

          {visibleCategory === "cloud" && cloudAvailable && runtime?.kind === "desktop" ? (
            <ConnectionFolderSettings platform={platform} status={connectionFolderStatus} offline={app.privacy.offlineMode}
              showSshSync={!isMas}
              mergeError={connectionFolderMergeError} onMergeError={onConnectionFolderMergeError}
              onStatus={(status) => onConnectionFolderStatus?.(status)} onDataSourcesChanged={onDataSourcesChanged}
              onReload={onReload} />
          ) : null}

          {visibleCategory === "cloud" && showTeamCloudSync ? (
            <SettingsSection title={t("connectionFolder.teamProjects")} description={t("settings.optionalMetadataCollaborationWithAnExplicitSyncAllowlist")}>
              <details className="settings-disclosure"><summary>{t("settings.howSharedDescriptionsAreReviewed")}</summary><p>{t("settings.sharedDescriptionsContainTextOnlyWithoutPerObject")}</p></details>
              <StatusCard status={app.privacy.offlineMode ? t("settings.offline") : source?.cloud.enabled ? t("settings.configured") : t("settings.off")} label={t("settings.cloudSyncIsDisabledByDefault")} />
              {source && cloud ? <>
              <SettingsGroup title={t("settings.connection")}>
                <ToggleRow label={t("settings.enableCloudSync")} checked={source.cloud.enabled} managed={isManaged("cloud.enabled")} onChange={(enabled) => void saveSource({ ...source, cloud: { ...source.cloud, enabled } })} />
                <TextRow searchKey="settings.cloudEndpoint" label={t("settings.cloudEndpoint")} value={cloud.endpoint} placeholder="https://…" onChange={(endpoint) => setCloudDraft({ ...cloud, endpoint })} />
                <TextRow label={t("settings.webViewerURL")} value={cloud.viewerUrl} placeholder="https://viewer.example/" onChange={(viewerUrl) => setCloudDraft({ ...cloud, viewerUrl })} />
              </SettingsGroup>
                {!source.cloud.credentialConfigured ? <div className="project-policy"><h3>{t("settings.createCloudAccountAndTeam")}</h3><p>{t("settings.productionBootstrapIsDisabledUnlessTheServerOperator")}</p><TextRow label={t("settings.email")} value={cloudEmail} onChange={setCloudEmail} /><TextRow label={t("settings.displayName")} value={cloudDisplayName} onChange={setCloudDisplayName} /><TextRow label={t("settings.newTeamName")} value={cloudTeamName} onChange={setCloudTeamName} /><SecretRow label={t("settings.bootstrapSecret")} value={cloudBootstrapSecret} configured={false} onChange={setCloudBootstrapSecret} onSave={() => undefined} showSave={false} /><Button type="button" disabled={!activeSourceId || !source.cloud.endpoint || cloud.endpoint !== source.cloud.endpoint || !cloudEmail || !cloudDisplayName || !cloudTeamName || cloudBootstrapSecret.length < 24 || app.privacy.offlineMode} onClick={() => void runOperation(async () => { if (!activeSourceId || !window.confirm(t("settings.createThisCloudAccountAndTeamOnThe"))) return; const account = await platform.bootstrapCloudAccount(activeSourceId, cloudEmail, cloudDisplayName, cloudTeamName, cloudBootstrapSecret); setCloudBootstrapSecret(""); await onReload(); setOperationMessage(t("settings.cloudAccountConnectedAccessExpires", { value0: account.accountLabel, value1: formatSettingsDate(account.accessExpiresAt, app.general.dateTimeFormat, locale) })); })}>{t("settings.createAccountTeam")}</Button></div> : null}
              <SettingsGroup title={t("settings.accountProject")}>
                <TextRow label={t("settings.account")} value={cloud.accountLabel} onChange={(accountLabel) => setCloudDraft({ ...cloud, accountLabel })} />
                <TextRow label={t("settings.teamID")} value={cloud.teamId} onChange={(teamId) => setCloudDraft({ ...cloud, teamId })} />
                <TextRow label={t("settings.projectID")} value={cloud.projectId} onChange={(projectId) => setCloudDraft({ ...cloud, projectId })} />
                {source.cloud.credentialConfigured ? <><div className="setting-action-row"><Button type="button" disabled={!activeSourceId || app.privacy.offlineMode} onClick={() => void runOperation(async () => { if (!activeSourceId) return; const account = await platform.refreshCloudSession(activeSourceId); await onReload(); setOperationMessage(t("settings.cloudSessionRefreshedUntil", { value0: formatSettingsDate(account.accessExpiresAt, app.general.dateTimeFormat, locale) })); })}>{t("settings.refreshSession")}</Button></div><TextRow label={t("settings.newProjectName")} value={cloudProjectName} onChange={setCloudProjectName} /><div className="setting-action-row"><Button type="button" disabled={!activeSourceId || !source.cloud.teamId || !cloudProjectName || app.privacy.offlineMode} onClick={() => void runOperation(async () => { if (!activeSourceId || !window.confirm(t("settings.createCloudProjectForThisTeam", { value0: cloudProjectName }))) return; const project = await platform.createCloudProject(activeSourceId, cloudProjectName); setCloudProjectName(""); await onReload(); setOperationMessage(t("settings.createdProject", { value0: project })); })}>{t("settings.createProject")}</Button></div></> : null}
                <SecretRow label={t("settings.cloudAccessToken")} value={cloudSecret} configured={source.cloud.credentialConfigured} onChange={setCloudSecret} onSave={() => void runOperation(async () => { if (!activeSourceId) return; await platform.saveCloudCredential(activeSourceId, cloudSecret); setCloudSecret(""); await onReload(); })} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.syncContentConflicts")}>
                <ToggleRow label={t("settings.syncSemantics")} checked={cloud.syncSemantics} onChange={(syncSemantics) => setCloudDraft({ ...cloud, syncSemantics })} />
                <ToggleRow label={t("settings.syncBusinessDomains")} checked={cloud.syncDomains} onChange={(syncDomains) => setCloudDraft({ ...cloud, syncDomains })} />
                <ToggleRow label={t("settings.syncSavedViews")} checked={cloud.syncSavedViews} onChange={(syncSavedViews) => setCloudDraft({ ...cloud, syncSavedViews })} />
                <ToggleRow label={t("settings.syncChangeSets")} checked={cloud.syncChangeSets} onChange={(syncChangeSets) => setCloudDraft({ ...cloud, syncChangeSets })} />
                <ToggleRow label={t("settings.syncSnapshots")} description={t("settings.offByDefaultPersonalLayoutsRemainLocal")} checked={cloud.syncSnapshots} managed={isManaged("cloud.syncSnapshots")} onChange={(syncSnapshots) => setCloudDraft({ ...cloud, syncSnapshots })} />
                <ToggleRow label={t("settings.syncSharedLayouts")} checked={cloud.syncSharedLayouts} onChange={(syncSharedLayouts) => setCloudDraft({ ...cloud, syncSharedLayouts })} />
                <ToggleRow label={t("settings.syncPersonalLayouts")} description={t("settings.personalCoordinatesAreExcludedUnlessExplicitlyEnabled")} checked={cloud.syncPersonalLayouts} onChange={(syncPersonalLayouts) => setCloudDraft({ ...cloud, syncPersonalLayouts })} />
                <SelectRow label={t("settings.conflictStrategy")} value={cloud.conflictStrategy} onChange={(conflictStrategy) => setCloudDraft({ ...cloud, conflictStrategy: conflictStrategy as DataSourceSettings["cloud"]["conflictStrategy"] })} options={[['ask',t("settings.alwaysAsk")],['keepLocal',t("settings.keepLocal")],['keepRemote',t("settings.keepRemote")]]} />
              </SettingsGroup>
                <CloudProjectSync
                  key={JSON.stringify([activeSourceId, source.sourceId, source.cloud.endpoint, source.cloud.teamId, source.cloud.projectId, source.cloud.accountLabel])}
                  settingsKey={JSON.stringify([syncScope.key, cloudDirty, app.privacy.offlineMode])}
                  platform={platform}
                  input={{
                    sourceId: activeSourceId === source.sourceId ? activeSourceId : "",
                    projectId: source.cloud.projectId, apiUrl: source.cloud.endpoint,
                    accessToken: "", baseVersion: source.cloud.baseVersion,
                  }}
                  disabled={!activeSourceId || activeSourceId !== source.sourceId || !source.cloud.enabled || cloudDirty || saveState === "saving"}
                  offline={app.privacy.offlineMode}
                  onReload={() => currentSyncScope.current === syncScope ? onReload() : Promise.resolve()}
                  formatTimestamp={(value) => formatSettingsDate(value, app.general.dateTimeFormat, locale)}
                />
                {source.cloud.lastSuccessAt ? <p className="setting-inline-note">{t("settings.lastSuccessfulSync")}{" "}{formatSettingsDate(source.cloud.lastSuccessAt, app.general.dateTimeFormat, locale)}</p> : null}
                {source.cloud.projectId ? <CloudShareManager platform={platform} sourceId={activeSourceId} viewerUrl={source.cloud.viewerUrl} offline={app.privacy.offlineMode} dateTimeFormat={app.general.dateTimeFormat} onMessage={setOperationMessage} onError={setOperationError} /> : null}
                <div className="setting-action-row"><Button type="button" disabled={!activeSourceId} onClick={() => void runOperation(async () => { if (!activeSourceId || !window.confirm(t("settings.disconnectCloudForThisSourceAndRemoveIts"))) return; await platform.clearCredentials(activeSourceId, { database: false, ai: false, cloud: true }); await saveSource({ ...source, cloud: { ...source.cloud, enabled: false, credentialConfigured: false } }); })}>{t("settings.disconnect")}</Button><Button type="button" variant="danger" className="danger-setting-action" onClick={() => void runOperation(async () => { if (!window.confirm(t("settings.leaveTheConfiguredCloudProjectLocallyThisDoes"))) return; await saveSource({ ...source, cloud: { ...source.cloud, enabled: false, projectId: "", baseVersion: 0 } }); })}>{t("settings.leaveProject")}</Button></div>
                <div className="setting-action-row"><Button type="button" disabled={!activeSourceId || !source.cloud.teamId || app.privacy.offlineMode} onClick={() => void runOperation(async () => { if (!activeSourceId) return; await platform.refreshOrganizationPolicy(activeSourceId); await onReload(); setOperationMessage(t("settings.organizationPolicyRefreshedAndCachedLocally")); })}>{t("settings.refreshOrganizationPolicy")}</Button></div>
                {source.cloud.projectId ? <ProjectPolicyCard project={settings.project} projectId={source.cloud.projectId} onSave={(project) => void runOperation(async () => { await platform.updateProjectSettings(project); await onReload(); setOperationMessage(t("settings.projectPolicyUpdated")); })} /> : null}
              </> : <Unavailable runtime={runtime} />}
            </SettingsSection>
          ) : null}

          {visibleCategory === "privacy" ? (
            <SettingsSection title={t("settings.privacySecurity")} description={t("settings.aSingleViewOfEveryExternalCapabilityAnd")}>
              {runtime?.kind === "desktop" && globalReadOnlyStatus ? (
                <SettingsGroup title={t("globalReadOnly.settingsGroup")}>
                  <ToggleRow
                    searchKey="globalReadOnly.settingsLabel" label={t("globalReadOnly.settingsLabel")}
                    description={
                      globalReadOnlyStatus.enforcedByPolicy
                        ? t("globalReadOnly.settingsPolicyNote", { value0: globalReadOnlyStatus.policySource || "Organization Policy" })
                        : t("globalReadOnly.settingsDescription")
                    }
                    checked={globalReadOnlyStatus.enabled}
                    managed={isManaged("database.globalReadOnly") || (globalReadOnlyStatus.enforcedByPolicy ? { source: globalReadOnlyStatus.policySource || "Organization Policy", reason: t("globalReadOnly.policyBlockedError") } : undefined)}
                    onChange={(enabled) => {
                      if (globalReadOnlyStatus.enforcedByPolicy) return;
                      if (enabled) onLockGlobalReadOnly?.();
                      else onRequestUnlockGlobalReadOnly?.();
                    }}
                  />
                </SettingsGroup>
              ) : null}
              <div className="settings-disclosure settings-policy-disclosure">
                <Button variant="ghost" aria-expanded={privacyOpen} onClick={() => setPrivacyOpen((open) => !open)}>
                  {t("submission.privacyPolicy")}<ActionIcon name={privacyOpen ? "chevronUp" : "chevronDown"} />
                </Button>
                {privacyOpen ? <PrivacyPolicy isMas={isMas} embedded /> : null}
              </div>
              <SettingsGroup title={t("settings.networkDiagnostics")}>
              <ToggleRow searchKey="settings.completelyOffline" label={t("settings.completelyOffline")} description={t("settings.blocksAICloudUpdateChecksAndDiagnosticsDatabase")} checked={app.privacy.offlineMode} managed={isManaged("privacy.offlineMode")} onChange={(offlineMode) => void saveApp({ ...app, privacy: { ...app.privacy, offlineMode } })} />
              <p className="setting-inline-note">{t("submission.diagnosticsNote")}{isMas ? ` ${t("submission.storeNetwork")}` : ""}</p>
              <SelectRow searchKey="settings.logLevel" label={t("settings.logLevel")} value={app.privacy.logLevel} onChange={(logLevel) => void saveApp({ ...app, privacy: { ...app.privacy, logLevel: logLevel as AppSettings["privacy"]["logLevel"] } })} options={[['error',t("settings.error")],['warn',t("settings.warning")],['info',t("settings.info")],['debug',t("settings.debug")]]} />
              <NumberRow label={t("settings.logRetention")} value={app.privacy.logRetentionDays} min={1} max={365} unit={t("settings.days")} onChange={(logRetentionDays) => void saveApp({ ...app, privacy: { ...app.privacy, logRetentionDays } })} />
              </SettingsGroup>
              {runtime?.kind === "desktop" && <SettingsGroup title={t("settings.localAdaptation")}>
                <ToggleRow label={t("settings.localAdaptationEnabled")} description={t("settings.localAdaptationDescription")}
                  checked={app.privacy.localAdaptation} onChange={(localAdaptation) => void saveApp((current) => ({ ...current, privacy: { ...current.privacy, localAdaptation } }))} />
                <div className="setting-row search-setting-action">
                  <Button size="small" onClick={() => void runOperation(async () => {
                    await resetLocalAdaptation();
                    clearWorkingSet();
                    invalidateSemanticIndex();
                    notifySemanticStatusChanged();
                    setOperationMessage(t("settings.localAdaptationCleared"));
                  })}>{t("settings.resetLocalAdaptation")}</Button>
                </div>
              </SettingsGroup>}
              {runtime?.kind === "desktop" && <SettingsGroup title={t("settings.localSemanticSearch")}>
                <LocalSemanticSettings
                  enabled={Boolean(app.privacy.localSemanticSearch)}
                  onToggle={(localSemanticSearch) => saveApp((current) => ({ ...current, privacy: { ...current.privacy, localSemanticSearch } }))}
                  onClearMessage={(message) => {
                    setOperationError("");
                    setOperationMessage(message);
                  }}
                  onError={(message) => {
                    setOperationMessage("");
                    setOperationError(message);
                  }}
                />
              </SettingsGroup>}
              {personalAliasesAvailable && <SettingsGroup title={t("settings.personalSearchAliases")}>
                <PersonalAliasSettings profiles={dataSources} platform={platform} activeSourceId={activeSourceId} />
              </SettingsGroup>}
              <ExternalCapabilities isMas={isMas} showTeamCloudSync={showTeamCloudSync} app={app} source={source} access={externalAccess} dateTimeFormat={app.general.dateTimeFormat} />
              <div className="setting-action-row"><Button type="button" onClick={() => void runOperation(async () => { setSecurityStatus(await platform.getSecurityStatus(activeSourceId)); setExternalAccess(await platform.listExternalAccess()); })}>{t("settings.runLocalSecurityAudit")}</Button></div>
              {securityStatus ? <SecurityStatusCard status={securityStatus} /> : null}
              <Button type="button" variant="danger" className="danger-setting-action" disabled={!activeSourceId || runtime?.kind === "web"} onClick={() => void runOperation(async () => { if (!activeSourceId || !window.confirm(t("settings.removeDatabaseSSHAIAndCloudCredentialsFor"))) return; await platform.clearCredentials(activeSourceId, { database: true, ai: true, cloud: true }); await onReload(); setSecurityStatus(await platform.getSecurityStatus(activeSourceId)); })}>{t("settings.removeAllSavedCredentials")}</Button>
            </SettingsSection>
          ) : null}

          {visibleCategory === "notifications" ? (
            <SettingsSection title={t("settings.notifications")} description={t("settings.chooseWhichModelAndCollaborationEventsNeedAttention")}>
              <SettingsGroup title={t("settings.events")}>
              <SelectRow label={t("settings.schemaChanges")} value={app.notifications.schemaChanges} onChange={(schemaChanges) => void saveApp({ ...app, notifications: { ...app.notifications, schemaChanges: schemaChanges as AppSettings["notifications"]["schemaChanges"] } })} options={[['all',t("settings.allChanges")],['highRisk',t("settings.highRiskOnly")],['off',t("settings.off")]]} />
              <ToggleRow label={t("settings.gitFingerprintAndConflicts")} checked={app.notifications.gitConflicts} onChange={(gitConflicts) => void saveApp({ ...app, notifications: { ...app.notifications, gitConflicts } })} />
              {showTeamCloudSync ? <ToggleRow label={t("settings.cloudSyncFailures")} checked={app.notifications.cloudFailures} onChange={(cloudFailures) => void saveApp({ ...app, notifications: { ...app.notifications, cloudFailures } })} /> : null}
              <ToggleRow label={t("settings.storageWarnings")} checked={app.notifications.storageWarnings} onChange={(storageWarnings) => void saveApp({ ...app, notifications: { ...app.notifications, storageWarnings } })} />
              <ToggleRow label={t("settings.updateAvailable")} checked={app.notifications.updateAvailable} onChange={(updateAvailable) => void saveApp({ ...app, notifications: { ...app.notifications, updateAvailable } })} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.delivery")}>
              <ToggleRow searchKey="settings.systemNotifications" label={t("settings.systemNotifications")} checked={app.notifications.systemNotifications} onChange={(systemNotifications) => void updateSystemNotifications(systemNotifications)} />
              <ToggleRow searchKey="settings.quietHours" label={t("settings.quietHours")} checked={app.notifications.quietHoursEnabled} onChange={(quietHoursEnabled) => void saveApp({ ...app, notifications: { ...app.notifications, quietHoursEnabled } })} />
              {app.notifications.quietHoursEnabled ? <><TextRow label={t("settings.quietHoursStart")} value={app.notifications.quietHoursStart} placeholder="22:00" onChange={(quietHoursStart) => void saveApp({ ...app, notifications: { ...app.notifications, quietHoursStart } })} /><TextRow label={t("settings.quietHoursEnd")} value={app.notifications.quietHoursEnd} placeholder="08:00" onChange={(quietHoursEnd) => void saveApp({ ...app, notifications: { ...app.notifications, quietHoursEnd } })} /></> : null}
              </SettingsGroup>
            </SettingsSection>
          ) : null}

          {visibleCategory === "shortcuts" ? (
            <SettingsSection title={t("settings.keyboardShortcuts")} description={t("settings.searchableCommandsWithConflictSafeBindings")}>
              {runtime?.kind === "desktop" ? <SettingsGroup title={t("settings.workspaceShortcuts")}>
                {desktopShortcutRows.map(([label, binding]) => <div className="setting-row setting-static settings-workspace-shortcut" key={label}>
                  <span>{t(label)}</span><span>
                    <kbd>{formatCommandShortcut(binding)}</kbd>
                    {label === "globalNote.title" && usesAppleKeyboard() && <>{" "}<kbd>{t("globalNote.rightCommandTwice")}</kbd></>}
                  </span>
                </div>)}
              </SettingsGroup> : null}
              <SettingsGroup title={t("settings.commandBindings")}>
              <TextRow searchKey="settings.filterCommands" label={t("settings.filterCommands")} value={shortcutQuery} placeholder={t("settings.searchCommands")} onChange={setShortcutQuery} />
              <div className="shortcut-list">{Object.entries(app.shortcuts.bindings)
                .filter(([command]) => `${commandLabel(command)} ${humanize(command)}`.toLowerCase().includes(shortcutQuery.trim().toLowerCase()))
                .map(([command, binding]) => {
                  const conflict = shortcutConflicts.get(shortcutBindingId(binding));
                  return <label className="setting-row" key={command}><span>{commandLabel(command)}{conflict ? <small>{t("settings.shortcut.conflict", { commands: conflict.filter((item) => item !== command).map(commandLabel).join(", ") })}</small> : null}</span>
                    <input type="text" aria-label={commandLabel(command)} aria-invalid={Boolean(conflict)} value={binding} onChange={(event) => updateShortcut(command, event.target.value)} />
                  </label>;
                })}</div>
              </SettingsGroup>
              {runtime?.kind === "desktop" && <SettingsGroup title={t("settings.codeShortcuts")}>
                {[
                  ...codeShortcutRows,
                  ["settings.codeShortcut.column", `Alt+Shift+${t("settings.codeShortcut.drag")}`, "Mod+Alt+Shift+←↑↓→"] as const,
                  ["settings.codeShortcut.cursor", `Alt+${t("settings.codeShortcut.click")}`] as const,
                  ["settings.codeShortcut.nextMatch", "Mod+D"] as const,
                  ["settings.codeShortcut.allMatches", "Mod+Shift+L"] as const,
                  ...(usesAppleKeyboard() ? [
                    ["settings.codeShortcut.previous", "Mod+[", "Mod+Shift+["] as const,
                    ["settings.codeShortcut.next", "Mod+]", "Mod+Shift+]"] as const,
                  ] : []),
                  ["settings.shortcut.switchTabByIndex", tabIndexShortcutBinding()] as const,
                  ["codeReview.definitionBack", usesAppleKeyboard() ? CODE_SHORTCUTS["definition-back"] : "Alt+ArrowLeft"] as const,
                  ...(usesAppleKeyboard() ? [["settings.codeShortcut.closeWindow", "Mod+Shift+W"] as const] : []),
                  ...(runtime.codeExtensions === "full" || runtime.codeExtensions === "syntax"
                    ? [["codeReview.extensions.title", CODE_SHORTCUTS.extensions] as const] : []),
                  ...(runtime.codeExtensions === "full" ? debugShortcutRows : []),
                ].filter(([label, ...keys]) => {
                  const extra = label === "codeReview.searchProject" ? ` ${t("codeReview.rightShiftTwice")} shift` : "";
                  return `${t(label)} ${keys.join(" ")}${extra}`.toLowerCase().includes(shortcutQuery.trim().toLowerCase());
                })
                  .map(([label, ...keys], index) => <div className="setting-row setting-static settings-workspace-shortcut" key={`${label}-${index}`}>
                    <span>{t(label)}</span><span>
                      {keys.map((key) => <kbd key={key}>{formatCommandShortcut(key)}</kbd>)}
                      {label === "codeReview.searchProject" && <>{" "}<kbd>{t("codeReview.rightShiftTwice")}</kbd></>}
                    </span>
                  </div>)}
              </SettingsGroup>}
              {runtime?.kind === "desktop" && <SettingsGroup title={t("settings.queryShortcuts")}>
                {([
                  ["databaseWorkbench.newSqlCommand", ...databaseNewSqlShortcuts()],
                  ["queryExecution.runQuery", QUERY_RUN_SHORTCUT, QUERY_RUN_ENTER_SHORTCUT],
                  ["business.runCurrentStatement", QUERY_RUN_CURRENT_SHORTCUT],
                  ["business.stop", QUERY_STOP_SHORTCUT],
                  ["savedQueries.save", QUERY_SAVE_SHORTCUT],
                  ["settings.codeShortcut.previous", "Ctrl+Shift+Tab", ...(usesAppleKeyboard() ? ["Mod+Shift+["] : [])],
                  ["settings.codeShortcut.next", "Ctrl+Tab", ...(usesAppleKeyboard() ? ["Mod+Shift+]"] : [])],
                  ["settings.shortcut.switchTabByIndex", tabIndexShortcutBinding()],
                ] as const).filter(([label, ...keys]) => `${t(label)} ${keys.join(" ")}`.toLowerCase().includes(shortcutQuery.trim().toLowerCase()))
                  .map(([label, ...keys]) => <div className="setting-row setting-static settings-workspace-shortcut" key={label}>
                    <span>{t(label)}</span><span>{keys.map((key) => <kbd key={key}>{formatCommandShortcut(key)}</kbd>)}</span>
                  </div>)}
              </SettingsGroup>}
              {terminalAvailable && <SettingsGroup title={t("settings.terminalShortcuts")}>
                {([
                  ["settings.terminalShortcut.newTab", terminalNewTabShortcut(usesAppleKeyboard())],
                  ...(usesAppleKeyboard() ? [
                    ["settings.terminalShortcut.focusedTab", "Mod+1–9"] as const,
                    ["settings.terminalShortcut.workspace", "Ctrl+Mod+1–9"] as const,
                  ] : []),
                  ["settings.terminalShortcut.closePaneOrTab", usesAppleKeyboard() ? "Mod+W" : "Ctrl+Shift+W"],
                  ["settings.codeShortcut.previous", "Ctrl+Shift+Tab", ...(usesAppleKeyboard() ? ["Mod+[", "Mod+Shift+["] : [])],
                  ["settings.codeShortcut.next", "Ctrl+Tab", ...(usesAppleKeyboard() ? ["Mod+]", "Mod+Shift+]"] : [])],
                  ["settings.shortcut.switchTabByIndex", tabIndexShortcutBinding()],
                  ["settings.terminalShortcut.splitRight", usesAppleKeyboard() ? "Mod+D" : "Ctrl+Shift+D"],
                  ["settings.terminalShortcut.splitDown", usesAppleKeyboard() ? "Mod+Shift+D" : "Ctrl+Shift+E"],
                  ["settings.terminalShortcut.renameTab", usesAppleKeyboard() ? "Mod+R" : "Ctrl+Shift+R"],
                  ["settings.terminalShortcut.clear", usesAppleKeyboard() ? "Mod+K" : "Ctrl+Shift+K"],
                  ["settings.terminalShortcut.find", usesAppleKeyboard() ? "Mod+F" : "Ctrl+Shift+F"],
                  ["settings.terminalShortcut.modifiedReturn", "Shift+Enter", ...(usesAppleKeyboard() ? ["Mod+Shift+Enter"] : [])],
                  ...(!usesAppleKeyboard() ? [["settings.terminalShortcut.zoomPane", "Ctrl+Shift+Enter"] as const] : []),
                ] as const).filter(([label, ...keys]) => `${t(label)} ${keys.join(" ")}`.toLowerCase().includes(shortcutQuery.trim().toLowerCase()))
                  .map(([label, ...keys]) => <div className="setting-row setting-static settings-workspace-shortcut" key={label}>
                    <span>{t(label)}</span><span>{keys.map((key) => <kbd key={key}>{formatCommandShortcut(key)}</kbd>)}</span>
                  </div>)}
              </SettingsGroup>}
              <Button type="button" className="secondary-setting-action" onClick={() => void saveApp({ ...app, shortcuts: defaultAppSettings().shortcuts })}>{t("settings.resetShortcuts")}</Button>
            </SettingsSection>
          ) : null}

          {visibleCategory === "capabilities" ? <SettingsSection title={t("settings.capabilities")} description={t("settings.supportedFeaturesAndLimitsForPostgreSQLMySQLDesktop")}><CapabilitiesMatrix runtime={runtime} database={activeDatabase} /></SettingsSection> : null}

          {visibleCategory === "updates" ? (
            <SettingsSection title={t("settings.updatesAbout")} description={t("settings.applicationVersionUpdateChannelLicensesAndDiagnosticPaths")}>
              <StatusCard status={`v${runtime?.version ?? "0.1.0"}`} label={t("settings.tauriRustDesktopAndIndependentWebViewer", { value0: runtime?.label ?? "Nodal Studio" })} />
              <UpdatePanel platform={platform} runtime={runtime} app={app} onCheckForUpdates={onCheckForUpdates} managed={isManaged("updates.automaticChecks")} onSave={async (next) => { await saveApp(next); }} />
              <div className="setting-action-row"><Button type="button" onClick={() => setAboutDocument("releaseNotes")}>{t("settings.releaseNotes")}</Button><Button type="button" onClick={() => setAboutDocument("license")}>{t("settings.license")}</Button><Button type="button" onClick={() => setAboutDocument("notices")}>{t("settings.thirdPartyNotices")}</Button></div>
              <SettingsGroup title={t("settings.diagnosticsFiles")}>
              <div className="setting-action-row"><Button type="button" onClick={() => void runOperation(async () => setDiagnosticInfo(await platform.getDiagnosticInfo()))}>{t("settings.showRuntimePaths")}</Button><Button type="button" disabled={runtime?.kind === "web"} onClick={() => void runOperation(() => platform.revealAppDirectory("logs"))}>{t("settings.openLogsDirectory")}</Button><Button type="button" disabled={runtime?.kind === "web"} onClick={() => void runOperation(() => platform.revealAppDirectory("data"))}>{t("settings.openDataDirectory")}</Button><Button type="button" onClick={() => void runOperation(async () => { const info = diagnosticInfo ?? await platform.getDiagnosticInfo(); setDiagnosticInfo(info); await navigator.clipboard.writeText(redactedDiagnosticSummary(info, app)); setOperationMessage(t("settings.redactedDiagnosticSummaryCopied")); })}>{t("settings.copyDiagnosticSummary")}</Button></div>
              {diagnosticInfo ? <div className="external-capabilities"><h3>{t("settings.runtime")}</h3><div><span>{t("settings.application")}</span><b>{diagnosticInfo.appVersion}</b></div><div><span>{t("settings.rustRequirement")}</span><b>{diagnosticInfo.rustVersion}</b></div><div><span>{t("settings.target")}</span><b>{diagnosticInfo.target}</b></div><div><span>{t("settings.dataDirectory")}</span><b>{diagnosticInfo.dataDirectory}</b></div><div><span>{t("settings.logDirectory")}</span><b>{diagnosticInfo.logDirectory}</b></div></div> : null}
              </SettingsGroup>
              {aboutDocument ? <AboutDocument kind={aboutDocument} onClose={() => setAboutDocument(undefined)} /> : null}
            </SettingsSection>
          ) : null}

          {visibleCategory === "advanced" ? (
            <SettingsSection title={t("settings.advanced")} description={t("settings.performanceThresholdsExperimentsAndRecoveryActions")}>
              <SettingsGroup title={t("settings.performance")}>
              <ToggleRow searchKey="settings.performanceMetrics" label={t("settings.performanceMetrics")} checked={app.advanced.performanceMetrics} onChange={(performanceMetrics) => void saveApp({ ...app, advanced: { ...app.advanced, performanceMetrics } })} />
              <div className="setting-action-row"><Button type="button" disabled={!app.advanced.performanceMetrics} onClick={() => setPerformanceSnapshot(capturePerformanceSnapshot())}>{t("settings.capturePerformanceSnapshot")}</Button></div>
              {performanceSnapshot ? <div className="external-capabilities"><h3>{t("settings.sessionPerformance")}</h3><div><span>{t("settings.uptime")}</span><b>{(performanceSnapshot.uptimeMs / 1000).toFixed(1)} {t("settings.s")}</b></div><div><span>{t("settings.dOMNodes")}</span><b>{performanceSnapshot.domNodes}</b></div><div><span>{t("settings.resourceEntries")}</span><b>{performanceSnapshot.resourceEntries}</b></div><div><span>{t("settings.javaScriptHeap")}</span><b>{performanceSnapshot.heapBytes === null ? t("settings.unavailable") : formatBytes(performanceSnapshot.heapBytes)}</b></div></div> : null}
              <NumberRow searchKey="settings.layoutWorkerTimeout" label={t("settings.layoutWorkerTimeout")} value={app.advanced.layoutWorkerTimeoutMs} min={1000} max={120000} unit="ms" onChange={(layoutWorkerTimeoutMs) => void saveApp({ ...app, advanced: { ...app.advanced, layoutWorkerTimeoutMs } })} />
              <NumberRow label={t("settings.renderDegradationThreshold")} value={app.advanced.renderDegradeThreshold} min={100} max={5000} unit={t("settings.tablesDetail")} onChange={(renderDegradeThreshold) => void saveApp({ ...app, advanced: { ...app.advanced, renderDegradeThreshold } })} />
              </SettingsGroup>
              <SettingsGroup title={t("settings.experiments")}>
              <ToggleRow searchKey="settings.betaFeatures" label={t("settings.betaFeatures")} checked={app.advanced.betaFeatures} onChange={(betaFeatures) => void saveApp({ ...app, advanced: { ...app.advanced, betaFeatures } })} />
              {!isMas && runtime?.kind !== "web" ? <div className="setting-action-row"><Button variant="ghost" onClick={() => openSetting("updates", "updates.updateChannel")}>
                {t("settings.openUpdateChannel")}
              </Button></div> : null}
              {app.advanced.betaFeatures ? <div className="project-policy">
                <h3>{t("settings.experimentalFeatures")}</h3>
                {Object.entries(app.advanced.experimentalFeatures).filter(([feature]) => feature !== "postgresBatchReadSetup").map(([feature, enabled]) => <ToggleRow key={feature} label={commandLabel(feature)} description={t("settings.experimentalBehaviorAndStoredRepresentationMayChange")} checked={enabled} onChange={(value) => void saveApp({ ...app, advanced: { ...app.advanced, experimentalFeatures: { ...app.advanced.experimentalFeatures, [feature]: value } } })} />)}
                {runtime?.kind !== "web" && <ToggleRow
                  label={postgresSetupSetting}
                  description={t("settings.postgresBatchReadSetupDescription")}
                  checked={app.advanced.experimentalFeatures.postgresBatchReadSetup === true}
                  onChange={(postgresBatchReadSetup) => void saveApp({ ...app, advanced: { ...app.advanced, experimentalFeatures: { ...app.advanced.experimentalFeatures, postgresBatchReadSetup } } })}
                />}
              </div> : null}
              </SettingsGroup>
              <div className="project-policy"><h3>{t("settings.builtInExtensions")}</h3><p>{t("settings.onlySignedBundledCapabilitiesAreListedNodalStudio")}</p>{Object.entries(app.advanced.extensions).map(([extension, enabled]) => <ToggleRow key={extension} label={commandLabel(extension)} checked={enabled} onChange={(value) => void saveApp({ ...app, advanced: { ...app.advanced, extensions: { ...app.advanced.extensions, [extension]: value } } })} />)}</div>
              {settings.managed.length > 0 ? <div className="external-capabilities"><h3>{t("settings.managedByProjectOrOrganization")}</h3>{settings.managed.map((item) => <div key={`${item.source}:${item.path}`}><span>{item.path}</span><b title={item.reason}>{item.source}</b></div>)}</div> : null}
              <SettingsGroup title={t("settings.settingsTransfer")}>
              <TextRow searchKey="settings.settingsJSONPath" label={t("settings.settingsJSONPath")} readOnly={isMas} value={settingsFilePath} placeholder="/absolute/path/settings.json" onChange={setSettingsFilePath} />
              <div className="setting-action-row"><Button onClick={() => void runOperation(async () => { const path = await platform.pickWorkspacePath("saveSettings"); if (path) setSettingsFilePath(path); })}>{t("submission.saveLocation")}</Button><Button onClick={() => void runOperation(async () => { const path = await platform.pickWorkspacePath("openSettings"); if (path) setSettingsFilePath(path); })}>{t("submission.openFile")}</Button></div>
              <div className="setting-action-row"><Button type="button" disabled={!settingsFilePath || runtime?.kind === "web"} onClick={() => void runOperation(async () => { const receipt = await platform.exportSettingsFile(settingsFilePath); setOperationMessage(t("settings.exportedNonSensitiveSettingsForSources", { value0: receipt.sourceSettings })); })}>{t("settings.exportSettings")}</Button><Button type="button" disabled={!settingsFilePath || runtime?.kind === "web"} onClick={() => void runOperation(async () => { const preview = await platform.previewSettingsFile(settingsFilePath); if (!window.confirm(t("settings.importSettingsFormatVExportedTheAppSettings", { value0: preview.formatVersion, value1: formatDate(preview.exportedAt, locale, app.general.dateTimeFormat), value2: preview.sourceSettings }))) return; const receipt = await platform.importSettingsFile(settingsFilePath); await onReload(); setOperationMessage(t("settings.importedSettingsForSources", { value0: receipt.sourceSettings })); })}>{t("settings.previewImport")}</Button></div>
              </SettingsGroup>
              <div className="settings-danger-zone">
                <h3>{t("settings.dangerZone")}</h3>
                <p>{t("settings.resettingSettingsDoesNotDeleteSnapshotsSemanticsOr")}</p>
                <div className="setting-action-row">
                  <Button type="button" onClick={() => void onResetApp()}>{t("settings.resetAllSettings")}</Button>
                  {source ? <Button type="button" onClick={() => void onResetSource()}>{t("settings.resetActiveSourceSettings")}</Button> : null}
                  <Button type="button" variant="danger" className="danger-setting-action" disabled={runtime?.kind === "web"} onClick={() => void runOperation(resetLocalData)}>{t("settings.factoryReset")}</Button>
                </div>
              </div>
            </SettingsSection>
          ) : null}
        </main>
      {showTeamCloudSync && source && cloud && (visibleCategory === "cloud" || cloudDirty) ? <SettingsSaveBar label={t("settings.saveCloudConfiguration")}
        description={cloudDirty ? t("settings.unsavedCloudChanges") : ""} disabled={!cloudDirty || saveState === "saving"}
        onCancel={() => { setCloudDraft(source.cloud); setCloudSecret(""); setSaveError(undefined); setSaveState("idle"); }}
        onSave={() => void saveDrafts(false, true)} /> : null}
      {source && ai && (visibleCategory === "ai" || aiDirty) ? <SettingsSaveBar label={t("settings.saveAIConfiguration")}
        description={t(saveState === "saving" ? "settings.ai.savingDraft" : aiDirty ? "settings.ai.unsavedDraft" : "settings.ai.noDraft")}
        disabled={!aiDirty || saveState === "saving"}
        onCancel={() => { setAiDraft(source.ai); setAiSecret(""); setSaveError(undefined); setSaveState("idle"); }}
        onSave={() => void saveDrafts(true, false)} /> : null}
        </div>
      </div>
    </section>
    {pendingLeave ? <ModalSurface label={t("settings.unsaved.title")} onDismiss={() => { if (!draftSavePending.current) setPendingLeave(undefined); }}>
      <div className="ds-surface settings-leave-dialog">
        <h2>{t("settings.unsaved.title")}</h2>
        <p>{t("settings.unsaved.description", { value0: [aiDirty ? t("settings.category.ai") : "", cloudDirty ? t("settings.category.cloud") : ""].filter(Boolean).join(locale === "zh-CN" ? "、" : ", ") })}</p>
        {saveError !== undefined ? <p className="settings-operation-error" role="alert">{saveError || t("settings.operationFailed")}</p> : null}
        <div className="setting-action-row">
          <Button data-modal-focus disabled={saveState === "saving"} onClick={() => setPendingLeave(undefined)}>{t("settings.unsaved.continue")}</Button>
          <Button variant="danger" disabled={saveState === "saving"} onClick={() => {
            const leave = pendingLeave;
            if (source) {
              setAiDraft(source.ai);
              setCloudDraft(source.cloud);
            }
            setAiSecret("");
            setCloudSecret("");
            setSaveError(undefined);
            setPendingLeave(undefined);
            leave();
          }}>{t("settings.unsaved.discard")}</Button>
          <Button variant="primary" busy={saveState === "saving"} disabled={!aiDirty && !cloudDirty} onClick={() => {
            const leave = pendingLeave;
            void saveDrafts(aiDirty, cloudDirty).then((saved) => {
              if (saved) {
                setPendingLeave(undefined);
                leave();
              }
            });
          }}>{t("settings.unsaved.saveAndLeave")}</Button>
        </div>
      </div>
    </ModalSurface> : null}
    </ModalSurface>
  );
}

function SettingsSaveBar({ label, description, disabled, onCancel, onSave }: { label: string; description: string; disabled: boolean; onCancel: () => void; onSave: () => void }) {
  const { t } = useI18n();
  return <footer className="settings-save-bar" aria-label={label}><div>
    <span aria-live="polite">{description}</span>
    <div className="settings-save-actions">
      <Button disabled={disabled} onClick={onCancel}>{t("settings.cancelDraft")}</Button>
      <Button variant="primary" disabled={disabled} onClick={onSave}>{label}</Button>
    </div>
  </div></footer>;
}

function StatusCard({ status, label }: { status: string; label: string }) { return <div className="settings-status-card"><strong>{status}</strong><span>{label}</span></div>; }
function CategoryReset({ onReset }: { onReset: () => void }) {
  const { t } = useI18n();
 return <Button type="button" className="secondary-setting-action" onClick={onReset}>{t("settings.restoreCategoryDefaults")}</Button>; }
function Unavailable({ runtime }: { runtime?: RuntimeInfo }) {
  const { t } = useI18n();
 return <div className="settings-empty"><strong>{t("settings.noActiveDataSource")}</strong><span>{runtime?.kind === "web" ? t("settings.thisCapabilityIsReadOnlyInWebViewer") : t("settings.connectOrSelectADataSourceToConfigure")}</span></div>; }
function DataBoundary() {
  const { t } = useI18n();
 return <div className="data-boundary"><h3>{t("settings.gitDataBoundary")}</h3><p><b>{t("settings.included")}</b> {t("settings.confirmedSemanticsDomainsSavedRelationshipViewsProvenanceAnd")}</p><p><b>{t("settings.excluded")}</b> {t("settings.credentialsTokensSnapshotsCanvasPositionsRowDataAnd")}</p></div>; }
function AiRequestBoundary({ ai }: { ai: DataSourceSettings["ai"] }) {
  const { t } = useI18n();
 return <div className="data-boundary"><h3>{t("settings.requestPreviewPolicy")}</h3><p><b>{t("settings.selected")}</b> {t("settings.ai.contextDescription", { scope: ai.contextScope === "currentTable" ? t("settings.currentTableOnly") : ai.contextScope === "oneHop" ? t("settings.currentTableAndOneRelationshipHop") : t("settings.currentBusinessDomainDetail"), comments: ai.includeComments ? t("settings.databaseComments") : "", semantics: ai.includeConfirmedSemantics ? t("settings.confirmedSemantics") : "" })}</p><p><b>{t("settings.neverSent")}</b> {t("settings.passwordsConnectionStringsBusinessRowDataUnrelatedSchemas")}</p><p>{t("settings.everyGeneratedExplanationRecordsTheProviderModelGeneration")}</p></div>; }
function ExternalCapabilities({ app, source, access, dateTimeFormat, isMas, showTeamCloudSync }: { isMas: boolean; showTeamCloudSync: boolean; app: AppSettings; source: DataSourceSettings | null; access: ExternalAccessRecord[]; dateTimeFormat: AppSettings["general"]["dateTimeFormat"] }) {
  const { t, locale } = useI18n();
 const items = [["AI", "ai", source?.ai.enabled], [t("settings.cloudSync"), "cloud", showTeamCloudSync && source?.cloud.enabled], [t("settings.updateChecks"), "updates", !isMas && app.updates.automaticChecks], [t("settings.diagnostics"), "diagnostics", false]] as const; return <div className="external-capabilities"><h3>{t("settings.externalCapabilities")}</h3>{items.filter(([, capability]) => showTeamCloudSync || capability !== "cloud").map(([name, capability, enabled]) => { const last = access.find((item) => item.capability === capability); return <div key={name}><span>{name}{last ? <small>{t("settings.lastAccess")}{" "}{formatSettingsDate(last.lastAccessAt, dateTimeFormat, locale)}</small> : <small>{t("settings.neverAccessedByThisInstallation")}</small>}</span><b>{isMas && capability === "updates" ? "App Store" : app.privacy.offlineMode ? t("settings.blockedByOfflineMode") : enabled ? t("settings.enabled") : t("settings.off")}</b></div>; })}</div>; }
function StorageUsageCard({ usage }: { usage: StorageUsage }) {
  const { t } = useI18n();
 const rows = [[t("settings.snapshots"), usage.snapshotBytes], [t("settings.semantics"), usage.semanticBytes], [t("settings.layouts"), usage.layoutBytes], [t("settings.syncQueue"), usage.syncQueueBytes], [t("settings.settings"), usage.settingsBytes]] as const; return <div className="external-capabilities"><h3>{t("settings.storage.count", { count: usage.snapshotCount })}</h3>{rows.map(([name, bytes]) => <div key={name}><span>{name}</span><b>{formatBytes(bytes)}</b></div>)}</div>; }
function SecurityStatusCard({ status }: { status: SecurityStatus }) {
  const { t } = useI18n();
 return <div className="external-capabilities"><h3>{t("settings.localSecurityAudit")}</h3><div><span>{t("settings.databaseCredential")}</span><b>{status.databaseCredentialConfigured ? t("settings.systemCredentialStore") : t("settings.missing")}</b></div><div><span>{t("settings.aICredential")}</span><b>{status.aiCredentialConfigured ? t("settings.systemCredentialStore") : t("settings.notConfigured")}</b></div><div><span>{t("settings.cloudCredential")}</span><b>{status.cloudCredentialConfigured ? t("settings.systemCredentialStore") : t("settings.notConfigured")}</b></div><div><span>{t("settings.weakSSLSources")}</span><b>{status.weakSslSources}</b></div><div><span>{t("settings.modelsNotRefreshedFor30Days")}</span><b>{status.staleModelSources}</b></div><div><span>{t("settings.unresolvedGitConflictReports")}</span><b>{status.unresolvedGitConflictReports}</b></div><div><span>{t("settings.failedConflictedSyncItems")}</span><b>{status.failedOrConflictedSyncItems}</b></div></div>; }
function CloudShareManager({ platform, sourceId, viewerUrl, offline, dateTimeFormat, onMessage, onError }: { platform: NodalStudioPlatform; sourceId?: string; viewerUrl: string; offline: boolean; dateTimeFormat: AppSettings["general"]["dateTimeFormat"]; onMessage: (message: string) => void; onError: (message: string) => void }) {
  const { t, locale } = useI18n();

  const [shares, setShares] = useState<CloudShareSummary[]>([]);
  const [latestUrl, setLatestUrl] = useState("");
  async function run(operation: () => Promise<void>) {
    onError("");
    try { await operation(); } catch (error) { onError(error instanceof Error ? error.message : String(error)); }
  }
  function shareUrl(token: string) { const url = new URL(viewerUrl); url.searchParams.set("share", token); return url.toString(); }
  async function copyShare(token: string, message: string) { const url = shareUrl(token); setLatestUrl(url); await navigator.clipboard.writeText(url); onMessage(message); }
  return <div className="project-policy"><h3>{t("settings.readOnlyShareLinks")}</h3><p>{t("settings.linksExpireAfterSevenDaysByDefaultRotate")}</p><div className="setting-action-row"><Button type="button" disabled={!sourceId || !viewerUrl || offline} onClick={() => void run(async () => { if (!sourceId) return; const share = await platform.createCloudShare(sourceId); await copyShare(share.token, t("settings.aSevenDayReadOnlyLinkWasCreated")); setShares(await platform.listCloudShares(sourceId)); })}>{t("settings.create7DayLink")}</Button><Button type="button" disabled={!sourceId || offline} onClick={() => void run(async () => { if (sourceId) setShares(await platform.listCloudShares(sourceId)); })}>{t("settings.refreshLinks")}</Button></div>{!viewerUrl ? <p className="setting-inline-note">{t("settings.configureAndSaveTheWebViewerURLBefore")}</p> : null}{latestUrl ? <p className="setting-inline-note">{t("settings.latestLink")}{" "}<code>{latestUrl}</code></p> : null}{shares.length ? <div className="sync-diagnostics" aria-label={t("settings.cloudShareLinks")}>{shares.map((share) => <div key={share.id}><span>{share.revokedAt ? t("settings.revoked") : new Date(share.expiresAt) <= new Date() ? t("settings.expired") : t("settings.active")} {t("settings.expires")}{" "}{formatSettingsDate(share.expiresAt, dateTimeFormat, locale)}{share.lastAccessAt ? t("settings.lastOpened", { value0: formatSettingsDate(share.lastAccessAt, dateTimeFormat, locale) }) : ""}</span><b><Button type="button" disabled={Boolean(share.revokedAt)} onClick={() => void run(async () => { if (!sourceId || !window.confirm(t("settings.revokeThisShareLinkNow"))) return; await platform.revokeCloudShare(sourceId, share.id); setShares(await platform.listCloudShares(sourceId)); })}>{t("settings.revoke")}</Button><Button type="button" disabled={Boolean(share.revokedAt) || !viewerUrl} onClick={() => void run(async () => { if (!sourceId || !window.confirm(t("settings.rotateThisLinkAndInvalidateTheOldToken"))) return; const replacement = await platform.rotateCloudShare(sourceId, share.id); await copyShare(replacement.token, t("settings.shareLinkRotatedTheReplacementWasCopied")); setShares(await platform.listCloudShares(sourceId)); })}>{t("settings.rotate")}</Button></b></div>)}</div> : null}</div>;
}
function MergeStatusCard({ status, isMas }: { status: MergeDriverStatus; isMas: boolean }) {
  const { t } = useI18n();
 const versionMatches = status.driverVersion === status.expectedVersion; return <div className="external-capabilities"><h3>{t("settings.gitReadiness")}</h3><div><span>{t("settings.gitRepository")}</span><b>{status.repositoryIsGit ? t("settings.ready") : t("settings.notDetected")}</b></div><div><span>{t("settings.workspaceManifest")}</span><b>{status.manifestPresent ? t("settings.present") : t("settings.missing")}</b></div>{!isMas ? <div><span>{t("settings.mergeDriver")}</span><b>{!status.driverVersion ? t("settings.notInstalled") : !versionMatches ? t("settings.versionMismatch", { value0: status.driverVersion, value1: status.expectedVersion }) : status.driverConfigured && status.attributesConfigured ? t("settings.installedConfigured") : t("settings.installedSetupRequired")}</b></div> : null}<div><span>.gitattributes</span><b>{status.attributesConfigured ? t("settings.configured") : t("settings.missing")}</b></div><div><span>{t("settings.schemaFingerprint")}</span><b>{status.fingerprintMatches === null ? t("settings.unknown") : status.fingerprintMatches ? t("settings.matches") : t("settings.different")}</b></div></div>; }
function ProjectPolicyCard({ project, projectId, onSave }: { project: EffectiveSettings["project"]; projectId: string; onSave: (project: NonNullable<EffectiveSettings["project"]>) => void }) {
  const { t } = useI18n();
 const value = project ?? defaultProjectSettings(projectId); return <div className="project-policy"><h3>{t("settings.teamProjectPolicy")}</h3><p>{t("settings.sharedRulesOverridePersonalAndSourcePreferencesOrganization")}</p><ToggleRow label={t("settings.allowSnapshotSync")} checked={value.allowSnapshotSync} onChange={(allowSnapshotSync) => onSave({ ...value, allowSnapshotSync, updatedAt: new Date().toISOString() })} /><ToggleRow label={t("settings.allowSharedLayouts")} checked={value.allowSharedLayouts} onChange={(allowSharedLayouts) => onSave({ ...value, allowSharedLayouts, updatedAt: new Date().toISOString() })} /><ToggleRow label={t("settings.allowRemoteAI")} checked={value.allowRemoteAi} onChange={(allowRemoteAi) => onSave({ ...value, allowRemoteAi, updatedAt: new Date().toISOString() })} /><Button type="button" className="secondary-setting-action" onClick={() => onSave({ ...value, sharedCanvas: value.sharedCanvas ? null : defaultAppSettings().canvas, updatedAt: new Date().toISOString() })}>{value.sharedCanvas ? t("settings.stopSharingERDisplayRules") : t("settings.shareDefaultERDisplayRules")}</Button></div>; }
function AboutDocument({ kind, onClose }: { kind: "releaseNotes" | "license" | "notices"; onClose: () => void }) {
  const { t } = useI18n();
 const content = kind === "releaseNotes" ? { title: t("settings.releaseNotes010"), body: t("settings.initialLocalFirstReleasePostgreSQLAndMySQLSchema") } : kind === "license" ? { title: t("settings.license"), body: applicationLicense } : { title: t("settings.thirdPartyNotices"), body: "" }; return <div className="data-boundary" role="region" aria-label={content.title}><h3>{content.title}</h3>{kind === "notices" ? <Suspense fallback={<p>…</p>}><ThirdPartyNotices /></Suspense> : <p>{content.body}</p>}<Button type="button" onClick={onClose}>{t("settings.close")}</Button></div>; }
function redactedDiagnosticSummary(info: DiagnosticInfo, app: AppSettings) { return JSON.stringify({ application: "Nodal Studio", version: info.appVersion, rustVersion: info.rustVersion, target: info.target, offlineMode: app.privacy.offlineMode, diagnosticsEnabled: app.privacy.diagnosticsEnabled, updateChannel: app.updates.channel, logLevel: app.privacy.logLevel }, null, 2); }
function capturePerformanceSnapshot() { const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory; return { uptimeMs: performance.now(), domNodes: document.querySelectorAll("*").length, resourceEntries: performance.getEntriesByType("resource").length, heapBytes: memory?.usedJSHeapSize ?? null }; }
function formatSettingsDate(value: string, format: AppSettings["general"]["dateTimeFormat"], locale: Locale) { return formatDate(value, locale, format); }
function formatBytes(bytes: number) { if (bytes < 1024) return `${bytes} B`; if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`; return `${(bytes / 1024 / 1024).toFixed(1)} MB`; }
function humanize(value: string) { return value.replace(/([A-Z])/g, " $1").replace(/^./, (letter) => letter.toUpperCase()); }
