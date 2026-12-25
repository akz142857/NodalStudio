import type {
  FileExportReceipt,
  SchemaReportExportInput,
  DiagramExportInput,
  DiagramExportReceipt,
  CloudViewBundle,
  CaptureSnapshotResult,
  DataSourceProfile,
  ConnectionTestResult,
  DatabaseSnapshot,
  DomainGroup,
  ObjectAnnotation,
  RuntimeInfo,
  SchemaChangeSet,
  SemanticBundle,
  SavedView,
  SnapshotSummary,
  VerifyAndRefreshDataSourceResult,
  NodalStudioPlatform,
  MySqlEventSchedulerStatus,
  GlobalReadOnlyStatus,
  WriteAuditLogEntry,
  LogicalRelationship,
  IgnoredRelationshipInference,
  RelationshipValidation,
} from "./types";
import { createWebBrowserBridgePlatform, type BrowserBridgePlatform } from "./browser-bridge";
import { createWebCodeGraphPlatform, type CodeGraphPlatform } from "./code-graph";
import { createWebExternalMcpPlatform, type ExternalMcpPlatform } from "./external-mcp";
import { defaultAppSettings, defaultDataSourceSettings } from "./settings-defaults";
import type {
  AppSettings,
  DataSourceSettings,
  EffectiveSettings,
  OrganizationPolicy,
  ProjectSettings,
  MergeDriverStatus,
  SecurityStatus,
  StorageUsage,
  SettingsFileReceipt,
  BackupReceipt,
  UpdateCheckResult,
  DeleteSourceDataOptions,
  SyncDiagnostic,
} from "./settings-types";

const APP_SETTINGS_KEY = "nodalstudio.settings.app.v1";
const sourceSettingsKey = (sourceId: string) => `nodalstudio.settings.source.${sourceId}.v1`;
const LEGACY_APP_SETTINGS_KEY = "sqlaieditor.settings.app.v1";
const legacySourceSettingsKey = (sourceId: string) => `sqlaieditor.settings.source.${sourceId}.v1`;

function readJson<T>(key: string, fallback: T): T {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? "null") as unknown;
    return parsed === null ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

function readAppSettings(): AppSettings {
  const defaults = defaultAppSettings();
  const stored = readJson<Partial<AppSettings>>(
    APP_SETTINGS_KEY,
    readJson<Partial<AppSettings>>(LEGACY_APP_SETTINGS_KEY, {}),
  );
  return {
    ...defaults,
    ...stored,
    general: { ...defaults.general, ...stored.general },
    appearance: { ...defaults.appearance, ...stored.appearance },
    canvas: { ...defaults.canvas, ...stored.canvas },
    connectionDefaults: { ...defaults.connectionDefaults, ...stored.connectionDefaults },
    history: { ...defaults.history, ...stored.history },
    privacy: { ...defaults.privacy, ...stored.privacy },
    notifications: { ...defaults.notifications, ...stored.notifications },
    shortcuts: { bindings: { ...defaults.shortcuts.bindings, ...stored.shortcuts?.bindings } },
    updates: { ...defaults.updates, ...stored.updates },
    browserBridge: defaults.browserBridge
      ? { ...defaults.browserBridge, ...stored.browserBridge }
      : stored.browserBridge,
    externalMcp: { ...defaults.externalMcp, ...stored.externalMcp },
    advanced: {
      ...defaults.advanced,
      ...stored.advanced,
      experimentalFeatures: { ...defaults.advanced.experimentalFeatures, ...stored.advanced?.experimentalFeatures },
      extensions: { ...defaults.advanced.extensions, ...stored.advanced?.extensions },
    },
  };
}

