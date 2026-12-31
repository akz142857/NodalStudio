import type {
  CodeContentSearchStreamEvent,
  CodeReviewPlatform,
  CodeWorkspaceChangeEvent,
} from "./code-review";
import type { HostTunnelRuntime, OpsPlatform } from "./ops";
import type { TerminalPlatform, TerminalRemoteDrop, TerminalRemoteTransferProgress, TerminalStreamEvent } from "./terminal";
import { Channel } from "@tauri-apps/api/core";

const terminalTextEncoder = new TextEncoder();
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { DatabaseExportProgress, DatabaseExportReceipt, DatabaseExportRequest } from "./database-export";
import { createTauriBrowserBridgePlatform, type BrowserBridgePlatform } from "./browser-bridge";
import { codeDatabase } from "./code-database";
import { createTauriCodeGraphPlatform, type CodeGraphPlatform } from "./code-graph";
import { createTauriExternalMcpPlatform, type ExternalMcpPlatform } from "./external-mcp";
import { invoke } from "./desktop-invoke";
import { discardLegacyAgentSnapshot } from "./local-agent-sessions";
import type { SchemaDdlInput, SchemaDdlReceipt } from "./schema-ddl";
import type { SaveSqliteTableInput, SqliteTableData, SqliteTableReadOptions, SqliteTableTarget } from "./sqlite-table";
import type {
  FileExportReceipt,
  SchemaReportExportInput,
  DiagramExportInput,
  DiagramExportReceipt,
  AiExplanation,
  CloudResolution,
  CloudViewBundle,
  ChangeProvenance,
  CodeLineageLink,
  CaptureSnapshotResult,
  DataSourceProfile,
  ConnectionTestResult,
  ConnectionTestOptions,
  ConnectionTestProgress,
  ConnectionSyncConflictStrategy,
  ConnectionSyncExportReceipt,
  ConnectionSyncPreview,
  ConnectionSyncScope,
  ConnectionFolderPreview,
  ConnectionFolderSetup,
  ConnectionFolderStatus,
  LegacyConnectionFolderMigrationInput,
  PendingSyncReviewItem,
  SyncReviewResolution,
  WorkspacePathKind,
  DatabaseSnapshot,
  DomainGroup,
  DriftReport,
  ExplainSchemaInput,
  ExecuteMySqlEventDdlInput,
  ExecuteReadonlyQueryInput,
  ExecuteRoutineDdlInput,
  ExecuteViewDdlInput,
  ExecuteWriteSqlInput,
  FetchNetworkTableRowInput,
  MySqlEventSchedulerStatus,
  NetworkRowData,
  NetworkTableChangesInput,
  NetworkTableChangesPreview,
  NetworkTableSaveError,
  SaveNetworkTableChangesResult,
  SqlClassificationReport,
  WriteSqlExecutionResult,
  ExportGitWorkspaceResult,
  ImportGitWorkspaceResult,
  IgnoredRelationshipInference,
  LogicalRelationship,
  ObjectAnnotation,
  RuntimeInfo,
  QueryExecutionResult,
  QueryHistoryEntry,
  GlobalReadOnlyStatus,
  FactoryResetReceipt,
  WriteAuditLogEntry,
  SchemaChangeSet,
  SemanticBundle,
  SavedView,
  SaveAnnotationInput,
  SaveLogicalRelationshipInput,
  SaveDataSourceInput,
  SaveDomainGroupInput,
  SaveViewInput,
  SnapshotSummary,
  VerifyAndRefreshDataSourceResult,
  RelationshipEndpoint,
  RelationshipValidation,
  SyncProjectInput,
  SyncProjectOutcome,
  NodalStudioPlatform,
  CodeViewAction,
  CodeViewMenuState,
} from "./types";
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

export class TauriPlatform implements NodalStudioPlatform {
  onWriteAuditFailure(callback: (id: string) => void): Promise<() => void> {
    return listen<string>("nodalstudio-audit-failed", (event) => callback(event.payload));
  }
  onNativeCodeView(callback: (action: CodeViewAction) => void): Promise<() => void> {
    return listen<CodeViewAction>("nodalstudio-native-code-view", ({ payload }) => callback(payload));
  }
  async syncCodeViewMenu(state: CodeViewMenuState | null): Promise<void> {
    if (/Mac/i.test(navigator.platform)) await invoke("sync_code_view_menu", { state });
  }
  onNativeNewTabShortcut(callback: () => void): Promise<() => void> {
    return listen("nodalstudio-native-new-tab", callback);
  }
  onNativeToggleInspector(callback: () => void): Promise<() => void> {
    return listen("nodalstudio-native-toggle-inspector", callback);
  }
  onNativeSelectAll(callback: () => void): Promise<() => void> {
    return listen("nodalstudio-native-select-all", callback);
  }

