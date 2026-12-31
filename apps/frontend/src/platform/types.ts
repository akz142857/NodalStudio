import type { CodeQueryHandoff, CodeViewPlatform } from "./code-view";
export interface DiagramExportInput {
  fileName: string;
  format: "svg" | "png";
  data: Uint8Array | number[];
}

export interface FileExportReceipt {
  path: string | null;
}

export type DiagramExportReceipt = FileExportReceipt;

export interface SchemaReportExportInput {
  fileName: string;
  html: string;
}

export interface RuntimeInfo {
  localEslint?: boolean;
  codeExtensions?: "disabled" | "syntax" | "full";
  codeFinderActions?: boolean;
  codeFinderReveal?: boolean;
  terminalAvailable?: boolean;
  terminalProjectCwd?: boolean;
  readonly externalMcpAvailable?: boolean;
  githubGhCliAvailable?: boolean;
  gitNetworkCliAvailable?: boolean;
  opsSsh?: "full" | "sandboxed";
  distribution?: "community" | "macAppStore";
  kind: "desktop" | "web";
  label: string;
  version: string;
}

export type DatabaseType = "postgreSql" | "mySql" | "sqlite";

export interface DatabaseInfo {
  name: string;
  databaseType: "postgreSql" | "mySql" | "sqlite";
  version: string;
}

export interface ConnectionTestProgress {
  phase: "file" | "configuration" | "ssh" | "handshake" | "metadata" | "tls";
  sshConnected: boolean;
}
export interface ConnectionTestOptions {
  signal?: AbortSignal;
  onProgress?: (progress: ConnectionTestProgress) => void;
}

export interface ConnectionTestResult {
  database: DatabaseInfo;
  sslActive: boolean | null;
  serverReadOnly: boolean | null;
}

export interface ObjectKey {
  kind: string;
  schema: string;
  name: string;
}

export interface ColumnDefinition {
  name: string;
  ordinalPosition: number;
  formattedType: string;
  typeSchema: string;
  typeName: string;
  nullable: boolean;
  defaultValue: string | null;
  identity: "always" | "byDefault" | null;
  generated: boolean;
  comment: string | null;
}

export interface ForeignKeyDefinition {
  name: string;
  columns: string[];
  referencedSchema: string;
  referencedTable: string;
  referencedColumns: string[];
  onUpdate: string;
  onDelete: string;
  matchType: string;
  deferrable: boolean;
  initiallyDeferred: boolean;
}

export interface IndexDefinition {
  definition?: string | null;
  name: string;
  method: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  predicate: string | null;
}

export interface ConstraintDefinition {
  name: string;
  constraintType: "check" | "unique" | "exclusion";
  definition: string;
}

export type MySqlEventStatus = "ENABLED" | "DISABLED" | "SLAVESIDE_DISABLED";
export type MySqlEventOnCompletion = "PRESERVE" | "NOT PRESERVE";
export type MySqlEventScheduleType = "ONE TIME" | "RECURRING";
export type MySqlEventTargetStatus = "ENABLE" | "DISABLE" | "DISABLE ON SLAVE";

export interface MySqlEventMetadata {
  definer: string;
  status: MySqlEventStatus;
  onCompletion: MySqlEventOnCompletion;
  scheduleType: MySqlEventScheduleType;
  executeAt?: string | null;
  intervalValue?: string | null;
  intervalField?: string | null;
  starts?: string | null;
  ends?: string | null;
  timeZone: string;
  comment: string;
  body?: string | null;
}

export interface MySqlEventIntervalOffset {
  value: string;
  unit: string;
}

export type MySqlEventScheduleSpec =
  | {
      kind: "at";
      timestamp: string;
      interval?: MySqlEventIntervalOffset | null;
    }
  | {
      kind: "every";
      intervalValue: string;
      intervalField: string;
      starts?: string | null;
      startsInterval?: MySqlEventIntervalOffset | null;
      ends?: string | null;
      endsInterval?: MySqlEventIntervalOffset | null;
    };

export interface MySqlEventSpec {
  schema: string;
  name: string;
  definer?: string | null;
  schedule: MySqlEventScheduleSpec;
  onCompletion: MySqlEventOnCompletion;
  status: MySqlEventTargetStatus;
  comment?: string | null;
  body: string;
  timeZone?: string | null;
}

export type MySqlEventAction =
  | { kind: "create"; spec: MySqlEventSpec }
  | { kind: "alter"; spec: MySqlEventSpec }
  | { kind: "setStatus"; schema: string; name: string; status: MySqlEventTargetStatus }
  | { kind: "drop"; schema: string; name: string };

export interface ExecuteMySqlEventDdlInput {
  sourceId: string;
  databaseType: "mySql";
  host: string;
  port: number;
  database: string;
  username: string;
  profileUpdatedAt: string;
  action: MySqlEventAction;
}

export interface MySqlEventSchedulerStatus {
  status: string;
}

export type MySqlViewAlgorithm = "UNDEFINED" | "MERGE" | "TEMPTABLE";
export type SqlSecurityType = "DEFINER" | "INVOKER";
export type ViewCheckOption = "NONE" | "CASCADED" | "LOCAL";

export interface ViewMetadata {
  algorithm?: string | null;
  definer?: string | null;
  sqlSecurity?: string | null;
  checkOption?: string | null;
  securityInvoker?: boolean | null;
  securityBarrier?: boolean | null;
}

export interface ViewSpec {
  schema: string;
  name: string;
  selectSql: string;
  materialized?: boolean;
  withData?: boolean;
  algorithm?: MySqlViewAlgorithm | null;
  definer?: string | null;
  sqlSecurity?: SqlSecurityType | null;
  checkOption?: ViewCheckOption | null;
  securityInvoker?: boolean | null;
  securityBarrier?: boolean | null;
  comment?: string | null;
}

export type ViewDdlAction =
  | { kind: "create"; spec: ViewSpec }
  | { kind: "replace"; spec: ViewSpec }
  | { kind: "refreshMaterialized"; schema: string; name: string; concurrently?: boolean }
  | { kind: "drop"; schema: string; name: string; materialized?: boolean; cascade?: boolean };

export interface ExecuteViewDdlInput {
  sourceId: string;
  databaseType: "postgreSql" | "mySql" | "sqlite";
  sqliteFilePath?: string;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  profileUpdatedAt?: string;
  action: ViewDdlAction;
}

export type RoutineKind = "function" | "procedure";

export interface RoutineMetadata {
  securityType?: string | null;
  deterministic?: boolean | null;
  sqlDataAccess?: string | null;
  comment?: string | null;
}