function readSourceSettings(sourceId: string): DataSourceSettings {
  const defaults = defaultDataSourceSettings(sourceId);
  const stored = readJson<Partial<DataSourceSettings>>(
    sourceSettingsKey(sourceId),
    readJson<Partial<DataSourceSettings>>(legacySourceSettingsKey(sourceId), {}),
  );
  return {
    ...defaults,
    ...stored,
    sourceId,
    refresh: { ...defaults.refresh, ...stored.refresh },
    storage: { ...defaults.storage, ...stored.storage },
    git: { ...defaults.git, ...stored.git },
    ai: { ...defaults.ai, ...stored.ai },
    cloud: { ...defaults.cloud, ...stored.cloud },
  };
}

function downloadFile(blob: Blob, fileName: string): Promise<FileExportReceipt> {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  return Promise.resolve({ path: null });
}

export class WebPlatform implements NodalStudioPlatform {
  readonly browserBridge: BrowserBridgePlatform = createWebBrowserBridgePlatform();
  readonly codeGraph: CodeGraphPlatform | undefined = createWebCodeGraphPlatform();
  readonly externalMcp: ExternalMcpPlatform = createWebExternalMcpPlatform();
  listOntology(): Promise<never> { return Promise.reject(new Error("Ontology requires a connected desktop source.")); }
  confirmOntology(): Promise<never> { return Promise.reject(new Error("Ontology requires a connected desktop source.")); }
  saveOntologySample(): Promise<never> { return Promise.reject(new Error("Ontology requires a connected desktop source.")); }
  verifyOntologyReview(): Promise<never> { return Promise.reject(new Error("Ontology review requires a connected desktop source.")); }
  draftOntologyLastMonth(): Promise<never> { return Promise.reject(new Error("Ontology requires a connected desktop source.")); }
  exportDatabaseFile(): Promise<never> { return Promise.reject(new Error("Database file export requires the desktop app.")); }
  cancelDatabaseExport(): Promise<boolean> { return Promise.resolve(false); }
  previewRelationshipBatch(): Promise<import("./relationship-batches").ReviewPreview> { return Promise.reject(new Error("Batch review requires the desktop app.")); }
  applyRelationshipBatch(): Promise<import("./relationship-batches").ReviewBatch> { return Promise.reject(new Error("Batch review requires the desktop app.")); }
  listRelationshipBatches(): Promise<import("./relationship-batches").ReviewBatch[]> { return Promise.resolve([]); }
  undoRelationshipBatch(): Promise<import("./relationship-batches").ReviewBatch> { return Promise.reject(new Error("Batch review requires the desktop app.")); }