  onNativeCloseShortcut(callback: (closeWindow: () => void) => void): Promise<() => void> {
    return listen("nodalstudio-native-close", () => callback(() => {
      void getCurrentWindow().close().catch(() => {});
    }));
  }
  onNativeQuit = (callback: () => void) => listen("nodalstudio-native-quit", callback);
  quitFromKeyboard(): Promise<void> {
    return invoke("quit_from_keyboard");
  }
  onSyncAutoMerged(callback: (count: number) => void): Promise<() => void> {
    return listen<number>("nodalstudio:sync-auto-merged", (event) => callback(event.payload));
  }
  setWindowThemeBackground(theme: import("./settings-types").Theme): Promise<void> {
    return invoke<void>("set_window_theme_background", { theme }).catch(() => {});
  }
  async onWindowFullscreenChange(callback: (fullscreen: boolean) => void): Promise<() => void> {
    const appWindow = getCurrentWindow();
    let disposed = false;
    let receivedTransition = false;
    const unlisten = await appWindow.listen<boolean>("nodalstudio-window-fullscreen", ({ payload }) => {
      receivedTransition = true;
      if (!disposed) callback(payload);
    });
    void appWindow.isFullscreen().then((fullscreen) => {
      if (!disposed && !receivedTransition) callback(fullscreen);
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten();
    };
  }
  readonly codeReview: CodeReviewPlatform = {
    systemFiles: {
      take: (token) => invoke("take_system_files", { token: token ?? null }),
      listen: (callback) => listen("code-review:open-files", callback, { target: { kind: "Webview", label: "main" } }),
      listenDrop: /Mac|Linux/i.test(navigator.platform) ? (callback) =>
        listen<TerminalRemoteDrop>("terminal-remote-drop", ({ payload }) => callback(payload), { target: { kind: "Webview", label: "main" } }) : undefined,
    },
    current: () => invoke("get_code_review_project"),
    choose: () => invoke("choose_code_review_project"),
    projects: {
      list: () => invoke("list_code_review_projects"),
      editGroups: (input) => invoke("edit_code_review_project_groups", { input }),
      open: (id) => invoke("open_saved_code_review_project", { id }),
      pin: (id, pinned) => invoke("pin_code_review_project", { id, pinned }),
      relocate: (relocateId) => invoke("choose_code_review_project", { relocateId }),
      remove: (id) => invoke("remove_code_review_project", { id }),
    },
    finder: {
      act: (target, action, clipboardChangeCount) => invoke("code_review_finder_action", { target, action, clipboardChangeCount }),
      previewPaste: () => invoke("preview_code_review_finder_paste"),
      addProjects: () => invoke("paste_code_review_projects"),
    },
    changes: (projectId) => invoke("refresh_code_review", { projectId }),
    reviewRound: (projectId, input) => invoke("code_review_round", { projectId, input }),
    conflicts: {
      read: (projectId, path) => invoke("read_code_review_conflict", { projectId, path }),
      resolve: (projectId, path, input) => invoke("resolve_code_review_conflict", { projectId, path, input }),
    },
    fileHistory: {
      list: (projectId, path, scope, offset) => invoke("code_review_file_history", { projectId, path, request: { kind: "list", scope, offset } }),
      read: (projectId, path, scope, oid) => invoke("code_review_file_history", { projectId, path, request: { kind: "read", scope, oid } }),
      blame: (projectId, path, scope, oid) => invoke("code_review_file_history", { projectId, path, request: { kind: "blame", scope, oid } }),
    },
    gitRevision: (projectId) => invoke("code_review_git_revision", { projectId }),
    subscribeWorkspaceChanges: (callback) =>
      listen<CodeWorkspaceChangeEvent>("code-review:workspace-changed", (event) => callback(event.payload)),
    switchWorktree: (projectId, path) => invoke("switch_code_review_worktree", { projectId, path }),
    branchFile: (projectId, path) => invoke("read_code_review_branch_file", { projectId, path }),
    updateBaseline: (projectId) => invoke("update_code_review_baseline", { projectId }),
    changeAllIndex: (projectId, comparison, indexRevision) => invoke("change_all_code_review_index", { projectId, comparison, indexRevision }),
    changeIndex: (projectId, input) => invoke("change_code_review_index", { projectId, input }),
    stageHunks: (projectId, input, hunkIds) => invoke("stage_code_review_hunks", { projectId, input, hunkIds }),
    restoreFiles: (projectId, input) => invoke("restore_code_review_files", { projectId, input }),
    gitFetch: (projectId, remote) => invoke("code_review_git_fetch", { projectId, remote: remote ?? null }),
    gitPull: (projectId, strategy) => invoke("code_review_git_pull", { projectId, strategy: strategy ?? "ff_only" }),
    gitPush: (projectId, branch, expectedHead) => invoke("code_review_git_push_current", { projectId, branch, expectedHead }),
    gitSwitchBranch: (projectId, branch, create = false, startPoint) => invoke("code_review_git_switch_branch", { projectId, branch, create, startPoint: startPoint ?? null }),
    gitCommit: (projectId, message, indexRevision) => invoke("code_review_git_commit", { projectId, message, indexRevision }),
    gitUndoCommit: (projectId, expectedBranch, expectedHead) => invoke("code_review_git_undo_commit", { projectId, expectedBranch, expectedHead }),
    directory: (projectId, path, compact) => invoke("list_code_review_directory", { projectId, path, compact }),
    createEntry: (projectId, directory, name, kind) => invoke("create_code_review_entry", { projectId, directory, name, kind }),
    renameEntry: (projectId, path, newName) => invoke("rename_code_review_entry", { projectId, path, newName }),
    deleteEntry: (projectId, path) => invoke("delete_code_review_entry", { projectId, path }),
    moveEntry: (projectId, sourcePath, targetDirectory) => invoke("move_code_review_entry", { projectId, sourcePath, targetDirectory }),
    entryAbsolutePath: (projectId, path) => invoke("code_review_entry_absolute_path", { projectId, path }),
    readMedia: (projectId, path) => invoke("read_code_review_media", { projectId, path }),
    paths: (projectId) => invoke("list_code_review_paths", { projectId }),
    agentReferencePaths: (worktreePath, selectedPaths) => invoke("agent_reference_paths", { worktreePath, selectedPaths }),
    searchContent: (projectId, query, options) => invoke("search_code_review_content", { projectId, query, options }),
    streamSearchContent: (projectId, query, options, onEvent) => {
      const channel = new Channel<CodeContentSearchStreamEvent>();
      channel.onmessage = onEvent;
      return invoke("stream_code_review_search", { projectId, query, options, onEvent: channel });
    },
    resolveFilePath: (projectId, path, cwd) => invoke("resolve_code_review_file_path", { projectId, path, cwd }),
    file: (projectId, path, compareFile, comparison, previous) => invoke("read_code_review_file", { projectId, path, compareFile, comparison, previous }),
    saveEdit: (projectId, path, text, version) => invoke("save_code_edit", { projectId, path, text, version }),
    saveAs: (name, text) => invoke("save_code_copy", { name, text }),
    extensions: {
      list: (projectId) => invoke("list_code_extensions", { projectId }),
      install: (projectId) => invoke("install_code_extension", { projectId }),
      change: (projectId, id, action) => invoke("change_code_extension", { projectId, id, action }),
      prepare: (projectId, id, sha256, language) => invoke("prepare_code_extension", { projectId, id, sha256, language }),
      syntaxCatalog: {
        list: () => invoke("list_code_syntax_catalog"),
        enable: (projectId, id) => invoke("enable_bundled_code_syntax", { projectId, id }),
      },
      openVsx: {
        search: (projectId, query, offset) => invoke("search_code_open_vsx", { projectId, query, offset }),
        detail: (projectId, id, version) => invoke("detail_code_open_vsx", { projectId, id, version }),
        updates: (projectId) => invoke("check_code_open_vsx_updates", { projectId }),
        install: (projectId, input) => invoke("install_code_open_vsx", { projectId, input }),
      },
    },
    eslint: {
      inspect: (projectId, path, extensionSha256) => invoke("inspect_code_eslint", { projectId, path, extensionSha256 }),
      approve: (projectId, path, toolId, extensionSha256) => invoke("approve_code_eslint", { projectId, path, toolId, extensionSha256 }),
      lint: (projectId, input) => invoke("run_code_eslint", { projectId, input }),
      cancel: (projectId, requestId) => invoke("cancel_code_eslint", { projectId, requestId }),
      revoke: (projectId) => invoke("revoke_code_eslint", { projectId }),
    },
    pythonDebug: {
      prepare: (projectId, path) => invoke("prepare_python_debug", { projectId, path }),
      start: (projectId, id, input, receive) => {
        const events = new Channel<Parameters<typeof receive>[0]>();
        events.onmessage = receive;
        return invoke("start_python_debug", { projectId, id, input, events });
      },
      control: (projectId, id, action) => invoke("control_python_debug", { projectId, id, action }),
      stop: (projectId, id) => invoke("stop_python_debug", { projectId, id }),
    },
    definition: (projectId, input) => invoke("find_code_definition", { projectId, input }),
    documentHighlights: (projectId, input) => invoke("find_code_document_highlights", { projectId, input }),
    documentOutline: (projectId, input) => invoke("get_code_document_outline", { projectId, input }),
    languageServices: {
      status: (projectId) => invoke("get_code_language_status", { projectId }),
      enable: (projectId) => invoke("enable_code_language_services", { projectId }),
    },
    definitionSource: (projectId, sourceId) => invoke("read_code_definition_source", { projectId, sourceId }),
  };

  readonly terminal: TerminalPlatform = {
    listProfiles: () => invoke("terminal_list_profiles"),
    spawn: (input, onEvent) => {
      const events = new Channel<ArrayBuffer | TerminalStreamEvent>();
      events.onmessage = (payload) => {
        if (payload instanceof ArrayBuffer) {
          onEvent({ kind: "data", bytes: new Uint8Array(payload) });
        } else {
          onEvent(payload);
        }
      };
      return invoke("terminal_spawn", { input, events });
    },
    write: (sessionId, data) => {
      const bytes = typeof data === "string"
        ? terminalTextEncoder.encode(data)
        : data;
      return invoke("terminal_write", bytes, {
        headers: { "x-nodal-session-id": sessionId },
      });
    },
    resize: (sessionId, cols, rows) => invoke("terminal_resize", { sessionId, cols, rows }),
    ack: (sessionId, bytes, parsedTotal) => invoke("terminal_ack", { sessionId, bytes, parsedTotal }),
    getDiagnostics: (sessionId) => invoke("terminal_get_diagnostics", { sessionId }),
    classifyCommand: (command, isRemote, isProduction) =>
      invoke("terminal_classify_command", { command, isRemote, isProduction }),
    kill: (sessionId) => invoke("terminal_kill", { sessionId }),
    interrupt: (sessionId) => invoke("terminal_interrupt", { sessionId }),
    getCwd: (sessionId) => invoke("terminal_get_cwd", { sessionId }),
    reportCwd: (sessionId, cwd) => invoke("terminal_report_cwd", { sessionId, cwd }),
    checkFolderAccess: (path) => invoke("terminal_check_folder_access", { path }),
    revokeFolderAccess: (path) => invoke("terminal_revoke_folder_access", { path }),
    pickFolder: () => invoke("pick_workspace_path", { kind: "terminalFolder" }),
    openUrl: (url) => invoke("terminal_open_url", { url }),
    writeClipboardText: (text) => invoke("terminal_write_clipboard", { text }),
    uploadScreenshot: async (sessionId, bytes, signal) => {
      signal?.throwIfAborted();
      const uploadId = await invoke<string>("terminal_prepare_screenshot_upload", { sessionId });
      const cancel = () => {
        void invoke("terminal_cancel_screenshot_upload", { sessionId, uploadId }).catch(() => {});
      };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        signal?.throwIfAborted();
        return await invoke("terminal_upload_screenshot", bytes, {
          headers: { "x-nodal-session-id": sessionId, "x-nodal-upload-id": uploadId },
        });
      } catch (error) {
        cancel();
        throw error;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    },
    readRemotePath: (sessionId, path, expectedKind) => invoke("terminal_read_remote_path", { sessionId, path, expectedKind }),
    sessionForwards: {
      update: (sessionId, action) => invoke("terminal_session_forwards", { sessionId, action }),
      command: (sessionId, id) => invoke("terminal_session_forward_command", { sessionId, id }),
      onChanged: (callback) => listen<string>("terminal-forwards-changed", (event) => callback(event.payload)),
    },
    discoverRemotePorts: (sessionId) => invoke("terminal_discover_remote_ports", { sessionId }),
    measureSshRtt: (sessionId) => invoke("terminal_measure_ssh_rtt", { sessionId }),
    previewInlineAiCommand: (input) => invoke("preview_terminal_inline_ai", { input }),
    cancelInlineAiCommand: (reviewKey) => invoke("cancel_terminal_inline_ai", { reviewKey }),
    suggestInlineAiCommand: (input, reviewKey) => invoke("terminal_inline_ai_suggest", { input, reviewKey }),
    remoteTransfers: /Mac|Linux/i.test(navigator.platform) ? {
      listenForDrop: (callback) => listen<TerminalRemoteDrop>("terminal-remote-drop", (event) => callback(event.payload),
        { target: { kind: "Webview", label: "main" } }),
      consumeLocalDrop: (token) => invoke("terminal_consume_local_drop", { token }),
      start: (sessionId, id, request, onProgress) => {
        const progress = new Channel<TerminalRemoteTransferProgress>();
        progress.onmessage = onProgress;
        return invoke("terminal_transfer_remote_files", { sessionId, id, request, onProgress: progress });
      },
      pause: (sessionId, id, paused) => invoke("terminal_pause_remote_transfer", { sessionId, id, paused }),
      cancel: (sessionId, id) => invoke("terminal_cancel_remote_transfer", { sessionId, id }),
    } : undefined,
    resolveLocalPath: (sessionId, path, cwd) => invoke("terminal_resolve_local_path", { sessionId, path, cwd }),
    openLocalPath: (sessionId, path) => invoke("terminal_open_local_path", { sessionId, path }),
    reportFocus: (input) => invoke("terminal_report_focus", { input }),
  };

  readonly ops: OpsPlatform = {
    agent: {
      list: () => invoke("ops_list_agent_keys"),
      add: (seconds, passphrase) => invoke("ops_add_agent_key", { seconds, passphrase }),
      remove: (fingerprint, chinese) => invoke("ops_remove_agent_key", { fingerprint, chinese }),
    },
    getCatalog: () => invoke("ops_get_catalog"),
    saveHost: (input) => invoke("ops_save_host", { input }),
    deleteHost: (hostId) => invoke("ops_delete_host", { hostId }),
    duplicateHost: (hostId) => invoke("ops_duplicate_host", { hostId }),
    saveTag: (tag) => invoke("ops_save_tag", { tag }),
    deleteTag: (tagId) => invoke("ops_delete_tag", { tagId }),
    scanSshConfig: () => invoke("ops_scan_ssh_config"),
    pickPrivateKey: () => invoke("ops_pick_private_key"),
    connectTunnel: (hostId, ruleIds) => invoke("ops_connect_tunnel", { hostId, ruleIds }),
    disconnectTunnel: (hostId) => invoke("ops_disconnect_tunnel", { hostId }),
    disconnectTunnelRule: (hostId, ruleId) =>
      invoke("ops_disconnect_tunnel_rule", { hostId, ruleId }),
    disconnectAllTunnels: () => invoke("ops_disconnect_all_tunnels"),
    getTunnelStatuses: () => invoke("ops_get_tunnel_statuses"),
    probeTunnel: (hostId, sessionId, ruleId, tls) =>
      invoke("ops_probe_tunnel", { hostId, sessionId, ruleId, tls }),
    tunnelLogs: (hostId, sessionId) => invoke("ops_tunnel_logs", { hostId, sessionId }),
    buildSshCommand: (hostId, includeTunnels, ruleId) =>
      invoke("ops_build_ssh_command", { hostId, includeTunnels, ruleId }),
    testHost: (input) => invoke("ops_test_host", { input }),
    onTunnelStatus: (callback) =>
      listen<HostTunnelRuntime>("nodalstudio-ops-tunnel-status", (event) =>
        callback(event.payload),
      ),
    checkHostKey: (hostId) => invoke("ops_check_host_key", { hostId }),
    trustHostKey: (hostId, expectedFingerprint, hostEntry, replaceExisting) =>
      invoke("ops_trust_host_key", { hostId, expectedFingerprint, hostEntry, replaceExisting }),
    savePrivilegeSecret: (scopeId, kind, secret) =>
      invoke("ops_save_privilege_secret", { scopeId, kind, secret }),
    hasPrivilegeSecret: (scopeId) => invoke("ops_has_privilege_secret", { scopeId }),
    fillPrivilegeSecret: (sessionId, scopeId, kind) => invoke("ops_fill_privilege_secret", { sessionId, scopeId, kind }),
    deletePrivilegeSecret: (scopeId, kind) => invoke("ops_delete_privilege_secret", { scopeId, kind }),
  };

  readonly browserBridge: BrowserBridgePlatform = createTauriBrowserBridgePlatform();
  readonly codeDatabase = codeDatabase;
  readonly codeGraph: CodeGraphPlatform = createTauriCodeGraphPlatform();
  readonly externalMcp: ExternalMcpPlatform = createTauriExternalMcpPlatform();

  listOntology(scope: import("./ontology-types").OntologyScope): Promise<import("./ontology-types").ConfirmedDefinition[]> { return invoke("list_ontology", { scope }); }
  confirmOntology(input: import("./ontology-types").ConfirmOntologyInput): Promise<import("./ontology-types").ConfirmedDefinition> { return invoke("confirm_ontology", { input }); }
  saveOntologySample(input: import("./ontology-types").SaveOntologySampleInput): Promise<import("./ontology-types").ConfirmedDefinition> { return invoke("save_ontology_sample", { input }); }
  verifyOntologyReview(input: import("./ontology-types").VerifyOntologyReviewInput, query?: import("./change-review-types").ChangeReviewQuery): Promise<import("./change-review-types").ChangeReviewWorkspace> { return invoke("verify_ontology_review", { input, query }); }
  draftOntologyLastMonth(input: import("./ontology-types").DraftOntologyInput): Promise<import("./ontology-types").OntologyQueryDraft> { return invoke("draft_ontology_last_month", { input }); }
  exportDatabaseFile(input: DatabaseExportRequest, receive: (progress: DatabaseExportProgress) => void): Promise<DatabaseExportReceipt | null> {
    const onProgress = new Channel<DatabaseExportProgress>();
    onProgress.onmessage = receive;
    return invoke("export_database_file", { input, onProgress });
  }
  cancelDatabaseExport(jobId: string): Promise<boolean> { return invoke("cancel_database_export", { jobId }); }
  previewRelationshipBatch(input: import("./relationship-batches").ReviewRequest): Promise<import("./relationship-batches").ReviewPreview> { return invoke("preview_relationship_batch", { input }); }
  applyRelationshipBatch(input: import("./relationship-batches").ApplyReviewBatch): Promise<import("./relationship-batches").ReviewBatch> { return invoke("apply_relationship_batch", { input }); }
  listRelationshipBatches(sourceId: string): Promise<import("./relationship-batches").ReviewBatch[]> { return invoke("list_relationship_batches", { input: { sourceId } }); }
  undoRelationshipBatch(sourceId: string, batchId: string, snapshotId: string): Promise<import("./relationship-batches").ReviewBatch> { return invoke("undo_relationship_batch", { input: { sourceId, batchId, snapshotId } }); }

  exportQueryResult(input: import("./types").QueryExportInput): Promise<string | null> { const { locale, ...exportInput } = input; return invoke("export_query_result", { ...(locale ? { locale } : {}), input: { ...exportInput, result: { ...input.result, rows: input.result.rows.map((row) => row.map((cell) => cell.kind === "json" && cell.raw !== undefined ? { ...cell, value: null } : cell)) } } }); }
  getChangeReview(sourceId: string, query?: import("./change-review-types").ChangeReviewQuery): Promise<import("./change-review-types").ChangeReviewWorkspace> { return invoke("get_change_review", { sourceId, query }); }
  getChangeReviewSummary(sourceId: string): Promise<import("./change-review-types").ChangeReviewSummary> { return invoke("get_change_review_summary", { sourceId }); }
  applyChangeReview(input: import("./change-review-types").ChangeReviewRequest, query?: import("./change-review-types").ChangeReviewQuery): Promise<import("./change-review-types").ChangeReviewWorkspace> { return invoke("apply_change_review", { input, query }); }
  prepareKnowledgeDraft(input: import("./knowledge-types").KnowledgeDraftInput): Promise<import("./knowledge-types").KnowledgeDraft> { return invoke("prepare_knowledge_draft", { input }); }
  confirmKnowledgeDraft(id: string, text: string): Promise<ObjectAnnotation> { return invoke("confirm_knowledge_draft", { id, text }); }
  cancelKnowledgeDraft(id: string): Promise<void> { return invoke("cancel_knowledge_draft", { id }); }
  prepareDiscovery(input: import("./discovery-types").DiscoveryInput): Promise<import("./discovery-types").DiscoveryPreview> {
    return invoke("prepare_discovery", { input });
  }
  runDiscovery(requestId: string): Promise<import("./discovery-types").DiscoveryResult> {
    return invoke("run_discovery", { requestId });
  }
  cancelDiscovery(requestId: string): Promise<void> {
    return invoke("cancel_discovery", { requestId });
  }
  prepareTableExplanation(input: import("./table-ai-types").TableAiInput): Promise<import("./table-ai-types").TableAiPreview> {
    return invoke("prepare_table_explanation", { input });
  }

  runTableExplanation(requestId: string): Promise<import("./table-ai-types").TableAiResult> {
    return invoke("run_table_explanation", { requestId });
  }

  cancelTableExplanation(requestId: string): Promise<void> {
    return invoke("cancel_table_explanation", { requestId });
  }

  saveSchemaReport(input: SchemaReportExportInput): Promise<FileExportReceipt> {
    return invoke("save_schema_report", { input });
  }
  saveDiagramExport(input: DiagramExportInput): Promise<DiagramExportReceipt> {
    if (input.data instanceof Uint8Array) return invoke("save_diagram_export_binary", input.data, { headers: {
      "x-nodal-file-name": input.fileName, "x-nodal-format": input.format,
    } });
    return invoke("save_diagram_export", { input });
  }
  getRuntimeInfo(): Promise<RuntimeInfo> {
    return invoke<RuntimeInfo>("get_runtime_info");
  }

  getDiagnosticInfo(): Promise<import("./settings-types").DiagnosticInfo> {
    return invoke<import("./settings-types").DiagnosticInfo>("get_diagnostic_info");
  }

  revealAppDirectory(kind: "data" | "logs"): Promise<void> {
    return invoke<void>("reveal_app_directory", { input: { kind } });
  }

  pickWorkspacePath(kind: WorkspacePathKind): Promise<string | null> { return invoke("pick_workspace_path", { kind }); }
  exportConnectionSync(folder: string, passphrase: string): Promise<ConnectionSyncExportReceipt> {
    return invoke("export_connection_sync", { folder, passphrase });
  }
  previewConnectionSync(path: string, passphrase: string): Promise<ConnectionSyncPreview> {
    return invoke("preview_connection_sync", { path, passphrase });
  }
  importConnectionSync(path: string, passphrase: string, token: string): Promise<DataSourceProfile[]> {
    return invoke("import_connection_sync", { path, passphrase, token });
  }
  inspectConnectionFolder(folder: string): Promise<{ libraries: string[]; legacyLibraries?: string[] }> {
    return invoke("inspect_connection_folder", { folder });
  }
  previewConnectionFolderSetup(input: ConnectionFolderSetup): Promise<ConnectionFolderPreview> {
    return invoke("preview_connection_folder_setup", { input });
  }
  enableConnectionFolder(input: ConnectionFolderSetup, token: string): Promise<ConnectionFolderStatus> {
    return invoke("enable_connection_folder", { input, token });
  }
  migrateLegacyConnectionFolder(input: LegacyConnectionFolderMigrationInput): Promise<ConnectionFolderStatus> {
    return invoke("migrate_legacy_connection_folder", { input });
  }
  getConnectionFolderStatus(): Promise<ConnectionFolderStatus> {
    return invoke("get_connection_folder_status");
  }
  checkConnectionFolder(): Promise<ConnectionFolderStatus> {
    return invoke("check_connection_folder");
  }
  setConnectionFolderPaused(paused: boolean): Promise<ConnectionFolderStatus> {
    return invoke("set_connection_folder_paused", { paused });
  }
  setConnectionFolderScope(scope: ConnectionSyncScope): Promise<ConnectionFolderStatus> {
    return invoke("set_connection_folder_scope", { scope });
  }
  setConnectionFolderConflictStrategy(strategy: ConnectionSyncConflictStrategy): Promise<ConnectionFolderStatus> {
    return invoke("set_connection_folder_conflict_strategy", { strategy });
  }
  previewConnectionFolderUpdates(): Promise<ConnectionFolderPreview> {
    return invoke("preview_connection_folder_updates");
  }
  applyConnectionFolderUpdates(token: string): Promise<ConnectionFolderStatus> {
    return invoke("apply_connection_folder_updates", { token });
  }
  listSyncPendingReviews(): Promise<PendingSyncReviewItem[]> {
    return invoke("list_sync_pending_reviews");
  }
  resolveSyncPendingReviews(resolutions: SyncReviewResolution[]): Promise<ConnectionFolderStatus> {
    return invoke("resolve_sync_pending_reviews", { resolutions });
  }
  disconnectConnectionFolder(): Promise<ConnectionFolderStatus> {
    return invoke("disconnect_connection_folder");
  }
  changeSyncPassphrase(currentPassphrase: string, newPassphrase: string): Promise<ConnectionFolderStatus> {
    return invoke("change_sync_passphrase", { currentPassphrase, newPassphrase });
  }
  rotateSyncLibraryKey(passphrase: string): Promise<ConnectionFolderStatus> {
    return invoke("rotate_sync_library_key", { passphrase });
  }
  unlockRotatedSyncLibrary(passphrase: string): Promise<ConnectionFolderStatus> {
    return invoke("unlock_rotated_sync_library", { passphrase });
  }
  pickConnectionFile(): Promise<string | null> {
    return invoke<string | null>("pick_connection_file");
  }

  listDataSources(): Promise<DataSourceProfile[]> {
    return invoke<DataSourceProfile[]>("list_data_sources");
  }

  renameDataSource(sourceId: string, displayName: string): Promise<DataSourceProfile> {
    return invoke<DataSourceProfile>("rename_data_source", { input: { sourceId, displayName } });
  }

  duplicateDataSource(sourceId: string): Promise<DataSourceProfile> {
    return invoke<DataSourceProfile>("duplicate_data_source", { input: { sourceId } });
  }

  saveDataSource(input: SaveDataSourceInput): Promise<DataSourceProfile> {
    return invoke<DataSourceProfile>("save_data_source", { input });
  }

  saveAndMapDataSource(input: SaveDataSourceInput, sourceId: string): Promise<{ profile: DataSourceProfile; capture: CaptureSnapshotResult }> {
    return invoke("save_and_map_data_source", { input, sourceId });
  }

  listServerDatabases(sourceId: string): Promise<string[]> {
    return invoke("list_server_databases", { input: { sourceId } });
  }

  createServerDatabase(sourceId: string, database: string, serverUpdatedAt: string): Promise<string> {
    return invoke("create_server_database", { input: { sourceId, database, serverUpdatedAt } });
  }

  openServerDatabase(sourceId: string, database: string, serverUpdatedAt: string, refresh = false): Promise<{ profile: DataSourceProfile; capture: CaptureSnapshotResult }> {
    return invoke("open_server_database", { input: { sourceId, database, serverUpdatedAt, refresh } });
  }

  async testPostgresConnection(input: SaveDataSourceInput, options?: ConnectionTestOptions): Promise<ConnectionTestResult> {
    if (options?.signal?.aborted) throw new DOMException("Connection test cancelled", "AbortError");
    const testId = crypto.randomUUID();
    const onProgress = new Channel<ConnectionTestProgress>();
    let registered = false, cancelling = false, finished = false;
    const cancel = () => {
      // Acknowledge registration first so a fast click cannot race ahead of start.
      if (!registered || cancelling || finished) return;
      cancelling = true;
      void invoke("cancel_connection_test", { testId }).catch(() => { cancelling = false; });
    };
    onProgress.onmessage = (progress) => {
      if (finished) return;
      registered = true;
      if (options?.signal?.aborted) cancel();
      else options?.onProgress?.(progress);
    };
    options?.signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await invoke<ConnectionTestResult>("test_postgres_connection", { input, testId, onProgress });
    } finally {
      finished = true;
      options?.signal?.removeEventListener("abort", cancel);
      onProgress.onmessage = () => {};
    }
  }

