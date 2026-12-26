import { isTauri } from "@tauri-apps/api/core";
import { TauriPlatform } from "./tauri-platform";
import type { NodalStudioPlatform } from "./types";
import { WebPlatform } from "./web-platform";

let platform: NodalStudioPlatform | undefined;

export function getPlatform(): NodalStudioPlatform {
  platform ??= isTauri() ? new TauriPlatform() : new WebPlatform();
  return platform;
}

export type {
  FileExportReceipt,
  SchemaReportExportInput,
  DiagramExportInput,
  DiagramExportReceipt,
  AiExplanation,
  CloudViewBundle,
  ChangeProvenance,
  CodeLineageLink,
  CaptureSnapshotResult,
  DataSourceProfile,
  ConnectionEnvironment,
  ConnectionSecurity,
  CustomTypeDefinition,
  DatabaseInfo,
  DatabaseType,
  ExtensionDefinition,
  SequenceDefinition,
  ConnectionTestResult,
  ConnectionTestProgress,
  ConnectionTestOptions,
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
  ClassifiedSqlStatement,
  NetworkCellValue,
  NetworkColumnMeta,
  NetworkExpectedField,
  NetworkFieldUpdate,
  NetworkInsertField,
  NetworkKeyPredicate,
  NetworkRowData,
  NetworkTableChangesInput,
  NetworkTableChangesPreview,
  NetworkTableRowChange,
  SaveNetworkTableChangesResult,
  SqlClassificationReport,
  SqlRiskLevel,
  SqlRiskReasonCode,
  SqlStatementCategory,
  WriteSqlExecutionResult,
  WriteSqlStatementResult,
  MySqlEventAction,
  MySqlEventIntervalOffset,
  MySqlEventMetadata,
  MySqlEventOnCompletion,
  MySqlEventScheduleSpec,
  MySqlEventScheduleType,
  MySqlEventSchedulerStatus,
  MySqlEventSpec,
  MySqlEventStatus,
  MySqlEventTargetStatus,
  MySqlViewAlgorithm,
  RoutineDdlAction,
  RoutineKind,
  RoutineMetadata,
  SqlSecurityType,
  ViewCheckOption,
  ViewDdlAction,
  ViewMetadata,
  ViewSpec,
  ExportGitWorkspaceResult,
  ImportGitWorkspaceResult,
  IgnoredRelationshipInference,
  LogicalRelationship,
  LogicalRelationshipOrigin,
  LogicalRelationshipStatus,
  ObjectAnnotation,
  ObjectKey,
  QueryCell,
  QueryColumn,
  QueryErrorKind,
  QueryExecutionResult,
  QueryHistoryEntry,
  GlobalReadOnlyStatus,
  WriteAuditLogEntry,
  WriteAuditOperationKind,
  WriteAuditRiskLevel,
  WriteAuditStatus,
  RuntimeInfo,
  RelationshipCardinality,
  RelationshipEndpoint,
  RelationshipValidation,
  SchemaChangeSet,
  SchemaOperation,
  SemanticBundle,
  SavedView,
  SaveAnnotationInput,
  SaveLogicalRelationshipInput,
  SaveDataSourceInput,
  SaveDomainGroupInput,
  SaveViewInput,
  NodalStudioPlatform,
  SslMode,
  SnapshotSummary,
  SyncProjectInput,
  SyncProjectResult,
  TableDefinition,
  VerifyAndRefreshDataSourceResult,
} from "./types";
export type * from "./settings-types";
export type * from "./external-mcp";
export type * from "./table-ai-types";
export type * from "./discovery-types";
export { DEFAULT_EXTERNAL_MCP_PORT, defaultAppSettings, defaultDataSourceSettings, defaultEffectiveSettings, defaultProjectSettings } from "./settings-defaults";

export type * from "./knowledge-types";
export type * from "./code-review";
export type * from "./code-graph";
export { canonicalTableKey } from "./code-graph";
export type * from "./terminal";
export type * from "./ops";
