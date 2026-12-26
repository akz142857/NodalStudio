import { createTranslator, type StaticMessageKey } from "../../i18n/messages";

const translateEnglish = createTranslator("en");
const translateChinese = createTranslator("zh-CN");

export const settingsFields = {
  general: ["settings.language", "settings.theme", "settings.uIScale", "settings.startPage", "settings.reopenLastWorkspace", "settings.confirmBeforeQuit", "settings.dateAndTimeFormat"],
  appearance: ["settings.documentLayout", "settings.videoLayout", "settings.readingWidth", "settings.uIFontSize", "settings.informationDensity", "settings.monospaceFontSize", "settings.tableNodeFontSize", "settings.reduceMotion", "settings.highContrastRelations", "settings.colorBlindFriendlyRiskPalette", "settings.leftSidebarDefaultWidth", "settings.rightInspectorDefaultWidth", "settings.restoreSidebarState"],
  canvas: ["settings.showColumnTypes", "settings.indexes", "settings.showNullability", "settings.showDefaultValues", "settings.showKeyBadges", "settings.physicalForeignKeys", "settings.inferredRelationships", "settings.layoutDirection", "settings.edgeStyle", "settings.nodeSpacing"],
  terminal: ["settings.terminal.fontSize", "settings.terminal.scrollback", "settings.terminal.palette", "settings.terminal.fontFamily", "settings.terminal.cursorStyle", "settings.terminal.defaultShell"],
  "data-sources": ["settings.defaultDatabaseEngine", "settings.defaultSSLMode", "settings.connectionTimeout", "settings.customRefreshInterval", "settings.automaticRefresh"],
  history: ["settings.captureSnapshots", "settings.retention", "settings.storageWarning", "settings.portableBackupPath"],
  git: ["settings.repositoryPath", "settings.commitReminder"],
  integrations: ["settings.github.hostLabel", "settings.externalMcp.enable", "settings.externalMcp.port"],
  ai: ["settings.enableAIExplanations", "settings.provider", "settings.reply.language", "settings.reply.detail", "settings.reply.terminology", "settings.reply.instructions", "settings.contextScope", "settings.requestTimeout"],
  "model-connections": ["settings.modelConnections.add"],
  cloud: ["connectionFolder.provider", "connectionFolder.conflictStrategy", "settings.cloudEndpoint"],
  privacy: ["settings.completelyOffline", "settings.logLevel", "globalReadOnly.settingsLabel"],
  notifications: ["settings.quietHours", "settings.systemNotifications"],
  shortcuts: ["settings.filterCommands"],
  updates: ["updates.automaticallyCheckForUpdates", "updates.updateChannel", "updates.updateFeed"],
  capabilities: ["capabilities.searchCapabilities"],
  advanced: ["settings.performanceMetrics", "settings.layoutWorkerTimeout", "settings.betaFeatures", "settings.settingsJSONPath"],
} as const satisfies Record<string, readonly StaticMessageKey[]>;

export function settingsFieldScore(field: StaticMessageKey, query: string): number {
  const labels = [translateEnglish(field), translateChinese(field)].map((label) => label.toLowerCase());
  if (labels.includes(query)) return 3;
  if (labels.some((label) => label.startsWith(query))) return 2;
  return labels.some((label) => query.split(/\s+/).every((term) => label.includes(term))) ? 1 : 0;
}