  verifyAndRefreshDataSource(input: SaveDataSourceInput): Promise<VerifyAndRefreshDataSourceResult> {
    return invoke<VerifyAndRefreshDataSourceResult>("verify_and_refresh_data_source", { input });
  }

  capturePostgresSnapshot(sourceId: string, trigger: "manual" | "background" = "manual"): Promise<CaptureSnapshotResult> {
    return invoke<CaptureSnapshotResult>("capture_postgres_snapshot", {
      input: { sourceId, trigger },
    });
  }

  listSnapshots(sourceId: string): Promise<SnapshotSummary[]> {
    return invoke<SnapshotSummary[]>("list_snapshots", { input: { sourceId } });
  }

  listRecentSnapshotIds(sourceId: string): Promise<string[]> {
    return invoke<string[]>("list_recent_snapshot_ids", { input: { sourceId } });
  }

  getSnapshot(snapshotId: string): Promise<DatabaseSnapshot> {
    return invoke<DatabaseSnapshot>("get_snapshot", { input: { snapshotId } });
  }

  compareSnapshots(beforeSnapshotId: string, afterSnapshotId: string): Promise<SchemaChangeSet> {
    return invoke<SchemaChangeSet>("compare_snapshots", {
      input: { beforeSnapshotId, afterSnapshotId },
    });
  }