export type RoutineDdlAction =
  | { kind: "create"; routineKind: RoutineKind; schema: string; name: string; ddlSql: string }
  | { kind: "replace"; routineKind: RoutineKind; schema: string; name: string; existingSignature?: string | null; ddlSql: string }
  | { kind: "alterCharacteristics"; routineKind: RoutineKind; schema: string; name: string; sqlSecurity?: SqlSecurityType | null; sqlDataAccess?: string | null; comment?: string | null }
  | { kind: "drop"; routineKind: RoutineKind; schema: string; name: string; signature?: string | null; identityArguments?: string | null; cascade?: boolean };

export interface ExecuteRoutineDdlInput {
  sourceId: string;
  databaseType: "postgreSql" | "mySql";
  host: string;
  port: number;
  database: string;
  username: string;
  profileUpdatedAt: string;
  action: RoutineDdlAction;
}

export interface ProgramDefinition {
  key: ObjectKey;
  definition: string | null;
  arguments: string;
  language: string;
  resultType: string | null;
  owner: string;
  table: ObjectKey | null;
  enabled: string | null;
  eventMeta?: MySqlEventMetadata;
  routineMeta?: RoutineMetadata;
}
export interface ObjectDependency { source: ObjectKey; target: ObjectKey }

export interface ViewDefinition {
  indexes?: IndexDefinition[];
  key: { kind: "view"; schema: string; name: string };
  definition: string;
  materialized: boolean;
  comment: string | null;
  viewMeta?: ViewMetadata;
}

export interface EnumDefinition {
  key: { kind: "enum"; schema: string; name: string };
  values: string[];
}

export interface TableDefinition {
  includesInheritedRows?: boolean;
  sqlite?: { definition: string; strict: boolean; withoutRowid: boolean; virtualTable: boolean; columnsUnavailable?: boolean; columns?: Record<string, { hidden: number; affinity: string; generationExpression: string | null; generationMode: string | null }>; diagnostics: string[] };
  key: {
    kind: "table";
    schema: string;
    name: string;
  };
  tableKind: "ordinary" | "partitioned" | "foreign";
  columns: ColumnDefinition[];
  primaryKey: { name: string; columns: string[] } | null;
  foreignKeys: ForeignKeyDefinition[];
  indexes: IndexDefinition[];
  constraints: ConstraintDefinition[];
  comment: string | null;
}

export interface SequenceDefinition {
  key: ObjectKey;
  dataType: string;
  startValue: string | number;
  minValue: string | number;
  maxValue: string | number;
  incrementBy: string | number;
  cycle: boolean;
  cacheSize: string | number;
  ownedBy?: string | null;
  owner?: string | null;
  comment?: string | null;
}

export interface CustomTypeDefinition {
  key: ObjectKey;
  typeKind: string;
  definition?: string | null;
  owner?: string | null;
  comment?: string | null;
}

export interface ExtensionDefinition {
  key: ObjectKey;
  version: string;
  relocatable: boolean;
  installedSchema?: string | null;
  comment?: string | null;
}

export interface SchemaDefinition {
  name: string;
  tables: TableDefinition[];
  views: ViewDefinition[];
  enums: EnumDefinition[];
  programs?: ProgramDefinition[];
  dependencies?: ObjectDependency[];
  sequences?: SequenceDefinition[];
  customTypes?: CustomTypeDefinition[];
  extensions?: ExtensionDefinition[];
}

export interface DatabaseSnapshot {
  id: string;
  sourceId: string;
  capturedAt: string;
  fingerprint: string;
  database: DatabaseInfo;
  schemas: SchemaDefinition[];
}

export type SslMode = "disable" | "prefer" | "require" | "verifyCa" | "verifyFull";

export type ConnectionEnvironment = "production" | "staging" | "development";

export interface ConnectionSecurity {
  tls: { caCertificate?: string | null; clientCertificate?: string | null; clientKey?: string | null };
  ssh?: { host: string; port: number; username: string; authentication: "agent" | "privateKey" | "password"; privateKey?: string | null; knownHosts?: string | null } | null;
}

export interface SqliteFile { path: string; accessDirectory?: string | null }

export interface SaveDataSourceInput {
  sqlite?: SqliteFile | null;
  id?: string;
  displayName: string;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  sshPassword?: string;
  sshKeyPassphrase?: string;
  databaseType: "postgreSql" | "mySql" | "sqlite";
  sslMode: SslMode;
  security?: ConnectionSecurity;
  environment?: ConnectionEnvironment;
  readOnlyLock?: boolean;
}