  pickWorkspacePath(): Promise<string | null> { return Promise.reject(new Error("File selection requires the desktop app.")); }
  exportConnectionSync(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  previewConnectionSync(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  importConnectionSync(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  inspectConnectionFolder(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  previewConnectionFolderSetup(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  enableConnectionFolder(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  migrateLegacyConnectionFolder(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  getConnectionFolderStatus(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  checkConnectionFolder(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  setConnectionFolderPaused(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  setConnectionFolderScope(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  setConnectionFolderConflictStrategy(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  previewConnectionFolderUpdates(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  applyConnectionFolderUpdates(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  listSyncPendingReviews(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  resolveSyncPendingReviews(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  disconnectConnectionFolder(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  changeSyncPassphrase(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  rotateSyncLibraryKey(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  unlockRotatedSyncLibrary(): Promise<never> { return Promise.reject(new Error("Connection sync requires the desktop app.")); }
  pickConnectionFile(): Promise<string | null> { return Promise.reject(new Error("Local certificate files require the desktop app.")); }
  exportQueryResult(): Promise<string | null> { return Promise.reject(new Error("Query result export requires the desktop app.")); }
  getChangeReview(): Promise<never> { return Promise.reject(new Error("Change review requires a connected desktop source.")); }
  getChangeReviewSummary(): Promise<never> { return Promise.reject(new Error("Change review requires a connected desktop source.")); }
  applyChangeReview(): Promise<never> { return Promise.reject(new Error("Change review requires a connected desktop source.")); }
  prepareKnowledgeDraft(): Promise<never> { return Promise.reject(new Error("Knowledge confirmation requires the desktop app.")); }
  confirmKnowledgeDraft(): Promise<never> { return Promise.reject(new Error("Knowledge confirmation requires the desktop app.")); }
  cancelKnowledgeDraft(): Promise<void> { return Promise.resolve(); }
  prepareDiscovery(): Promise<never> {
    return Promise.reject(new Error("Business discovery AI requires the desktop app."));
  }
  runDiscovery(): Promise<never> {
    return Promise.reject(new Error("Business discovery AI requires the desktop app."));
  }
  cancelDiscovery(): Promise<void> { return Promise.resolve(); }
  prepareTableExplanation(): Promise<never> {
    return Promise.reject(new Error("Table understanding requires the desktop app."));
  }

  runTableExplanation(): Promise<never> {
    return Promise.reject(new Error("Table understanding requires the desktop app."));
  }

  cancelTableExplanation(): Promise<void> {
    return Promise.resolve();
  }

  saveSchemaReport(input: SchemaReportExportInput): Promise<FileExportReceipt> {
    return downloadFile(new Blob([input.html], { type: "text/html;charset=utf-8" }), input.fileName);
  }
  saveDiagramExport(input: DiagramExportInput): Promise<DiagramExportReceipt> {
    return downloadFile(new Blob([new Uint8Array(input.data)], { type: input.format === "svg" ? "image/svg+xml" : "image/png" }), input.fileName);
  }
  private bundle: CloudViewBundle | null = null;

  getRuntimeInfo(): Promise<RuntimeInfo> {
    return Promise.resolve({
      kind: "web",
      label: "Web runtime",
      version: "0.1.0",
      externalMcpAvailable: false,
    });
  }

  getDiagnosticInfo(): Promise<import("./settings-types").DiagnosticInfo> {
    return Promise.resolve({ appVersion: "0.1.0", rustVersion: "Unavailable in Web Viewer", target: "web", dataDirectory: "Browser storage", logDirectory: "Browser developer console" });
  }

  revealAppDirectory(): Promise<never> {
    return Promise.reject(new Error("Application directories require the desktop app."));
  }

  listDataSources(): Promise<DataSourceProfile[]> {
    return Promise.resolve([]);
  }

  renameDataSource(): Promise<never> {
    return Promise.reject(new Error("Data source management requires the desktop app."));
  }

  duplicateDataSource(): Promise<never> {
    return Promise.reject(new Error("Data source management requires the desktop app."));
  }

  saveDataSource(): Promise<DataSourceProfile> {
    return Promise.reject(new Error("Saving data sources requires the desktop app."));
  }

  saveAndMapDataSource(): Promise<never> {
    return Promise.reject(new Error("Saving data sources requires the desktop app."));
  }

  listServerDatabases(): Promise<never> {
    return Promise.reject(new Error("Server connections require the desktop app."));
  }

  createServerDatabase(): Promise<never> {
    return Promise.reject(new Error("Creating databases requires the desktop app."));
  }

  openServerDatabase(): Promise<never> {
    return Promise.reject(new Error("Server connections require the desktop app."));
  }

  testPostgresConnection(): Promise<ConnectionTestResult> {
    return Promise.reject(new Error("Database connections require the desktop app."));
  }

  verifyAndRefreshDataSource(): Promise<VerifyAndRefreshDataSourceResult> {
    return Promise.reject(new Error("Database connections require the desktop app."));
  }

  capturePostgresSnapshot(): Promise<CaptureSnapshotResult> {
    return Promise.reject(new Error("Database capture requires the desktop app."));
  }

  listSnapshots(): Promise<SnapshotSummary[]> {
    return Promise.resolve([]);
  }

  listRecentSnapshotIds(): Promise<string[]> {
    return Promise.resolve([]);
  }

  getSnapshot(snapshotId: string): Promise<DatabaseSnapshot> {
    if (this.bundle?.snapshot?.id === snapshotId) return Promise.resolve(this.bundle.snapshot);
    return Promise.reject(new Error("Snapshot is not available in this shared view."));
  }

  compareSnapshots(): Promise<SchemaChangeSet> {
    return Promise.reject(new Error("Snapshot comparison requires the desktop app."));
  }

  executeReadonlyQuery(): Promise<never> {
    return Promise.reject(new Error("Query execution requires the desktop app."));
  }

  classifySqlStatement(): Promise<never> {
    return Promise.reject(new Error("SQL classification and write execution require the desktop app."));
  }

  executeWriteSql(): Promise<never> {
    return Promise.reject(new Error("Controlled write SQL execution requires the desktop app."));
  }

  readTableRowCounts(): Promise<[]> { return Promise.resolve([]); }

  executeSchemaDdl(): Promise<never> { return Promise.reject(new Error("Manual DDL requires the desktop app.")); }
  executeMySqlEventDdl(): Promise<never> { return Promise.reject(new Error("MySQL Event management requires the desktop app.")); }
  executeViewDdl(): Promise<never> { return Promise.reject(new Error("View management requires the desktop app.")); }
  executeRoutineDdl(): Promise<never> { return Promise.reject(new Error("Function and procedure management requires the desktop app.")); }
  getMySqlEventSchedulerStatus(): Promise<MySqlEventSchedulerStatus> { return Promise.resolve({ status: "UNKNOWN" }); }
  readTableDdl(): Promise<never> { return Promise.reject(new Error("Reading live table DDL requires the desktop app.")); }

  loadSqliteTable(): Promise<never> { return Promise.reject(new Error("Table data requires the desktop app.")); }
  countSqliteTableRows(): Promise<never> { return Promise.reject(new Error("Table data requires the desktop app.")); }
  saveSqliteTable(): Promise<never> { return Promise.reject(new Error("Table editing requires the desktop app.")); }
  fetchNetworkTableRow(): Promise<never> { return Promise.reject(new Error("Network table row loading requires the desktop app.")); }
  previewNetworkTableChanges(): Promise<never> { return Promise.reject(new Error("Network table editing requires the desktop app.")); }
  saveNetworkTableChanges(): Promise<never> { return Promise.reject(new Error("Network table editing requires the desktop app.")); }

  cancelQuery(): Promise<boolean> { return Promise.resolve(false); }
  listQueryHistory(): Promise<[]> { return Promise.resolve([]); }
  deleteQueryHistory(): Promise<boolean> { return Promise.resolve(false); }
  clearQueryHistory(): Promise<number> { return Promise.resolve(0); }
  getGlobalDatabaseReadOnly(): Promise<GlobalReadOnlyStatus> {
    return Promise.resolve({ enabled: true, enforcedByPolicy: false, policySource: null });
  }
  setGlobalDatabaseReadOnly(): Promise<never> {
    return Promise.reject(new Error("Web Viewer is always read-only."));
  }
  listWriteAuditLog(): Promise<WriteAuditLogEntry[]> { return Promise.resolve([]); }
  clearWriteAuditLog(): Promise<number> { return Promise.resolve(0); }

  getSemantics(): Promise<SemanticBundle> {
    if (this.bundle) {
      return Promise.resolve({
        annotations: this.bundle.annotations,
        orphanedAnnotations: [],
        domainGroups: this.bundle.domainGroups,
        savedViews: this.bundle.savedViews,
        layout: this.bundle.layout,
        logicalRelationships: this.bundle.logicalRelationships ?? [],
        ignoredRelationshipInferences: [],
      });
    }
    return Promise.resolve({
      annotations: [],
      orphanedAnnotations: [],
      domainGroups: [],
      savedViews: [],
      layout: null,
      logicalRelationships: [],
      ignoredRelationshipInferences: [],
    });
  }

  listLogicalRelationships(): Promise<LogicalRelationship[]> {
    return Promise.resolve(this.bundle?.logicalRelationships ?? []);
  }

  validateLogicalRelationship(): Promise<RelationshipValidation> {
    return Promise.reject(new Error("Logical relationship validation requires the desktop app."));
  }

  createLogicalRelationship(): Promise<LogicalRelationship> {
    return Promise.reject(new Error("Logical relationship editing requires the desktop app."));
  }

  updateLogicalRelationship(): Promise<LogicalRelationship> {
    return Promise.reject(new Error("Logical relationship editing requires the desktop app."));
  }

  deleteLogicalRelationship(): Promise<boolean> {
    return Promise.reject(new Error("Logical relationship editing requires the desktop app."));
  }

  ignoreRelationshipInference(): Promise<IgnoredRelationshipInference> {
    return Promise.reject(new Error("Relationship review requires the desktop app."));
  }

  listIgnoredRelationshipInferences(): Promise<IgnoredRelationshipInference[]> {
    return Promise.resolve([]);
  }

  restoreRelationshipInference(): Promise<boolean> {
    return Promise.reject(new Error("Relationship review requires the desktop app."));
  }

  saveAnnotation(): Promise<ObjectAnnotation> {
    return Promise.reject(new Error("Annotations require the desktop app."));
  }

  saveDomainGroup(): Promise<DomainGroup> {
    return Promise.reject(new Error("Domain groups require the desktop app."));
  }

  saveView(): Promise<SavedView> {
    return Promise.reject(new Error("Saved views require the desktop app."));
  }

  deleteView(): Promise<boolean> {
    return Promise.reject(new Error("Shared diagrams are read only."));
  }

  saveLayout(): Promise<void> {
    return Promise.reject(new Error("Layout persistence requires the desktop app."));
  }

  explainSchema(): Promise<never> {
    return Promise.reject(new Error("AI explanations require the desktop app or cloud API."));
  }

  testAiProvider(): Promise<never> {
    return Promise.reject(new Error("AI provider testing requires the desktop app."));
  }

  async loadSharedBundle(): Promise<CloudViewBundle | null> {
    const shareToken = new URLSearchParams(window.location.search).get("share");
    const apiBase = import.meta.env.VITE_CLOUD_API_URL as string | undefined;
    if (!shareToken || !apiBase) return null;
    const response = await fetch(
      `${apiBase.replace(/\/$/, "")}/v1/view/${encodeURIComponent(shareToken)}`,
      { headers: { Accept: "application/json" } },
    );
    if (!response.ok) throw new Error("Shared project could not be loaded.");
    this.bundle = (await response.json()) as CloudViewBundle;
    return this.bundle;
  }

  syncProject(): Promise<never> {
    return Promise.reject(new Error("Cloud publishing requires the desktop app."));
  }

  compareEnvironmentSnapshots(): Promise<never> {
    return Promise.reject(new Error("Environment drift comparison requires the desktop app."));
  }

  saveChangeProvenance(): Promise<never> {
    return Promise.reject(new Error("Change provenance editing requires the desktop app."));
  }

  saveCodeLineage(): Promise<never> {
    return Promise.reject(new Error("Code lineage import requires the desktop app."));
  }

  exportGitWorkspace(): Promise<never> {
    return Promise.reject(new Error("Git workspace export requires the desktop app."));
  }

  previewGitExport(): Promise<never> {
    return Promise.reject(new Error("Git workspace preview requires the desktop app."));
  }

  previewGitImport(): Promise<never> {
    return Promise.reject(new Error("Git workspace preview requires the desktop app."));
  }

  importGitWorkspace(): Promise<never> {
    return Promise.reject(new Error("Git workspace import requires the desktop app."));
  }

  getSettings(sourceId?: string): Promise<EffectiveSettings> {
    return Promise.resolve({
      app: readAppSettings(),
      source: sourceId
        ? readSourceSettings(sourceId)
        : null,
      project: null,
      managed: [],
    });
  }

  updateAppSettings(settings: AppSettings): Promise<EffectiveSettings> {
    window.localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(settings));
    window.localStorage.removeItem(LEGACY_APP_SETTINGS_KEY);
    return this.getSettings();
  }

  updateDataSourceSettings(settings: DataSourceSettings): Promise<EffectiveSettings> {
    window.localStorage.setItem(sourceSettingsKey(settings.sourceId), JSON.stringify(settings));
    window.localStorage.removeItem(legacySourceSettingsKey(settings.sourceId));
    return this.getSettings(settings.sourceId);
  }

  resetAppSettings(): Promise<EffectiveSettings> {
    window.localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(defaultAppSettings()));
    return this.getSettings();
  }

  resetDataSourceSettings(sourceId: string): Promise<EffectiveSettings> {
    window.localStorage.setItem(
      sourceSettingsKey(sourceId),
      JSON.stringify(defaultDataSourceSettings(sourceId)),
    );
    return this.getSettings(sourceId);
  }

  updateOrganizationPolicy(_policy: OrganizationPolicy): Promise<EffectiveSettings> {
    void _policy;
    return Promise.reject(new Error("Organization policies are read-only in Web Viewer."));
  }

  refreshOrganizationPolicy(): Promise<never> {
    return Promise.reject(new Error("Organization policy refresh requires the desktop app."));
  }

  updateProjectSettings(_settings: ProjectSettings): Promise<EffectiveSettings> {
    void _settings;
    return Promise.reject(new Error("Project policies are read-only in Web Viewer."));
  }

  getStorageUsage(): Promise<StorageUsage> {
    return Promise.resolve({ snapshotBytes: 0, semanticBytes: 0, layoutBytes: 0, syncQueueBytes: 0, settingsBytes: 0, snapshotCount: 0, pendingSyncCount: 0 });
  }

  clearLayouts(): Promise<number> {
    const keys = Array.from(
      { length: window.localStorage.length },
      (_, index) => window.localStorage.key(index),
    ).filter(
      (key): key is string =>
        Boolean(key?.startsWith("nodalstudio:layout:") || key?.startsWith("sqlaieditor:layout:")),
    );
    keys.forEach((key) => window.localStorage.removeItem(key));
    return Promise.resolve(keys.length);
  }

  clearRegenerableCache(): Promise<number> {
    return Promise.resolve(0);
  }

  saveAiCredential(): Promise<never> {
    return Promise.reject(new Error("Credential storage requires the desktop app."));
  }

  saveCloudCredential(): Promise<never> {
    return Promise.reject(new Error("Credential storage requires the desktop app."));
  }

  clearCredentials(): Promise<never> {
    return Promise.reject(new Error("Credential storage requires the desktop app."));
  }

  getSecurityStatus(): Promise<SecurityStatus> {
    const app = readAppSettings();
    return Promise.resolve({ offlineMode: app.privacy.offlineMode, databaseCredentialConfigured: false, aiCredentialConfigured: false, cloudCredentialConfigured: false, weakSslSources: 0, failedOrConflictedSyncItems: 0, staleModelSources: 0, unresolvedGitConflictReports: 0 });
  }

  checkMergeDriver(): Promise<MergeDriverStatus> {
    return Promise.reject(new Error("Git repository inspection requires the desktop app."));
  }

  readGitConflictReport(): Promise<never> {
    return Promise.reject(new Error("Git conflict reports require the desktop app."));
  }

  deleteGitConflictReport(): Promise<never> {
    return Promise.reject(new Error("Git conflict reports require the desktop app."));
  }

  exportSettingsFile(): Promise<SettingsFileReceipt> {
    return Promise.reject(new Error("Settings file export requires the desktop app."));
  }

  previewSettingsFile(): Promise<never> {
    return Promise.reject(new Error("Settings file preview requires the desktop app."));
  }

  importSettingsFile(): Promise<SettingsFileReceipt> {
    return Promise.reject(new Error("Settings file import requires the desktop app."));
  }

  exportPortableBackup(): Promise<BackupReceipt> {
    return Promise.reject(new Error("Portable backup export requires the desktop app."));
  }

  previewPortableBackup(): Promise<never> {
    return Promise.reject(new Error("Portable backup preview requires the desktop app."));
  }

  importPortableBackup(): Promise<BackupReceipt> {
    return Promise.reject(new Error("Portable backup import requires the desktop app."));
  }

  openAppStore(): Promise<void> { return Promise.reject(new Error("The Mac App Store requires macOS.")); }
  getPurchaseStatus(): Promise<import("./purchase-types").PurchaseStatus> { return Promise.resolve({ distribution: "community", state: "community", reason: null, environment: null, checkedAt: null, canUsePaidFeatures: false, busy: false }); }
  restoreAppPurchase(): Promise<import("./purchase-types").PurchaseStatus> { return Promise.reject(new Error("Purchases require the Mac App Store app.")); }
  getUpdateStatus(): Promise<import("./settings-types").UpdateStatus> { return Promise.reject(new Error("Updates require the desktop app.")); }
  prepareUpgradeCelebration(): Promise<null> { return Promise.resolve(null); }
  claimUpgradeCelebration(): Promise<boolean> { return Promise.resolve(false); }
  openUpdateReleases(): Promise<void> { return Promise.reject(new Error("Updates require the desktop app.")); }
  downloadUpdate(): Promise<void> { return Promise.reject(new Error("Updates require the desktop app.")); }
  cancelUpdateDownload(): Promise<void> { return Promise.reject(new Error("Updates require the desktop app.")); }
  installUpdate(): Promise<void> { return Promise.reject(new Error("Updates require the desktop app.")); }

  checkForUpdates(): Promise<UpdateCheckResult> {
    return Promise.reject(new Error("Desktop application updates are unavailable in Web Viewer."));
  }

  deleteSourceData(_sourceId: string, _options: DeleteSourceDataOptions): Promise<number> {
    void _sourceId;
    void _options;
    return Promise.reject(new Error("Data source deletion requires the desktop app."));
  }

  previewSourceDataDeletion(): Promise<never> {
    return Promise.reject(new Error("Data source deletion preview requires the desktop app."));
  }

  generateEventTriggerScript(): Promise<never> {
    return Promise.reject(new Error("Event Trigger scripts require the desktop app."));
  }

  listSyncDiagnostics(): Promise<SyncDiagnostic[]> {
    return Promise.resolve([]);
  }

  listCloudAudit(): Promise<never> {
    return Promise.reject(new Error("Cloud audit requires the desktop app."));
  }

  listExternalAccess(): Promise<import("./settings-types").ExternalAccessRecord[]> {
    return Promise.resolve([]);
  }

  bootstrapCloudAccount(): Promise<never> {
    return Promise.reject(new Error("Cloud account management requires the desktop app."));
  }

  refreshCloudSession(): Promise<never> {
    return Promise.reject(new Error("Cloud account management requires the desktop app."));
  }

  createCloudProject(): Promise<never> {
    return Promise.reject(new Error("Cloud project management requires the desktop app."));
  }

  listCloudShares(): Promise<[]> { return Promise.resolve([]); }
  createCloudShare(): Promise<never> { return Promise.reject(new Error("Cloud sharing requires the desktop app.")); }
  revokeCloudShare(): Promise<never> { return Promise.reject(new Error("Cloud sharing requires the desktop app.")); }
  rotateCloudShare(): Promise<never> { return Promise.reject(new Error("Cloud sharing requires the desktop app.")); }

  factoryReset(): Promise<number> {
    return Promise.reject(new Error("Factory reset requires the desktop app."));
  }
}