  executeReadonlyQuery(input: ExecuteReadonlyQueryInput, receiveRegistration?: () => void): Promise<QueryExecutionResult> {
    const { projectHandoff, adaptationSnapshotId, ...request } = input;
    let onRegistered: Channel<null> | undefined;
    if (receiveRegistration) {
      onRegistered = new Channel<null>();
      onRegistered.onmessage = receiveRegistration;
    }
    if (onRegistered && input.tableBrowse && !projectHandoff) {
      return invoke<QueryExecutionResult>("execute_table_preview_query", { input: request, onRegistered });
    }
    return invoke<QueryExecutionResult>("execute_readonly_query", { input: request, projectHandoff, adaptationSnapshotId, onRegistered });
  }

  classifySqlStatement(sourceId: string, sql: string): Promise<SqlClassificationReport> {
    return invoke<SqlClassificationReport>("classify_sql_statement", { input: { sourceId, sql } });
  }

  executeWriteSql(input: ExecuteWriteSqlInput, receiveRegistration?: () => void): Promise<WriteSqlExecutionResult> {
    let onRegistered: Channel<null> | undefined;
    if (receiveRegistration) {
      onRegistered = new Channel<null>();
      onRegistered.onmessage = receiveRegistration;
    }
    return invoke<WriteSqlExecutionResult>("execute_write_sql", { input, onRegistered });
  }