export interface DataSourceProfile {
  sqlite?: SqliteFile | null;
  connectionSync?: { originId: string; pending: boolean };
  serverSourceId?: string;
  id: string;
  displayName: string;
  host: string;
  port: number;
  database: string;
  username: string;
  databaseType: "postgreSql" | "mySql" | "sqlite";
  sslMode: SslMode;
  security?: ConnectionSecurity;
  environment?: ConnectionEnvironment;
  readOnlyLock?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type WorkspacePathKind = "openSettings" | "saveSettings" | "openBackup" | "saveBackup" | "repository" |
  "openSqlite" | "sqliteDirectory" | "connectionSyncFolder" | "openConnectionSync" | "terminalFolder" | "terminalHomeFolder";

export type PortableConnection = Pick<DataSourceProfile, "displayName" | "databaseType" | "database" | "host" | "port" | "username" | "sslMode"> & {
  ssh: Pick<NonNullable<ConnectionSecurity["ssh"]>, "host" | "port" | "username" | "authentication"> | null;
};

export type ConnectionSyncExtraKind = "sshHost" | "modelView" | "modelRelationship" | "workspaceRecord";

export interface ConnectionSyncExtraRow {
  kind: ConnectionSyncExtraKind;
  title: string;
  detail: string;
  action: "add" | "update" | "unchanged" | "conflict";
}

export type ConnectionSyncConflictStrategy = "keepBoth" | "keepLocal" | "keepRemote";

export interface ConnectionSyncScope {
  connections: boolean;
  sshHosts: boolean;
  modelViews: boolean;
  modelRelationships: boolean;
  workspaceRecords?: boolean;
  globalNote?: boolean;
}

export interface ConnectionSyncLocalCounts {
  connections: number;
  sshHosts: number;
  modelViews: number;
  modelRelationships: number;
  workspaceRecords?: number;
}

export interface ConnectionSyncPreview {
  token: string;
  rows: { connection: PortableConnection; action: "add" | "update" | "unchanged" | "conflict"; existing: PortableConnection | null }[];
  extraRows?: ConnectionSyncExtraRow[];
}

export interface ConnectionSyncExportReceipt {
  fileName: string;
  count: number;
  skipped: number;
}

export type ConnectionFolderProvider = "iCloud" | "googleDrive";

export interface ConnectionFolderSetup {
  folder: string;
  provider: ConnectionFolderProvider;
  library: string | null;
  passphrase: string;
  scope?: ConnectionSyncScope;
  conflictStrategy?: ConnectionSyncConflictStrategy;
}

export interface ConnectionFolderPreview extends ConnectionSyncPreview {
  outgoing: number;
  createsLibrary: boolean;
  deferredIncoming: boolean;
}

export type SyncEntityKind =
  | "connection"
  | "sshTag"
  | "sshHost"
  | "modelView"
  | "modelRelationship"
  | "workspaceRecord";

export type SyncReviewReason = "conflict" | "securityBoundary";

export type SyncReviewDecision = "keepLocal" | "keepRemote" | "keepBoth";

export type SyncSecurityWarning =
  | "connectionEndpointChanged"
  | "connectionTlsDowngraded"
  | "connectionSshChanged"
  | "sshHostEndpointChanged"
  | "sshProxyOrTunnelsChanged"
  | "sshAutoConnectRequested"
  | "agentEndpointHostChanged"
  | "agentProviderChanged";

export interface SyncFieldDiff {
  field: string;
  base?: unknown;
  local?: unknown;
  remote?: unknown;
}

export interface PendingSyncReviewItem {
  reviewId: string;
  entityKind: SyncEntityKind;
  entityId: string;
  title: string;
  detail: string;
  reason: SyncReviewReason;
  warnings: SyncSecurityWarning[];
  assessment?: { clearSshCredentials: boolean; disableSshAutoConnect: boolean };
  remoteDeviceName: string;
  remoteHlc: { wallMs: number; logical: number; deviceId: string };
  remoteRevId: string;
  localDeleted: boolean;
  remoteDeleted: boolean;
  diffs: SyncFieldDiff[];
}

export interface SyncReviewResolution {
  reviewId: string;
  decision: SyncReviewDecision;
}

export interface ConnectionFolderStatus {
  folder: string | null;
  provider: ConnectionFolderProvider | null;
  library: string | null;
  paused: boolean;
  queued: number;
  pending: number;
  pendingId: string | null;
  lastWrite: string | null;
  lastCheck: string | null;
  problem: string | null;
  scope?: ConnectionSyncScope;
  conflictStrategy?: ConnectionSyncConflictStrategy;
  localCounts?: ConnectionSyncLocalCounts;
  conflictCount?: number;
  securityCount?: number;
  lastAutoMerged?: number;
  waitingDownloads?: number;
  ignoredCorruptFiles?: number;
  keyEpoch?: number | null;
  deviceName?: string | null;
  legacyUpgradeRequired?: boolean;
  legacyFolder?: string | null;
  legacyLibrary?: string | null;
  legacyProvider?: ConnectionFolderProvider | null;
}

export interface LegacyConnectionFolderMigrationInput {
  passphrase: string;
  folder?: string | null;
  provider?: ConnectionFolderProvider | null;
  library?: string | null;
  newPassphrase?: string | null;
}

export interface CaptureSnapshotResult {
    snapshot: DatabaseSnapshot;
    stored: boolean;
    changeSet: SchemaChangeSet | null;
}

export interface VerifyAndRefreshDataSourceResult {
  profile: DataSourceProfile;
  connection: ConnectionTestResult;
  capture: CaptureSnapshotResult;
}

export interface ObjectAnnotation {
  sourceId: string;
  objectKey: ObjectKey;
  description: string | null;
  tags: string[];
  owner: string | null;
  isCore: boolean;
  updatedAt: string;
}

export interface DomainGroup {
  id: string;
  sourceId: string;
  name: string;
  description: string | null;
  color: string;
  tableKeys: ObjectKey[];
  updatedAt: string;
}

export interface SavedView {
  id: string;
  sourceId: string;
  name: string;
  rootTableKeys: ObjectKey[];
  relationshipDepth: number;
  updatedAt: string;
}

export interface CanvasLayout {
  sourceId: string;
  viewId: string | null;
  positions: Record<string, CanvasNodeLayout>;
  viewport?: { x: number; y: number; zoom: number };
  updatedAt: string;
}

export interface CanvasNodeLayout {
  pinned?: boolean;
  x: number;
  y: number;
  width?: number;
  height?: number;
}

export interface RelationshipEndpoint {
  schema: string;
  table: string;
  columns: string[];
}

export type RelationshipCardinality =
  | "oneToOne"
  | "oneToMany"
  | "manyToOne"
  | "manyToMany"
  | "unspecified";

export type LogicalRelationshipStatus =
  | "active"
  | "disabled"
  | "orphaned"
  | "conflicted"
  | "supersededByPhysical";

export type LogicalRelationshipOrigin = "manual" | "confirmedInference" | "imported";

export interface LogicalRelationship {
  id: string;
  /** Only desktop edit sessions carry the local optimistic concurrency token. */
  editVersion?: number;
  sourceId: string;
  name: string;
  source: RelationshipEndpoint;
  target: RelationshipEndpoint;
  cardinality: RelationshipCardinality;
  status: LogicalRelationshipStatus;
  origin: LogicalRelationshipOrigin;
  note: string | null;
  evidence: string[];
  createdAt: string;
  updatedAt: string;
}

export interface IgnoredRelationshipInference {
  sourceId: string;
  relationshipKey: string;
  ignoredAt: string;
}

export interface SaveLogicalRelationshipInput {
  id?: string;
  expectedVersion?: number;
  sourceId: string;
  name: string;
  source: RelationshipEndpoint;
  target: RelationshipEndpoint;
  cardinality: RelationshipCardinality;
  origin?: LogicalRelationshipOrigin;
  note?: string | null;
  evidence?: string[];
  disabled?: boolean;
  allowTypeMismatch?: boolean;
}

export interface RelationshipValidation {
  messageCodes?: string[];
  valid: boolean;
  compatible: boolean;
  duplicate: boolean;
  physicalExists: boolean;
  suggestedCardinality: RelationshipCardinality;
  status: LogicalRelationshipStatus;
  messages: string[];
}

export interface SemanticBundle {
  knowledge?: import("./knowledge-types").KnowledgeState[];
  annotations: ObjectAnnotation[];
  orphanedAnnotations: ObjectAnnotation[];
  viewLayouts?: CanvasLayout[];
  domainGroups: DomainGroup[];
  savedViews: SavedView[];
  layout: CanvasLayout | null;
  logicalRelationships: LogicalRelationship[];
  ignoredRelationshipInferences: IgnoredRelationshipInference[];
}

export interface AiExplanation {
  provider: string;
  model: string | null;
  generatedAt: string | null;
  title: string;
  explanation: string;
  evidence: string[];
  candidateAnnotation: string | null;
  contextPolicy: {
    relationshipDepth: number;
    credentialsIncluded: boolean;
    rowDataIncluded: boolean;
    completeSchemaIncluded: boolean;
  };
}

export interface ExplainSchemaInput {
  snapshotId: string;
  targetType: "table" | "domain" | "changeSet";
  objectKey?: ObjectKey;
  domainGroup?: DomainGroup;
  changeSet?: SchemaChangeSet;
  question?: string;
  relationshipDepth: number;
  aiEnabled: boolean;
  remoteConsent?: { endpoint: string; model: string; includeComments: boolean };
}

export interface CloudViewBundle {
  projectId: string;
  sourceId: string;
  sourceLabel: string;
  fingerprint: string;
  snapshot: DatabaseSnapshot | null;
  changeSet: SchemaChangeSet | null;
  annotations: ObjectAnnotation[];
  domainGroups: DomainGroup[];
  savedViews: SavedView[];
  layout: CanvasLayout | null;
  logicalRelationships?: LogicalRelationship[];
  baseVersion: number;
}

export interface SyncProjectInput {
  sourceId: string;
  projectId: string;
  apiUrl: string;
  accessToken: string;
  baseVersion: number;
}

export interface SyncProjectResult {
  version: number;
  fingerprint: string;
  deduplicated: boolean;
  uploadedEvents: number;
  skippedChangeSet?: boolean;
}

export interface CloudReview {
  token: string;
  version: number;
  items: Array<{
    key: string;
    kind: "annotation" | "domain";
    label: string;
    local: unknown;
    remote: unknown;
  }>;
}

export interface CloudResolution {
  token: string;
  other: "local" | "remote";
  choices: Record<string, "local" | "remote">;
}

export type SyncProjectOutcome = SyncProjectResult | { review: CloudReview };

export interface ExportGitWorkspaceResult {
  workspacePath: string;
  writtenFiles: number;
  removedStaleFiles: number;
  schemaFingerprint: string;
}

export interface ImportGitWorkspaceResult {
  importedAnnotations: number;
  importedDomainGroups: number;
  importedSavedViews: number;
  importedProvenance: number;
  importedLineageLinks: number;
  importedLogicalRelationships: number;
  fingerprintMatches: boolean;
  workspaceFingerprint: string;
}

export interface DriftReport {
  fromEnvironment: string;
  toEnvironment: string;
  inSync: boolean;
  changeSet: SchemaChangeSet;
}

export interface ChangeProvenance {
  changeSetId: string;
  branch: string | null;
  commitSha: string | null;
  pullRequestUrl: string | null;
  migrationFiles: string[];
  recordedAt: string;
}

export interface CodeLineageLink {
  objectKey: ObjectKey;
  language: string;
  framework: string;
  symbol: string;
  filePath: string;
  line: number | null;
  confidence: "declared" | "convention" | "inferred";
}

export interface SaveAnnotationInput {
  sourceId: string;
  objectKey: ObjectKey;
  description: string | null;
  tags: string[];
  owner: string | null;
  isCore: boolean;
}

export interface SaveDomainGroupInput {
  id?: string;
  sourceId: string;
  name: string;
  description: string | null;
  color: string;
  tableKeys: ObjectKey[];
}

export interface SaveViewInput {
  positions?: Record<string, CanvasNodeLayout>;
  viewport?: CanvasLayout["viewport"];
  snapshotId?: string;
  id?: string;
  sourceId: string;
  name: string;
  rootTableKeys: ObjectKey[];
  relationshipDepth: number;
}

export interface SnapshotSummary {
  id: string;
  sourceId: string;
  capturedAt: string;
  fingerprint: string;
  databaseName: string;
  schemaCount: number;
  tableCount: number;
}

export type OperationType =
  | "addTable"
  | "dropTable"
  | "alterTable"
  | "addColumn"
  | "dropColumn"
  | "renameColumn"
  | "alterColumn"
  | "addPrimaryKey"
  | "dropPrimaryKey"
  | "addForeignKey"
  | "dropForeignKey"
  | "addIndex"
  | "dropIndex"
  | "addConstraint"
  | "dropConstraint"
  | "addView"
  | "dropView"
  | "alterView"
  | "addEnum"
  | "dropEnum"
  | "alterEnum"
  | "addSequence" | "dropSequence" | "alterSequence"
  | "addCustomType" | "dropCustomType" | "alterCustomType"
  | "addExtension" | "dropExtension" | "alterExtension"
  | "addProgram" | "dropProgram" | "alterProgram" | "alterDependencies";

export type RiskLevel = "informational" | "low" | "medium" | "high";

export interface SchemaOperation {
  operationType: OperationType;
  object: {
    kind: string;
    schema: string;
    name: string;
  };
  risk: RiskLevel;
  before: string | null;
  after: string | null;
}

export interface SchemaChangeSet {
  id: string;
  beforeSnapshotId: string;
  afterSnapshotId: string;
  createdAt: string;
  operations: SchemaOperation[];
  riskSummary: Record<RiskLevel, number>;
}

export type QueryErrorKind =
  | "validation"
  | "unsupported"
  | "connection"
  | "timeout"
  | "cancelled"
  | "database"
  | "resultLimit"
  | "unsupportedType"
  | "internal";

export interface ExecuteReadonlyQueryInput {
  adaptationSnapshotId?: string;
  queryId: string;
  sourceId: string;
  sql: string;
  rowLimit: number;
  timeoutMs: number;
  tableBrowse?: boolean;
  projectHandoff?: CodeQueryHandoff;
}

export interface QueryColumn {
  name: string;
  databaseType: string;
}

export type QueryCell =
  | { kind: "null" }
  | { kind: "boolean"; value: boolean }
  | { kind: "number"; value: number }
  | { kind: "text"; value: string; truncated: boolean }
  | { kind: "json"; value: unknown; raw?: string; truncated: boolean }
  | { kind: "binary"; byteLength: number };

export interface QueryExecutionResult {
  queryId: string;
  columns: QueryColumn[];
  rows: QueryCell[][];
  rowCount: number;
  durationMs: number;
  truncated: boolean;
  notices: string[];
}

export interface QueryHistoryEntry {
  id: string;
  sourceId: string;
  executedAt: string;
  sqlText: string;
  durationMs: number;
  rowCount: number;
  status: "succeeded" | "failed" | "cancelled";
  errorKind: QueryErrorKind | null;
}

export type WriteAuditOperationKind =
  | "writeSql"
  | "mysqlEventDdl"
  | "viewDdl"
  | "routineDdl"
  | "networkTableSave"
  | "schemaDdl"
  | "sqliteTableSave"
  | "createDatabase";

export type WriteAuditRiskLevel = "safe" | "medium" | "high";

export type SqlRiskLevel = WriteAuditRiskLevel;

export type SqlStatementCategory =
  | "readOnly"
  | "dmlWithWhere"
  | "dmlWithoutWhere"
  | "insertOrReplace"
  | "ddl"
  | "dropOrTruncate"
  | "procedureCall"
  | "crossDatabaseWrite"
  | "unparsedHighRisk";

export type SqlRiskReasonCode =
  | "readOnly"
  | "dmlWithWhere"
  | "dmlWithoutWhere"
  | "insertOrReplace"
  | "mergeWithDelete"
  | "ddl"
  | "dropOrTruncate"
  | "procedureCall"
  | "crossDatabaseWrite"
  | "explainAnalyze"
  | "mutatingCteOrQuery"
  | "executableComment"
  | "unparsedHighRisk"
  | "multiStatementFragment"
  | "privilegedOrUnknownStatement";

export interface ClassifiedSqlStatement {
  index: number;
  sql: string;
  riskLevel: SqlRiskLevel;
  category: SqlStatementCategory;
  reasonCode?: SqlRiskReasonCode;
  reason: string;
  isDdl: boolean;
  isImplicitCommitDdl?: boolean;
}

export interface SqlClassificationReport {
  statementCount: number;
  highestRisk: SqlRiskLevel;
  containsDdl: boolean;
  containsMysqlImplicitCommitDdl: boolean;
  canRollbackBatch: boolean;
  requiresTargetConfirmation: boolean;
  confirmationTarget?: string | null;
  statements: ClassifiedSqlStatement[];
}

export interface ExecuteWriteSqlInput {
  queryId: string;
  sourceId: string;
  databaseType: "postgreSql" | "mySql";
  host: string;
  port: number;
  database: string;
  username: string;
  profileUpdatedAt: string;
  sql: string;
  rowLimit: number;
  timeoutMs: number;
  rollbackOnError: boolean;
  acknowledgedRisk: SqlRiskLevel;
  confirmationInput?: string;
}

export interface WriteSqlStatementResult {
  index: number;
  sql: string;
  category?: SqlStatementCategory;
  riskLevel: SqlRiskLevel;
  isDdl?: boolean;
  rowsAffected: number;
  columns: QueryColumn[];
  rows: QueryCell[][];
  rowCount?: number;
  truncated: boolean;
  durationMs: number;
  notices: string[];
}

export interface WriteSqlExecutionResult {
  queryId: string;
  classification?: SqlClassificationReport;
  highestRisk?: SqlRiskLevel;
  totalRowsAffected: number;
  durationMs: number;
  rolledBack: boolean;
  containsDdl?: boolean;
  ddlRefreshed: boolean;
  refreshedCapture?: CaptureSnapshotResult | null;
  refreshError?: string | null;
  statements: WriteSqlStatementResult[];
}

export type WriteAuditStatus = "succeeded" | "failed" | "rolledBack" | "cancelled";

export interface GlobalReadOnlyStatus {
  enabled: boolean;
  enforcedByPolicy: boolean;
  policySource?: string | null;
  unlockExpiresAt?: string | null;
}

/** Only a committed reset returns a receipt. Warnings describe deferred cleanup. */
export interface FactoryResetReceipt {
  affected: number;
  pendingMcpCleanup: boolean;
  pendingCredentialCleanup: boolean;
  pendingGithubCleanup: boolean;
  workspaceResetGeneration: string | null;
  cacheCleanupFailed: boolean;
}

export interface WriteAuditLogEntry {
  id: string;
  sourceId: string;
  executedAt: string;
  operationKind: WriteAuditOperationKind;
  riskLevel: WriteAuditRiskLevel;
  summary: string;
  statementPreview?: string | null;
  rowsAffected?: number | null;
  durationMs: number;
  status: WriteAuditStatus;
  errorMessage?: string | null;
}

export type NetworkCellValue =
  | { kind: "null" }
  | { kind: "default" }
  | { kind: "boolean"; value: boolean }
  | { kind: "number"; value: string }
  | { kind: "text"; value: string }
  | { kind: "json"; value: string };

export interface NetworkColumnMeta {
  name: string;
  databaseType: string;
  nullable: boolean;
  generated?: boolean;
}

export interface NetworkKeyPredicate {
  column: string;
  databaseType: string;
  value: NetworkCellValue;
}

export interface NetworkInsertField {
  column: string;
  databaseType: string;
  value: NetworkCellValue;
}

export interface NetworkFieldUpdate {
  column: string;
  databaseType: string;
  value: NetworkCellValue;
  originalValue?: NetworkCellValue;
  skipOptimisticCheck?: boolean;
}

export interface NetworkExpectedField {
  column: string;
  databaseType: string;
  value: NetworkCellValue;
}

export type NetworkTableRowChange =
  | { kind: "insert"; fields: NetworkInsertField[] }
  | { kind: "update"; key: NetworkKeyPredicate[]; fields: NetworkFieldUpdate[] }
  | { kind: "delete"; key: NetworkKeyPredicate[]; expectedOriginalFields?: NetworkExpectedField[] };

export interface FetchNetworkTableRowInput {
  sourceId: string;
  profileUpdatedAt?: string;
  schema: string;
  table: string;
  key: NetworkKeyPredicate[];
}

export interface NetworkRowData {
  columns: QueryColumn[];
  cells: QueryCell[];
}

export interface NetworkTableChangesInput {
  sourceId: string;
  databaseType: "postgreSql" | "mySql";
  host: string;
  port: number;
  database: string;
  username: string;
  profileUpdatedAt: string;
  schema: string;
  table: string;
  keyColumns: string[];
  columns: NetworkColumnMeta[];
  changes: NetworkTableRowChange[];
}

export interface NetworkTableChangesPreview {
  statements: string[];
  insertCount: number;
  updateCount: number;
  deleteCount: number;
}

export interface NetworkTableSaveError {
  kind: "failed" | "rolledBack" | "outcomeUnknown" | "partialWritePossible";
  message: string;
  operationId?: string;
}

export interface SaveNetworkTableChangesResult {
  inserted: number;
  updated: number;
  deleted: number;
  totalAffected: number;
  durationMs: number;
}

export interface QueryExportInput { locale?: "en" | "zh-CN"; result: QueryExecutionResult; format: "csv" | "json" | "xlsx" | "sql" | "markdown"; selectedRows: number[] | null; protectFormulas: boolean; tableName?: string; dialect?: DatabaseType }

export type CodeViewAction = "command-palette" | "files" | "project-search" | "changes" | "word-wrap";
export interface CodeViewMenuState {
  project: boolean;
  search: boolean;
  git: boolean;
  wordWrap: boolean;
}

export interface NodalStudioPlatform {
  onNativeCodeView?(callback: (action: CodeViewAction) => void): Promise<() => void>;
  syncCodeViewMenu?(state: CodeViewMenuState | null): Promise<void>;
  onNativeCloseShortcut?(callback: (closeWindow: () => void) => void): Promise<() => void>;
  onNativeQuit?: (callback: () => void) => Promise<() => void>;
  quitFromKeyboard?(): Promise<void>;
  onWriteAuditFailure?(callback: (id: string) => void): Promise<() => void>;
  onNativeNewTabShortcut?(callback: () => void): Promise<() => void>;
  onNativeToggleInspector?(callback: () => void): Promise<() => void>;
  onNativeSelectAll?(callback: () => void): Promise<() => void>;
  setWindowThemeBackground?(theme: import("./settings-types").Theme): Promise<void>;
  onWindowFullscreenChange?(callback: (fullscreen: boolean) => void): Promise<() => void>;
  readonly codeView?: CodeViewPlatform;
  readonly codeReview?: import("./code-review").CodeReviewPlatform;
  readonly codeDatabase?: import("./code-database").CodeDatabasePlatform;
  readonly codeGraph?: import("./code-graph").CodeGraphPlatform;
  readonly terminal?: import("./terminal").TerminalPlatform;
  readonly ops?: import("./ops").OpsPlatform;
  readonly browserBridge?: import("./browser-bridge").BrowserBridgePlatform;
  readonly externalMcp?: import("./external-mcp").ExternalMcpPlatform;
  listOntology(scope: import("./ontology-types").OntologyScope): Promise<import("./ontology-types").ConfirmedDefinition[]>;
  confirmOntology(input: import("./ontology-types").ConfirmOntologyInput): Promise<import("./ontology-types").ConfirmedDefinition>;
  saveOntologySample(input: import("./ontology-types").SaveOntologySampleInput): Promise<import("./ontology-types").ConfirmedDefinition>;
  verifyOntologyReview(input: import("./ontology-types").VerifyOntologyReviewInput, query?: import("./change-review-types").ChangeReviewQuery): Promise<import("./change-review-types").ChangeReviewWorkspace>;
  draftOntologyLastMonth(input: import("./ontology-types").DraftOntologyInput): Promise<import("./ontology-types").OntologyQueryDraft>;
  exportQueryResult(input: QueryExportInput): Promise<string | null>;
  exportDatabaseFile(input: import("./database-export").DatabaseExportRequest, onProgress: (progress: import("./database-export").DatabaseExportProgress) => void): Promise<import("./database-export").DatabaseExportReceipt | null>;
  cancelDatabaseExport(jobId: string): Promise<boolean>;
  prepareDiscovery(input: import("./discovery-types").DiscoveryInput): Promise<import("./discovery-types").DiscoveryPreview>;
  runDiscovery(requestId: string): Promise<import("./discovery-types").DiscoveryResult>;
  cancelDiscovery(requestId: string): Promise<void>;
  getChangeReview(sourceId: string, query?: import("./change-review-types").ChangeReviewQuery): Promise<import("./change-review-types").ChangeReviewWorkspace>;
  getChangeReviewSummary(sourceId: string): Promise<import("./change-review-types").ChangeReviewSummary>;
  applyChangeReview(input: import("./change-review-types").ChangeReviewRequest, query?: import("./change-review-types").ChangeReviewQuery): Promise<import("./change-review-types").ChangeReviewWorkspace>;
  prepareKnowledgeDraft(input: import("./knowledge-types").KnowledgeDraftInput): Promise<import("./knowledge-types").KnowledgeDraft>;
  confirmKnowledgeDraft(id: string, text: string): Promise<ObjectAnnotation>;
  cancelKnowledgeDraft(id: string): Promise<void>;
  prepareTableExplanation(input: import("./table-ai-types").TableAiInput): Promise<import("./table-ai-types").TableAiPreview>;
  runTableExplanation(requestId: string): Promise<import("./table-ai-types").TableAiResult>;
  cancelTableExplanation(requestId: string): Promise<void>;
  saveDiagramExport(input: DiagramExportInput): Promise<DiagramExportReceipt>;
  saveSchemaReport(input: SchemaReportExportInput): Promise<FileExportReceipt>;
  getRuntimeInfo(): Promise<RuntimeInfo>;
  getDiagnosticInfo(): Promise<import("./settings-types").DiagnosticInfo>;
  revealAppDirectory(kind: "data" | "logs"): Promise<void>;
  pickWorkspacePath(kind: WorkspacePathKind): Promise<string | null>;
  exportConnectionSync(folder: string, passphrase: string): Promise<ConnectionSyncExportReceipt>;
  previewConnectionSync(path: string, passphrase: string): Promise<ConnectionSyncPreview>;
  importConnectionSync(path: string, passphrase: string, token: string): Promise<DataSourceProfile[]>;
  inspectConnectionFolder(folder: string): Promise<{ libraries: string[]; legacyLibraries?: string[] }>;
  previewConnectionFolderSetup(input: ConnectionFolderSetup): Promise<ConnectionFolderPreview>;
  enableConnectionFolder(input: ConnectionFolderSetup, token: string): Promise<ConnectionFolderStatus>;
  migrateLegacyConnectionFolder?(input: LegacyConnectionFolderMigrationInput): Promise<ConnectionFolderStatus>;
  getConnectionFolderStatus(): Promise<ConnectionFolderStatus>;
  checkConnectionFolder(): Promise<ConnectionFolderStatus>;
  setConnectionFolderPaused(paused: boolean): Promise<ConnectionFolderStatus>;
  setConnectionFolderScope(scope: ConnectionSyncScope): Promise<ConnectionFolderStatus>;
  setConnectionFolderConflictStrategy(strategy: ConnectionSyncConflictStrategy): Promise<ConnectionFolderStatus>;
  previewConnectionFolderUpdates(): Promise<ConnectionFolderPreview>;
  applyConnectionFolderUpdates(token: string): Promise<ConnectionFolderStatus>;
  listSyncPendingReviews(): Promise<PendingSyncReviewItem[]>;
  resolveSyncPendingReviews(resolutions: SyncReviewResolution[]): Promise<ConnectionFolderStatus>;
  disconnectConnectionFolder(): Promise<ConnectionFolderStatus>;
  changeSyncPassphrase(currentPassphrase: string, newPassphrase: string): Promise<ConnectionFolderStatus>;
  rotateSyncLibraryKey(passphrase: string): Promise<ConnectionFolderStatus>;
  unlockRotatedSyncLibrary(passphrase: string): Promise<ConnectionFolderStatus>;
  onSyncAutoMerged?(callback: (count: number) => void): Promise<() => void>;
  pickConnectionFile(): Promise<string | null>;
  listDataSources(): Promise<DataSourceProfile[]>;
  renameDataSource(sourceId: string, displayName: string): Promise<DataSourceProfile>;
  duplicateDataSource(sourceId: string): Promise<DataSourceProfile>;
  saveDataSource(input: SaveDataSourceInput): Promise<DataSourceProfile>;
  saveAndMapDataSource(input: SaveDataSourceInput, sourceId: string): Promise<{ profile: DataSourceProfile; capture: CaptureSnapshotResult }>;
  listServerDatabases(sourceId: string): Promise<string[]>;
  createServerDatabase(sourceId: string, database: string, serverUpdatedAt: string): Promise<string>;
  openServerDatabase(sourceId: string, database: string, serverUpdatedAt: string, refresh?: boolean): Promise<{ profile: DataSourceProfile; capture: CaptureSnapshotResult }>;
  testPostgresConnection(input: SaveDataSourceInput, options?: ConnectionTestOptions): Promise<ConnectionTestResult>;
  verifyAndRefreshDataSource(input: SaveDataSourceInput): Promise<VerifyAndRefreshDataSourceResult>;
  capturePostgresSnapshot(sourceId: string, trigger?: "manual" | "background"): Promise<CaptureSnapshotResult>;
  listSnapshots(sourceId: string): Promise<SnapshotSummary[]>;
  listRecentSnapshotIds(sourceId: string): Promise<string[]>;
  getSnapshot(snapshotId: string): Promise<DatabaseSnapshot>;
  compareSnapshots(beforeSnapshotId: string, afterSnapshotId: string): Promise<SchemaChangeSet>;
  executeReadonlyQuery(input: ExecuteReadonlyQueryInput, onRegistered?: () => void): Promise<QueryExecutionResult>;
  classifySqlStatement(sourceId: string, sql: string): Promise<SqlClassificationReport>;
  executeWriteSql(input: ExecuteWriteSqlInput, onRegistered?: () => void): Promise<WriteSqlExecutionResult>;
  readTableRowCounts(input: import("./table-row-counts").TableRowCountRequest): Promise<import("./table-row-counts").TableRowCount[]>;
  executeSchemaDdl(input: import("./schema-ddl").SchemaDdlInput): Promise<import("./schema-ddl").SchemaDdlReceipt>;
  executeMySqlEventDdl(input: ExecuteMySqlEventDdlInput): Promise<import("./schema-ddl").SchemaDdlReceipt>;
  executeViewDdl(input: ExecuteViewDdlInput): Promise<import("./schema-ddl").SchemaDdlReceipt>;
  executeRoutineDdl(input: ExecuteRoutineDdlInput): Promise<import("./schema-ddl").SchemaDdlReceipt>;
  getMySqlEventSchedulerStatus(sourceId: string): Promise<MySqlEventSchedulerStatus>;
  readTableDdl(input: { sourceId: string; connectionRevision: string; schema: string; name: string }): Promise<string>;
  loadSqliteTable(input: import("./sqlite-table").SqliteTableTarget, options: import("./sqlite-table").SqliteTableReadOptions): Promise<import("./sqlite-table").SqliteTableData>;
  countSqliteTableRows(input: import("./sqlite-table").SqliteTableTarget, filter?: import("./table-data-filter").TableFilter): Promise<string>;
  saveSqliteTable(input: import("./sqlite-table").SaveSqliteTableInput): Promise<void>;
  fetchNetworkTableRow(input: FetchNetworkTableRowInput): Promise<NetworkRowData>;
  previewNetworkTableChanges(input: NetworkTableChangesInput): Promise<NetworkTableChangesPreview>;
  saveNetworkTableChanges(input: NetworkTableChangesInput): Promise<SaveNetworkTableChangesResult>;
  cancelQuery(queryId: string): Promise<boolean>;
  listQueryHistory(sourceId: string, limit?: number): Promise<QueryHistoryEntry[]>;
  deleteQueryHistory(sourceId: string, historyId: string): Promise<boolean>;
  clearQueryHistory(sourceId: string): Promise<number>;
  getGlobalDatabaseReadOnly?(): Promise<GlobalReadOnlyStatus>;
  setGlobalDatabaseReadOnly?(enabled: boolean, durationMinutes?: number): Promise<GlobalReadOnlyStatus>;
  listWriteAuditLog(sourceId: string, limit?: number): Promise<WriteAuditLogEntry[]>;
  clearWriteAuditLog(sourceId: string): Promise<number>;
  getSemantics(sourceId: string): Promise<SemanticBundle>;
  previewRelationshipBatch(input: import("./relationship-batches").ReviewRequest): Promise<import("./relationship-batches").ReviewPreview>;
  applyRelationshipBatch(input: import("./relationship-batches").ApplyReviewBatch): Promise<import("./relationship-batches").ReviewBatch>;
  listRelationshipBatches(sourceId: string): Promise<import("./relationship-batches").ReviewBatch[]>;
  undoRelationshipBatch(sourceId: string, batchId: string, snapshotId: string): Promise<import("./relationship-batches").ReviewBatch>;
  listLogicalRelationships(sourceId: string): Promise<LogicalRelationship[]>;
  validateLogicalRelationship(input: {
    sourceId: string;
    source: RelationshipEndpoint;
    target: RelationshipEndpoint;
    relationshipId?: string;
  }): Promise<RelationshipValidation>;
  createLogicalRelationship(input: SaveLogicalRelationshipInput, snapshotId: string): Promise<LogicalRelationship>;
  updateLogicalRelationship(input: SaveLogicalRelationshipInput, snapshotId: string): Promise<LogicalRelationship>;
  deleteLogicalRelationship(sourceId: string, relationshipId: string, snapshotId: string, expectedVersion: number): Promise<boolean>;
  ignoreRelationshipInference(sourceId: string, relationshipKey: string, snapshotId: string): Promise<IgnoredRelationshipInference>;
  restoreRelationshipInference(sourceId: string, relationshipKey: string, snapshotId: string): Promise<boolean>;
  listIgnoredRelationshipInferences(sourceId: string): Promise<IgnoredRelationshipInference[]>;
  saveAnnotation(input: SaveAnnotationInput): Promise<ObjectAnnotation>;
  saveDomainGroup(input: SaveDomainGroupInput): Promise<DomainGroup>;
  saveView(input: SaveViewInput): Promise<SavedView>;
  deleteView(sourceId: string, viewId: string, snapshotId: string): Promise<boolean>;
  saveLayout(
    sourceId: string,
    viewId: string | null,
    positions: Record<string, CanvasNodeLayout>,
    viewport?: CanvasLayout["viewport"],
    snapshotId?: string,
  ): Promise<void>;
  explainSchema(input: ExplainSchemaInput): Promise<AiExplanation>;
  testAiProvider(sourceId: string): Promise<import("./settings-types").AiProviderTestResult>;
  loadSharedBundle(): Promise<CloudViewBundle | null>;
  syncProject(input: SyncProjectInput, resolution?: CloudResolution): Promise<SyncProjectOutcome>;
  compareEnvironmentSnapshots(
    fromSnapshotId: string,
    fromEnvironment: string,
    toSnapshotId: string,
    toEnvironment: string,
  ): Promise<DriftReport>;
  saveChangeProvenance(
    input: Omit<ChangeProvenance, "recordedAt">,
  ): Promise<ChangeProvenance>;
  saveCodeLineage(sourceId: string, links: CodeLineageLink[]): Promise<void>;
  exportGitWorkspace(
    sourceId: string,
    repositoryPath: string,
  ): Promise<ExportGitWorkspaceResult>;
  previewGitExport(sourceId: string, repositoryPath: string): Promise<import("./settings-types").GitExportPreview>;
  previewGitImport(sourceId: string, repositoryPath: string): Promise<import("./settings-types").GitImportPreview>;
  importGitWorkspace(
    sourceId: string,
    repositoryPath: string,
  ): Promise<ImportGitWorkspaceResult>;
  getSettings(sourceId?: string): Promise<import("./settings-types").EffectiveSettings>;
  updateAppSettings(settings: import("./settings-types").AppSettings): Promise<import("./settings-types").EffectiveSettings>;
  updateDataSourceSettings(settings: import("./settings-types").DataSourceSettings): Promise<import("./settings-types").EffectiveSettings>;
  resetAppSettings(): Promise<import("./settings-types").EffectiveSettings>;
  resetDataSourceSettings(sourceId: string): Promise<import("./settings-types").EffectiveSettings>;
  updateOrganizationPolicy(policy: import("./settings-types").OrganizationPolicy): Promise<import("./settings-types").EffectiveSettings>;
  refreshOrganizationPolicy(sourceId: string): Promise<import("./settings-types").EffectiveSettings>;
  updateProjectSettings(settings: import("./settings-types").ProjectSettings): Promise<import("./settings-types").EffectiveSettings>;
  getStorageUsage(): Promise<import("./settings-types").StorageUsage>;
  clearLayouts(sourceId?: string): Promise<number>;
  clearRegenerableCache(): Promise<number>;
  saveAiCredential(sourceId: string, secret: string): Promise<void>;
  saveCloudCredential(sourceId: string, secret: string): Promise<void>;
  clearCredentials(sourceId: string, kinds: { database: boolean; ai: boolean; cloud: boolean }): Promise<void>;
  getSecurityStatus(sourceId?: string): Promise<import("./settings-types").SecurityStatus>;
  checkMergeDriver(sourceId: string, repositoryPath: string): Promise<import("./settings-types").MergeDriverStatus>;
  readGitConflictReport(repositoryPath: string, reportPath: string): Promise<string>;
  deleteGitConflictReport(repositoryPath: string, reportPath: string): Promise<void>;
  exportSettingsFile(path: string): Promise<import("./settings-types").SettingsFileReceipt>;
  previewSettingsFile(path: string): Promise<import("./settings-types").SettingsFilePreview>;
  importSettingsFile(path: string): Promise<import("./settings-types").SettingsFileReceipt>;
  exportPortableBackup(sourceId: string, path: string): Promise<import("./settings-types").BackupReceipt>;
  previewPortableBackup(path: string): Promise<import("./settings-types").BackupPreview>;
  importPortableBackup(path: string): Promise<import("./settings-types").BackupReceipt>;
  checkForUpdates(): Promise<import("./settings-types").UpdateCheckResult>;
  openAppStore(): Promise<void>;
  getPurchaseStatus(): Promise<import("./purchase-types").PurchaseStatus>;
  restoreAppPurchase(): Promise<import("./purchase-types").PurchaseStatus>;
  getUpdateStatus(): Promise<import("./settings-types").UpdateStatus>;
  prepareUpgradeCelebration(avatarIds: readonly string[]): Promise<import("./settings-types").UpgradeCelebration | null>;
  claimUpgradeCelebration(celebration: import("./settings-types").UpgradeCelebration): Promise<boolean>;
  openUpdateReleases(): Promise<void>;
  downloadUpdate(): Promise<void>;
  cancelUpdateDownload(): Promise<void>;
  installUpdate(): Promise<void>;
  deleteSourceData(sourceId: string, options: import("./settings-types").DeleteSourceDataOptions): Promise<number>;
  previewSourceDataDeletion(sourceId: string): Promise<import("./settings-types").SourceDataImpact>;
  generateEventTriggerScript(sourceId: string): Promise<string>;
  listSyncDiagnostics(sourceId: string): Promise<import("./settings-types").SyncDiagnostic[]>;
  listCloudAudit(sourceId: string): Promise<import("./settings-types").CloudAuditEntry[]>;
  listExternalAccess(): Promise<import("./settings-types").ExternalAccessRecord[]>;
  bootstrapCloudAccount(sourceId: string, email: string, displayName: string, teamName: string, bootstrapSecret: string): Promise<import("./settings-types").CloudAccountResult>;
  refreshCloudSession(sourceId: string): Promise<import("./settings-types").CloudAccountResult>;
  createCloudProject(sourceId: string, name: string): Promise<string>;
  listCloudShares(sourceId: string): Promise<import("./settings-types").CloudShareSummary[]>;
  createCloudShare(sourceId: string, expiresAt?: string): Promise<import("./settings-types").CloudShareRecord>;
  revokeCloudShare(sourceId: string, shareId: string): Promise<void>;
  rotateCloudShare(sourceId: string, shareId: string, expiresAt?: string): Promise<import("./settings-types").CloudShareRecord>;
  factoryReset(confirmation: string): Promise<FactoryResetReceipt>;
}