  readTableRowCounts(input: import("./table-row-counts").TableRowCountRequest): Promise<import("./table-row-counts").TableRowCount[]> {
    return invoke("read_table_row_counts", { input });
  }

  executeSchemaDdl(input: SchemaDdlInput): Promise<SchemaDdlReceipt> {
    if (input.databaseType === "sqlite") {
      const { sourceId, filePath, sql } = input;
      return invoke("execute_sqlite_ddl", { input: { sourceId, filePath, sql } });
    }
    return invoke("execute_network_ddl", { input });
  }

  executeMySqlEventDdl(input: ExecuteMySqlEventDdlInput): Promise<SchemaDdlReceipt> {
    return invoke("execute_mysql_event_ddl", { input });
  }

  executeViewDdl(input: ExecuteViewDdlInput): Promise<SchemaDdlReceipt> {
    return invoke("execute_view_ddl", { input });
  }

  executeRoutineDdl(input: ExecuteRoutineDdlInput): Promise<SchemaDdlReceipt> {
    return invoke("execute_routine_ddl", { input });
  }

  getMySqlEventSchedulerStatus(sourceId: string): Promise<MySqlEventSchedulerStatus> {
    return invoke("get_mysql_event_scheduler_status", { input: { sourceId } });
  }

  readTableDdl(input: Parameters<NodalStudioPlatform["readTableDdl"]>[0]): Promise<string> {
    return invoke("read_table_ddl", { input });
  }

  loadSqliteTable(input: SqliteTableTarget, options: SqliteTableReadOptions): Promise<SqliteTableData> {
    return invoke("load_sqlite_table", { input, options });
  }

  countSqliteTableRows(input: SqliteTableTarget, filter?: import("./table-data-filter").TableFilter): Promise<string> {
    return invoke("count_sqlite_table_rows", { input, options: { filter } });
  }

  saveSqliteTable(input: SaveSqliteTableInput): Promise<void> {
    return invoke("save_sqlite_table", { input });
  }

  fetchNetworkTableRow(input: FetchNetworkTableRowInput): Promise<NetworkRowData> {
    return invoke<NetworkRowData>("fetch_network_table_row", { input });
  }

  previewNetworkTableChanges(input: NetworkTableChangesInput): Promise<NetworkTableChangesPreview> {
    return invoke<NetworkTableChangesPreview>("preview_network_table_changes", { input });
  }

  async saveNetworkTableChanges(input: NetworkTableChangesInput): Promise<SaveNetworkTableChangesResult> {
    try {
      return await invoke<SaveNetworkTableChangesResult>("save_network_table_changes", { input });
    } catch (error) {
      if (error && typeof error === "object" && "kind" in error && "message" in error && typeof error.message === "string"
        && (error.kind === "failed" || error.kind === "rolledBack" || error.kind === "outcomeUnknown" || error.kind === "partialWritePossible")) {
        throw error;
      }
      // An interrupted IPC response or an older host cannot prove that the write failed.
      throw Object.assign(new Error("Table save outcome unconfirmed."), { kind: "outcomeUnknown" as const }) satisfies NetworkTableSaveError;
    }
  }

  cancelQuery(queryId: string): Promise<boolean> {
    return invoke<boolean>("cancel_query", { input: { queryId } });
  }

  listQueryHistory(sourceId: string, limit = 100): Promise<QueryHistoryEntry[]> {
    return invoke<QueryHistoryEntry[]>("list_query_history", { input: { sourceId, limit } });
  }

  deleteQueryHistory(sourceId: string, historyId: string): Promise<boolean> {
    return invoke<boolean>("delete_query_history", { input: { sourceId, historyId } });
  }

  clearQueryHistory(sourceId: string): Promise<number> {
    return invoke<number>("clear_query_history", { input: { sourceId } });
  }

  getGlobalDatabaseReadOnly(): Promise<GlobalReadOnlyStatus> {
    return invoke<GlobalReadOnlyStatus>("get_global_database_read_only");
  }

  setGlobalDatabaseReadOnly(enabled: boolean, durationMinutes?: number): Promise<GlobalReadOnlyStatus> {
    return invoke<GlobalReadOnlyStatus>("set_global_database_read_only", {
      input: {
        enabled,
        ...(durationMinutes !== undefined ? { durationMinutes } : {}),
      },
    });
  }

  listWriteAuditLog(sourceId: string, limit?: number): Promise<WriteAuditLogEntry[]> {
    return invoke<WriteAuditLogEntry[]>("list_write_audit_log", { input: { sourceId, limit } });
  }

  clearWriteAuditLog(sourceId: string): Promise<number> {
    return invoke<number>("clear_write_audit_log", { input: { sourceId } });
  }

  getSemantics(sourceId: string): Promise<SemanticBundle> {
    return invoke<SemanticBundle>("get_semantics", { input: { sourceId } });
  }

  listLogicalRelationships(sourceId: string): Promise<LogicalRelationship[]> {
    return invoke<LogicalRelationship[]>("list_logical_relationships", { input: { sourceId } });
  }

  validateLogicalRelationship(input: {
    sourceId: string;
    source: RelationshipEndpoint;
    target: RelationshipEndpoint;
    relationshipId?: string;
  }): Promise<RelationshipValidation> {
    return invoke<RelationshipValidation>("validate_logical_relationship", { input });
  }

  createLogicalRelationship(input: SaveLogicalRelationshipInput, snapshotId: string): Promise<LogicalRelationship> {
    return invoke<LogicalRelationship>("create_logical_relationship", { input: { ...input, snapshotId } });
  }

  updateLogicalRelationship(input: SaveLogicalRelationshipInput, snapshotId: string): Promise<LogicalRelationship> {
    return invoke<LogicalRelationship>("update_logical_relationship", { input: { ...input, snapshotId } });
  }

  deleteLogicalRelationship(sourceId: string, relationshipId: string, snapshotId: string, expectedVersion: number): Promise<boolean> {
    return invoke<boolean>("delete_logical_relationship", { input: { sourceId, relationshipId, snapshotId, expectedVersion } });
  }

  ignoreRelationshipInference(sourceId: string, relationshipKey: string, snapshotId: string): Promise<IgnoredRelationshipInference> {
    return invoke<IgnoredRelationshipInference>("ignore_relationship_inference", { input: { sourceId, relationshipKey, snapshotId } });
  }

  listIgnoredRelationshipInferences(sourceId: string): Promise<IgnoredRelationshipInference[]> {
    return invoke<IgnoredRelationshipInference[]>("list_ignored_relationship_inferences", { input: { sourceId } });
  }

  restoreRelationshipInference(sourceId: string, relationshipKey: string, snapshotId: string): Promise<boolean> {
    return invoke<boolean>("restore_relationship_inference", { input: { sourceId, relationshipKey, snapshotId } });
  }

  saveAnnotation(input: SaveAnnotationInput): Promise<ObjectAnnotation> {
    return invoke<ObjectAnnotation>("save_annotation", { input });
  }

  saveDomainGroup(input: SaveDomainGroupInput): Promise<DomainGroup> {
    return invoke<DomainGroup>("save_domain_group", { input });
  }

  saveView(input: SaveViewInput): Promise<SavedView> {
    return invoke<SavedView>("save_view", { input });
  }

  deleteView(sourceId: string, viewId: string, snapshotId: string): Promise<boolean> {
    return invoke<boolean>("delete_view", { input: { sourceId, viewId, snapshotId } });
  }

  saveLayout(
    sourceId: string,
    viewId: string | null,
    positions: Record<string, import("./types").CanvasNodeLayout>,
    viewport?: import("./types").CanvasLayout["viewport"],
    snapshotId?: string,
  ): Promise<void> {
    return invoke<void>("save_layout", { input: { sourceId, viewId, positions, viewport, snapshotId } });
  }

  explainSchema(input: ExplainSchemaInput): Promise<AiExplanation> {
    return invoke<AiExplanation>("explain_schema", { input });
  }

  testAiProvider(sourceId: string): Promise<import("./settings-types").AiProviderTestResult> {
    return invoke<import("./settings-types").AiProviderTestResult>("test_ai_provider", { input: { sourceId } });
  }

  loadSharedBundle(): Promise<CloudViewBundle | null> {
    return Promise.resolve(null);
  }

  syncProject(input: SyncProjectInput, resolution?: CloudResolution): Promise<SyncProjectOutcome> {
    return invoke<SyncProjectOutcome>("sync_project", { input, resolution: resolution ?? null });
  }

  compareEnvironmentSnapshots(
    fromSnapshotId: string,
    fromEnvironment: string,
    toSnapshotId: string,
    toEnvironment: string,
  ): Promise<DriftReport> {
    return invoke<DriftReport>("compare_environment_snapshots", {
      input: { fromSnapshotId, fromEnvironment, toSnapshotId, toEnvironment },
    });
  }

  saveChangeProvenance(
    input: Omit<ChangeProvenance, "recordedAt">,
  ): Promise<ChangeProvenance> {
    return invoke<ChangeProvenance>("save_change_provenance", { input });
  }

  saveCodeLineage(sourceId: string, links: CodeLineageLink[]): Promise<void> {
    return invoke<void>("save_code_lineage", { input: { sourceId, links } });
  }

  exportGitWorkspace(
    sourceId: string,
    repositoryPath: string,
  ): Promise<ExportGitWorkspaceResult> {
    return invoke<ExportGitWorkspaceResult>("export_git_workspace", {
      input: { sourceId, repositoryPath },
    });
  }

  previewGitExport(sourceId: string, repositoryPath: string): Promise<import("./settings-types").GitExportPreview> {
    return invoke<import("./settings-types").GitExportPreview>("preview_git_export", {
      input: { sourceId, repositoryPath },
    });
  }

  previewGitImport(sourceId: string, repositoryPath: string): Promise<import("./settings-types").GitImportPreview> {
    return invoke<import("./settings-types").GitImportPreview>("preview_git_import", {
      input: { sourceId, repositoryPath },
    });
  }

  importGitWorkspace(
    sourceId: string,
    repositoryPath: string,
  ): Promise<ImportGitWorkspaceResult> {
    return invoke<ImportGitWorkspaceResult>("import_git_workspace", {
      input: { sourceId, repositoryPath },
    });
  }

  getSettings(sourceId?: string): Promise<EffectiveSettings> {
    return invoke<EffectiveSettings>("get_settings", { input: { sourceId: sourceId ?? null } });
  }

  updateAppSettings(settings: AppSettings): Promise<EffectiveSettings> {
    return invoke<EffectiveSettings>("update_app_settings", { settings });
  }

  updateDataSourceSettings(settings: DataSourceSettings): Promise<EffectiveSettings> {
    return invoke<EffectiveSettings>("update_data_source_settings", { settings });
  }

  resetAppSettings(): Promise<EffectiveSettings> {
    return invoke<EffectiveSettings>("reset_app_settings");
  }

  resetDataSourceSettings(sourceId: string): Promise<EffectiveSettings> {
    return invoke<EffectiveSettings>("reset_data_source_settings", { input: { sourceId } });
  }

  updateOrganizationPolicy(policy: OrganizationPolicy): Promise<EffectiveSettings> {
    return invoke<EffectiveSettings>("update_organization_policy", { policy });
  }

  refreshOrganizationPolicy(sourceId: string): Promise<EffectiveSettings> {
    return invoke<EffectiveSettings>("refresh_organization_policy", { input: { sourceId } });
  }

  updateProjectSettings(settings: ProjectSettings): Promise<EffectiveSettings> {
    return invoke<EffectiveSettings>("update_project_settings", { settings });
  }

  getStorageUsage(): Promise<StorageUsage> {
    return invoke<StorageUsage>("get_storage_usage");
  }

  clearLayouts(sourceId?: string): Promise<number> {
    return invoke<number>("clear_layouts", { input: { sourceId: sourceId ?? null } });
  }

  clearRegenerableCache(): Promise<number> {
    return invoke<number>("clear_regenerable_cache");
  }

  saveAiCredential(sourceId: string, secret: string): Promise<void> {
    return invoke<void>("save_ai_credential", { input: { sourceId, secret } });
  }

  saveCloudCredential(sourceId: string, secret: string): Promise<void> {
    return invoke<void>("save_cloud_credential", { input: { sourceId, secret } });
  }

  clearCredentials(sourceId: string, kinds: { database: boolean; ai: boolean; cloud: boolean }): Promise<void> {
    return invoke<void>("clear_credentials", { input: { sourceId, ...kinds } });
  }

  getSecurityStatus(sourceId?: string): Promise<SecurityStatus> {
    return invoke<SecurityStatus>("get_security_status", { input: { sourceId: sourceId ?? null } });
  }

  checkMergeDriver(sourceId: string, repositoryPath: string): Promise<MergeDriverStatus> {
    return invoke<MergeDriverStatus>("check_merge_driver", { input: { sourceId, repositoryPath } });
  }

  readGitConflictReport(repositoryPath: string, reportPath: string): Promise<string> {
    return invoke<string>("read_git_conflict_report", { input: { repositoryPath, reportPath } });
  }

  deleteGitConflictReport(repositoryPath: string, reportPath: string): Promise<void> {
    return invoke<void>("delete_git_conflict_report", { input: { repositoryPath, reportPath } });
  }

  exportSettingsFile(path: string): Promise<SettingsFileReceipt> {
    return invoke<SettingsFileReceipt>("export_settings_file", { input: { path } });
  }

  previewSettingsFile(path: string): Promise<import("./settings-types").SettingsFilePreview> {
    return invoke<import("./settings-types").SettingsFilePreview>("preview_settings_file", { input: { path } });
  }

  importSettingsFile(path: string): Promise<SettingsFileReceipt> {
    return invoke<SettingsFileReceipt>("import_settings_file", { input: { path } });
  }

  exportPortableBackup(sourceId: string, path: string): Promise<BackupReceipt> {
    return invoke<BackupReceipt>("export_portable_backup", { input: { sourceId, path } });
  }

  previewPortableBackup(path: string): Promise<import("./settings-types").BackupPreview> {
    return invoke<import("./settings-types").BackupPreview>("preview_portable_backup", { input: { sourceId: null, path } });
  }

  importPortableBackup(path: string): Promise<BackupReceipt> {
    return invoke<BackupReceipt>("import_portable_backup", { input: { sourceId: null, path } });
  }

  openAppStore(): Promise<void> { return invoke("open_app_store"); }
  getPurchaseStatus(): Promise<import("./purchase-types").PurchaseStatus> { return invoke("get_purchase_status"); }
  restoreAppPurchase(): Promise<import("./purchase-types").PurchaseStatus> { return invoke("restore_app_purchase"); }
  getUpdateStatus(): Promise<import("./settings-types").UpdateStatus> { return invoke("get_update_status"); }
  prepareUpgradeCelebration(avatarIds: readonly string[]): Promise<import("./settings-types").UpgradeCelebration | null> {
    return invoke("prepare_upgrade_celebration", { avatarIds });
  }
  claimUpgradeCelebration(celebration: import("./settings-types").UpgradeCelebration): Promise<boolean> {
    return invoke("claim_upgrade_celebration", { ...celebration });
  }
  openUpdateReleases(): Promise<void> { return invoke("open_update_releases"); }
  downloadUpdate(): Promise<void> { return invoke("download_update"); }
  cancelUpdateDownload(): Promise<void> { return invoke("cancel_update_download"); }
  installUpdate(): Promise<void> { return invoke("install_update"); }

  checkForUpdates(): Promise<UpdateCheckResult> {
    return invoke<UpdateCheckResult>("check_for_updates");
  }

  deleteSourceData(sourceId: string, options: DeleteSourceDataOptions): Promise<number> {
    return invoke<number>("delete_source_data", {
      input: {
        sourceId,
        selection: {
          connection: options.deleteConnection,
          history: options.deleteHistory,
          semantics: options.deleteSemantics,
        },
        removeDatabaseCredential: options.removeDatabaseCredential,
      },
    });
  }

  previewSourceDataDeletion(sourceId: string): Promise<import("./settings-types").SourceDataImpact> {
    return invoke<import("./settings-types").SourceDataImpact>("preview_source_data_deletion", { input: { sourceId } });
  }

  generateEventTriggerScript(sourceId: string): Promise<string> {
    return invoke<string>("generate_event_trigger_script", { input: { sourceId } });
  }

  listSyncDiagnostics(sourceId: string): Promise<SyncDiagnostic[]> {
    return invoke<SyncDiagnostic[]>("list_sync_diagnostics", { input: { sourceId } });
  }

  listCloudAudit(sourceId: string): Promise<import("./settings-types").CloudAuditEntry[]> {
    return invoke<import("./settings-types").CloudAuditEntry[]>("list_cloud_audit", { input: { sourceId } });
  }

  listExternalAccess(): Promise<import("./settings-types").ExternalAccessRecord[]> {
    return invoke<import("./settings-types").ExternalAccessRecord[]>("list_external_access");
  }

  bootstrapCloudAccount(sourceId: string, email: string, displayName: string, teamName: string, bootstrapSecret: string): Promise<import("./settings-types").CloudAccountResult> {
    return invoke<import("./settings-types").CloudAccountResult>("bootstrap_cloud_account", { input: { sourceId, email, displayName, teamName, bootstrapSecret } });
  }

  refreshCloudSession(sourceId: string): Promise<import("./settings-types").CloudAccountResult> {
    return invoke<import("./settings-types").CloudAccountResult>("refresh_cloud_session", { input: { sourceId } });
  }

  createCloudProject(sourceId: string, name: string): Promise<string> {
    return invoke<string>("create_cloud_project", { input: { sourceId, name } });
  }

  listCloudShares(sourceId: string): Promise<import("./settings-types").CloudShareSummary[]> {
    return invoke("list_cloud_shares", { input: { sourceId } });
  }

  createCloudShare(sourceId: string, expiresAt?: string): Promise<import("./settings-types").CloudShareRecord> {
    return invoke("create_cloud_share", { input: { sourceId, expiresAt: expiresAt ?? null } });
  }

  revokeCloudShare(sourceId: string, shareId: string): Promise<void> {
    return invoke("revoke_cloud_share", { input: { sourceId, shareId, expiresAt: null } });
  }

  rotateCloudShare(sourceId: string, shareId: string, expiresAt?: string): Promise<import("./settings-types").CloudShareRecord> {
    return invoke("rotate_cloud_share", { input: { sourceId, shareId, expiresAt: expiresAt ?? null } });
  }

  async factoryReset(confirmation: string): Promise<FactoryResetReceipt> {
    const receipt = await invoke<FactoryResetReceipt>("factory_reset", { input: { confirmation } });
    try {
      discardLegacyAgentSnapshot();
    } catch {
      // A WebView storage failure must not hide a committed reset from the UI.
      return { ...receipt, cacheCleanupFailed: true };
    }
    return receipt;
  }
}
