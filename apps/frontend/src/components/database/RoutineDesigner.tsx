import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EmptyState } from "../../design-system/EmptyState";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type {
  CaptureSnapshotResult,
  ConnectionEnvironment,
  DatabaseSnapshot,
  NodalStudioPlatform,
  ObjectKey,
  ProgramDefinition,
  RoutineDdlAction,
  RoutineKind,
  SqlSecurityType,
  TableDefinition,
} from "../../platform/types";
import type { SchemaDdlTarget } from "../../platform/schema-ddl";
import { WorkspaceNotification, type WorkspaceNotificationMessage } from "../WorkspaceNotification";
import { ActionIcon } from "../ActionIcon";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import { DefinitionReader } from "../ObjectDocument";
import { ObjectDependencies } from "../SchemaProgramDetails";
import { Segmented } from "../Segmented";
import { ObjectSqlEditor } from "./ObjectSqlEditor";
import {
  MYSQL_ROUTINE_DATA_ACCESS,
  PG_ROUTINE_LANGUAGES,
  buildRoutineActionSql,
  buildRoutineDdlInput,
  buildRoutineTemplate,
  deriveRoutineIdentityArguments,
  detectMySqlCharacteristicOnlyEdit,
  formatRoutineDdl,
  parseRoutineHeader,
  splitRoutineKeyName,
  type MySqlRoutineDataAccess,
  type RoutineDialect,
} from "./routine-sql";
import { SQL_SECURITY_TYPES } from "./view-sql";
import "./object-designer.css";

type RoutineDesignerTab = "definition" | "properties" | "sql" | "dependencies";

interface RoutineDraft {
  routineKind: RoutineKind;
  schema: string;
  name: string;
  parameters: string;
  returnType: string;
  language: string;
  securityType: SqlSecurityType;
  deterministic: boolean;
  dataAccess: MySqlRoutineDataAccess;
  sql: string;
}

function createInitialRoutineDraft(
  mode: "create" | "edit",
  dialect: RoutineDialect,
  schema: string,
  routineKind: RoutineKind,
  program?: ProgramDefinition,
): RoutineDraft {
  if (mode === "create" || !program) {
    const base: Omit<RoutineDraft, "sql"> = {
      routineKind,
      schema,
      name: "",
      parameters: "",
      returnType: dialect === "postgreSql" ? "text" : "VARCHAR(255)",
      language: dialect === "postgreSql" ? "plpgsql" : "SQL",
      securityType: "DEFINER",
      deterministic: true,
      dataAccess: "READS SQL DATA",
    };
    return {
      ...base,
      sql: buildRoutineTemplate({
        dialect,
        ...base,
      }),
    };
  }
  const kind: RoutineKind = program.key.kind === "procedure" ? "procedure" : "function";
  const meta = program.routineMeta;
  const securityType: SqlSecurityType = meta?.securityType?.toUpperCase() === "INVOKER" ? "INVOKER" : "DEFINER";
  const rawAccess = meta?.sqlDataAccess?.toUpperCase();
  const dataAccess: MySqlRoutineDataAccess = MYSQL_ROUTINE_DATA_ACCESS.includes(rawAccess as MySqlRoutineDataAccess)
    ? (rawAccess as MySqlRoutineDataAccess)
    : "CONTAINS SQL";

  return {
    routineKind: kind,
    schema: program.key.schema,
    name: splitRoutineKeyName(program.key.name).baseName,
    parameters: program.arguments ?? "",
    returnType: program.resultType ?? "",
    language: program.language || (dialect === "postgreSql" ? "plpgsql" : "SQL"),
    securityType,
    deterministic: Boolean(meta?.deterministic),
    dataAccess,
    sql: program.definition == null ? "" : formatRoutineDdl(dialect, program),
  };
}

export interface RoutineConfirmDialogProps {
  dialect: RoutineDialect;
  action: RoutineDdlAction;
  connectionLabel: string;
  environment?: ConnectionEnvironment;
  readOnlyLock?: boolean;
  busy?: boolean;
  error?: string;
  onConfirm: (effectiveAction: RoutineDdlAction) => void;
  onCancel: () => void;
}

export function RoutineConfirmDialog({
  dialect,
  action,
  connectionLabel,
  environment,
  readOnlyLock,
  busy = false,
  error,
  onConfirm,
  onCancel,
}: RoutineConfirmDialogProps) {
  const { t } = useI18n();
  const [typedName, setTypedName] = useState("");
  const [cascade, setCascade] = useState(action.kind === "drop" ? Boolean(action.cascade) : false);
  const [grantsAcknowledged, setGrantsAcknowledged] = useState(false);
  const titleId = useId();
  const sqlPreviewLabelId = useId();
  const confirmInputId = useId();

  const effectiveAction = useMemo<RoutineDdlAction>(() => {
    if (action.kind === "drop" && dialect === "postgreSql") {
      return { ...action, cascade };
    }
    return action;
  }, [action, cascade, dialect]);

  const sqlPreview = useMemo(() => buildRoutineActionSql(dialect, effectiveAction), [dialect, effectiveAction]);
  const isDrop = effectiveAction.kind === "drop";
  const isAlter = effectiveAction.kind === "alterCharacteristics";
  const isMySqlReplace = dialect === "mySql" && effectiveAction.kind === "replace";
  const isHighRisk = isDrop || isMySqlReplace;
  const isProd = environment === "production";
  const requiresTypedName = isProd && (isDrop || isMySqlReplace);
  const targetBaseName = splitRoutineKeyName(effectiveAction.name).baseName;
  const typedMatches = typedName.trim() === targetBaseName || typedName.trim() === effectiveAction.name;
  const canConfirm = !busy
    && !readOnlyLock
    && (!requiresTypedName || typedMatches)
    && (!isMySqlReplace || grantsAcknowledged);

  const isProc = effectiveAction.routineKind === "procedure";
  const title = effectiveAction.kind === "create"
    ? t(isProc ? "routineDesigner.confirm.createProcedureTitle" : "routineDesigner.confirm.createFunctionTitle")
    : effectiveAction.kind === "alterCharacteristics"
      ? t(isProc ? "routineDesigner.confirm.alterProcedureTitle" : "routineDesigner.confirm.alterFunctionTitle")
      : effectiveAction.kind === "replace"
        ? t(isProc ? "routineDesigner.confirm.replaceProcedureTitle" : "routineDesigner.confirm.replaceFunctionTitle")
        : t(isProc ? "routineDesigner.confirm.dropProcedureTitle" : "routineDesigner.confirm.dropFunctionTitle");

  const qualifiedRoutineName = `${effectiveAction.schema}.${effectiveAction.name}`;

  return (
    <ModalSurface labelledBy={titleId} onDismiss={busy ? () => {} : onCancel}>
      <div className="db-workbench-dialog-backdrop" role="presentation">
        <section
          className="obj-confirm-dialog ds-surface"
          aria-labelledby={titleId}
          data-danger={isHighRisk ? "true" : undefined}
          data-environment={environment || undefined}
        >
          <form
            className="obj-confirm-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (canConfirm) onConfirm(effectiveAction);
            }}
          >
            <header className="obj-confirm-header">
              <span className="obj-confirm-icon" data-danger={(isHighRisk || isProd) ? "true" : undefined} aria-hidden="true">
                <ActionIcon name={isHighRisk || isProd ? "warning" : (isProc ? "procedure" : "function")} />
              </span>
              <div className="obj-confirm-heading">
                <div className="obj-confirm-title-row">
                  <h3 id={titleId}>{title}</h3>
                  <ConnectionEnvironmentBadge environment={environment} readOnlyLock={readOnlyLock} compact />
                </div>
                <dl className="obj-confirm-meta-card">
                  <div>
                    <dt>{t("routineDesigner.confirm.connection")}</dt>
                    <dd>{connectionLabel}</dd>
                  </div>
                  <div>
                    <dt>{t("routineDesigner.name")}</dt>
                    <dd><code>{qualifiedRoutineName}</code></dd>
                  </div>
                </dl>
              </div>
            </header>
            {isProd ? (
              <div className="obj-designer-banner" data-tone="danger" role="alert">
                <ActionIcon name="warning" />
                <span>{t("routineDesigner.confirm.prodWarning")}</span>
              </div>
            ) : null}
            {isAlter ? (
              <div className="obj-designer-banner" data-tone="info" role="status">
                <ActionIcon name="info" />
                <span>{t("routineDesigner.confirm.mysqlAlterNotice")}</span>
              </div>
            ) : null}
            {isMySqlReplace ? (
              <>
                <div className="obj-designer-banner" data-tone="warning" role="alert">
                  <ActionIcon name="warning" />
                  <span>{t("routineDesigner.confirm.mysqlImplicitCommitWarning")}</span>
                </div>
                <label className="obj-hig-check">
                  <input
                    type="checkbox"
                    checked={grantsAcknowledged}
                    disabled={busy}
                    onChange={(event) => setGrantsAcknowledged(event.target.checked)}
                  />
                  <span>{t("routineDesigner.confirm.mysqlGrantsAck")}</span>
                </label>
              </>
            ) : null}
            {dialect === "postgreSql" && effectiveAction.kind === "drop" ? (
              <label className="obj-hig-check">
                <input
                  type="checkbox"
                  checked={cascade}
                  disabled={busy}
                  onChange={(event) => setCascade(event.target.checked)}
                />
                <span>{t("routineDesigner.confirm.cascadeOption")}</span>
              </label>
            ) : null}
            <div className="obj-confirm-field">
              <span id={sqlPreviewLabelId} className="obj-confirm-field-label">{t("routineDesigner.confirm.sqlPreview")}</span>
              <pre className="obj-confirm-sql" aria-labelledby={sqlPreviewLabelId} tabIndex={0}>{sqlPreview}</pre>
            </div>
            {requiresTypedName ? (
              <div className="obj-confirm-prod-gate">
                <label htmlFor={confirmInputId}>
                  {t(
                    isDrop ? "routineDesigner.confirm.dropProdPrompt" : "routineDesigner.confirm.replaceProdPrompt",
                    { value0: targetBaseName },
                  )}
                </label>
                <input
                  id={confirmInputId}
                  type="text"
                  value={typedName}
                  disabled={busy}
                  placeholder={t("routineDesigner.confirm.dropProdPlaceholder", { value0: targetBaseName })}
                  onChange={(event) => setTypedName(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
            ) : null}
            {error ? (
              <div className="obj-designer-banner" data-tone="danger" role="alert">
                <ActionIcon name="error" />
                <span>{error}</span>
              </div>
            ) : null}
            <div className="db-workbench-dialog-actions">
              <button type="button" data-modal-focus disabled={busy} onClick={onCancel}>
                {t("business.cancel")}
              </button>
              <button
                type="submit"
                className={isHighRisk ? "ds-danger" : "ds-primary"}
                disabled={!canConfirm}
              >
                {busy
                  ? t("routineDesigner.confirm.running")
                  : isDrop
                    ? t("routineDesigner.confirm.dropApply")
                    : t("routineDesigner.confirm.apply")}
              </button>
            </div>
          </form>
          <DialogGrip windowKey="routine-sql" />
        </section>
      </div>
    </ModalSurface>
  );
}

export interface RoutineDesignerProps {
  mode: "create" | "edit";
  routineKind: RoutineKind;
  platform: NodalStudioPlatform;
  snapshot: DatabaseSnapshot;
  schema: string;
  program?: ProgramDefinition;
  ddlTarget?: SchemaDdlTarget;
  connectionName?: string;
  connectionEnvironment?: ConnectionEnvironment;
  readOnlyLock: boolean;
  historyPreview?: boolean;
  runtimeKind?: "desktop" | "web";
  onDirtyChange?: (dirty: boolean) => void;
  onOpenSqlTab?: (sql: string, title?: string) => void;
  onDdlCommitted?: (target: SchemaDdlTarget, capture?: CaptureSnapshotResult) => void;
  onRoutineCreated?: (key: ObjectKey, createdProgram?: ProgramDefinition) => void;
  onRoutineDropped?: (key: ObjectKey) => void;
  onSelectObject?: (key: ObjectKey) => void;
  onSelectTable?: (table: TableDefinition) => void;
}

export function RoutineDesigner({
  mode,
  routineKind,
  platform,
  snapshot,
  schema,
  program,
  ddlTarget,
  connectionName,
  connectionEnvironment,
  readOnlyLock,
  historyPreview = false,
  runtimeKind = "desktop",
  onDirtyChange,
  onOpenSqlTab,
  onDdlCommitted,
  onRoutineCreated,
  onRoutineDropped,
  onSelectObject,
  onSelectTable,
}: RoutineDesignerProps) {
  const { t } = useI18n();
  const dbType = snapshot.database.databaseType;

  // Clean SQLite dialect adaptation: SQLite has no server-side stored functions/procedures.
  if (dbType === "sqlite") {
    return (
      <section className="obj-designer ds-surface" aria-label={t("routineDesigner.designerLabel")}>
        <EmptyState
          className="table-data-empty"
          icon={<ActionIcon name={routineKind === "procedure" ? "procedure" : "function"} />}
          title={t("routineDesigner.sqliteUnsupportedTitle")}
          description={t("routineDesigner.sqliteUnsupportedDescription")}
        />
      </section>
    );
  }

  return (
    <NetworkRoutineDesigner
      dialect={dbType}
      mode={mode}
      routineKind={routineKind}
      platform={platform}
      snapshot={snapshot}
      schema={schema}
      program={program}
      ddlTarget={ddlTarget}
      connectionName={connectionName}
      connectionEnvironment={connectionEnvironment}
      readOnlyLock={readOnlyLock}
      historyPreview={historyPreview}
      runtimeKind={runtimeKind}
      onDirtyChange={onDirtyChange}
      onOpenSqlTab={onOpenSqlTab}
      onDdlCommitted={onDdlCommitted}
      onRoutineCreated={onRoutineCreated}
      onRoutineDropped={onRoutineDropped}
      onSelectObject={onSelectObject}
      onSelectTable={onSelectTable}
    />
  );
}

function NetworkRoutineDesigner({
  dialect,
  mode,
  routineKind,
  platform,
  snapshot,
  schema,
  program,
  ddlTarget,
  connectionName,
  connectionEnvironment,
  readOnlyLock,
  historyPreview = false,
  runtimeKind = "desktop",
  onDirtyChange,
  onOpenSqlTab,
  onDdlCommitted,
  onRoutineCreated,
  onRoutineDropped,
  onSelectObject,
  onSelectTable,
}: RoutineDesignerProps & { dialect: RoutineDialect }) {
  const { t } = useI18n();
  const initialDraft = useMemo(
    () => createInitialRoutineDraft(mode, dialect, schema, routineKind, program),
    [dialect, mode, program, routineKind, schema],
  );
  const [baseline, setBaseline] = useState<RoutineDraft>(initialDraft);
  const [draft, setDraft] = useState<RoutineDraft>(initialDraft);
  const [sqlManuallyEdited, setSqlManuallyEdited] = useState(false);
  const [activeTab, setActiveTab] = useState<RoutineDesignerTab>("definition");
  const [wrap, setWrap] = useState(true);
  const [scaffoldOpen, setScaffoldOpen] = useState(mode === "create");
  const [copyFeedback, setCopyFeedback] = useState<WorkspaceNotificationMessage>();
  const [pendingAction, setPendingAction] = useState<RoutineDdlAction | undefined>();
  const [executing, setExecuting] = useState(false);
  const [modalError, setModalError] = useState<string | undefined>();
  const [feedback, setFeedback] = useState<{ tone: "positive" | "warning" | "danger"; message: string } | undefined>();

  const kindSelectId = useId();
  const schemaSelectId = useId();
  const nameInputId = useId();
  const paramsInputId = useId();
  const returnTypeInputId = useId();
  const languageSelectId = useId();
  const securitySelectId = useId();
  const dataAccessSelectId = useId();

  const isWeb = runtimeKind === "web";
  const networkTarget = ddlTarget && ddlTarget.databaseType !== "sqlite" && ddlTarget.databaseType === dialect
    ? ddlTarget
    : undefined;
  const definitionUnavailable = mode === "edit" && Boolean(program) && program?.definition == null;
  const isReadOnly = isWeb || readOnlyLock || historyPreview || !networkTarget;
  const canEdit = !isReadOnly && !definitionUnavailable;

  const dirty = useMemo(
    () => canEdit && JSON.stringify(draft) !== JSON.stringify(baseline),
    [baseline, canEdit, draft],
  );
  const dirtyRef = useRef(dirty);
  useLayoutEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  const targetIdentity = `${mode}:${routineKind}:${schema}:${program?.key.name ?? ""}`;
  const prevTargetIdentityRef = useRef(targetIdentity);
  const prevSnapshotIdRef = useRef(snapshot.id);
  const syncNextSnapshotRef = useRef(false);
  const preserveFeedbackOnNextTransitionRef = useRef(false);

  useEffect(() => {
    if (prevTargetIdentityRef.current !== targetIdentity) {
      prevTargetIdentityRef.current = targetIdentity;
      prevSnapshotIdRef.current = snapshot.id;
      syncNextSnapshotRef.current = false;
      setBaseline(initialDraft);
      setDraft(initialDraft);
      setSqlManuallyEdited(false);
      setScaffoldOpen(mode === "create");
      if (preserveFeedbackOnNextTransitionRef.current) {
        preserveFeedbackOnNextTransitionRef.current = false;
      } else {
        setFeedback(undefined);
      }
      return;
    }
    if (prevSnapshotIdRef.current !== snapshot.id) {
      prevSnapshotIdRef.current = snapshot.id;
      if (syncNextSnapshotRef.current || !dirtyRef.current) {
        syncNextSnapshotRef.current = false;
        setBaseline(initialDraft);
        setDraft(initialDraft);
        setSqlManuallyEdited(false);
      }
    }
  }, [initialDraft, mode, snapshot.id, targetIdentity]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const parsedHeader = useMemo(() => parseRoutineHeader(draft.sql), [draft.sql]);

  const validationError = useMemo(() => {
    if (definitionUnavailable) return undefined;
    if (mode === "create" && !draft.name.trim()) return t("routineDesigner.validationNameRequired");
    if (!draft.sql.trim()) return t("routineDesigner.validationSqlRequired");
    if (mode === "create" && parsedHeader) {
      if (parsedHeader.routineKind !== draft.routineKind) {
        return t("routineDesigner.validationKindMismatch", {
          value0: draft.routineKind === "procedure" ? "PROCEDURE" : "FUNCTION",
        });
      }
      const expectedName = splitRoutineKeyName(draft.name).baseName;
      const namesMatch = dialect === "mySql"
        ? parsedHeader.name.toLowerCase() === expectedName.toLowerCase()
        : parsedHeader.name === expectedName;
      if (expectedName && !namesMatch) {
        return t("routineDesigner.validationNameMismatch", {
          value0: expectedName,
          value1: parsedHeader.name,
        });
      }
    }
    return undefined;
  }, [definitionUnavailable, dialect, draft.name, draft.routineKind, draft.sql, mode, parsedHeader, t]);

  const effectiveKind = mode === "edit" && program
    ? (program.key.kind === "procedure" ? "procedure" : "function")
    : draft.routineKind;
  const identityArgs = useMemo(() => deriveRoutineIdentityArguments(program), [program]);

  const mysqlAlterPatch = useMemo(
    () => (mode === "edit" && dialect === "mySql" && program
      ? detectMySqlCharacteristicOnlyEdit(baseline.sql, draft.sql)
      : undefined),
    [baseline.sql, dialect, draft.sql, mode, program],
  );

  const previewAction = useMemo<RoutineDdlAction>(() => {
    const targetName = mode === "edit" && program
      ? splitRoutineKeyName(program.key.name).baseName
      : (splitRoutineKeyName(draft.name).baseName || "new_routine");
    const targetSchema = mode === "edit" && program ? program.key.schema : draft.schema;
    if (mode === "create") {
      return {
        kind: "create",
        routineKind: effectiveKind,
        schema: targetSchema,
        name: targetName,
        ddlSql: draft.sql,
      };
    }
    if (mysqlAlterPatch) {
      return {
        kind: "alterCharacteristics",
        routineKind: effectiveKind,
        schema: targetSchema,
        name: targetName,
        sqlSecurity: mysqlAlterPatch.sqlSecurity ?? null,
        sqlDataAccess: mysqlAlterPatch.sqlDataAccess ?? null,
        comment: mysqlAlterPatch.comment ?? null,
      };
    }
    return {
      kind: "replace",
      routineKind: effectiveKind,
      schema: targetSchema,
      name: targetName,
      existingSignature: dialect === "postgreSql" ? identityArgs : null,
      ddlSql: draft.sql,
    };
  }, [dialect, draft.name, draft.schema, draft.sql, effectiveKind, identityArgs, mode, mysqlAlterPatch, program]);

  const previewSql = useMemo(() => buildRoutineActionSql(dialect, previewAction), [dialect, previewAction]);

  const schemaNames = useMemo(() => {
    const names = snapshot.schemas.map((item) => item.name);
    if (draft.schema && !names.includes(draft.schema)) names.unshift(draft.schema);
    return names;
  }, [draft.schema, snapshot.schemas]);

  const connectionLabel = connectionName
    || (networkTarget
      ? `${networkTarget.username}@${networkTarget.host}:${networkTarget.port}/${networkTarget.database}`
      : snapshot.database.name);

  function patchScaffold(patch: Partial<RoutineDraft>) {
    setDraft((current) => {
      const next = { ...current, ...patch };
      if (mode === "create" && !sqlManuallyEdited) {
        next.sql = buildRoutineTemplate({
          dialect,
          routineKind: next.routineKind,
          schema: next.schema,
          name: next.name,
          parameters: next.parameters,
          returnType: next.returnType,
          language: next.language,
          securityType: next.securityType,
          deterministic: next.deterministic,
          dataAccess: next.dataAccess,
        });
      }
      return next;
    });
  }

  function handleSqlEditorChange(nextSql: string) {
    if (mode === "create") {
      setSqlManuallyEdited(true);
    }
    setDraft((current) => ({ ...current, sql: nextSql }));
  }

  function applyScaffoldTemplate() {
    setSqlManuallyEdited(false);
    setDraft((current) => ({
      ...current,
      sql: buildRoutineTemplate({
        dialect,
        routineKind: current.routineKind,
        schema: current.schema,
        name: current.name,
        parameters: current.parameters,
        returnType: current.returnType,
        language: current.language,
        securityType: current.securityType,
        deterministic: current.deterministic,
        dataAccess: current.dataAccess,
      }),
    }));
  }

  async function executeAction(action: RoutineDdlAction) {
    if (!networkTarget) return;
    setExecuting(true);
    setModalError(undefined);
    try {
      const receipt = await platform.executeRoutineDdl(buildRoutineDdlInput(networkTarget, action));
      if (receipt.kind === "refreshed") {
        syncNextSnapshotRef.current = true;
        onDdlCommitted?.(networkTarget, receipt.capture);
        if (action.kind === "create") {
          preserveFeedbackOnNextTransitionRef.current = true;
          const targetBaseName = splitRoutineKeyName(action.name).baseName;
          const prevKeys = new Set(
            snapshot.schemas
              .find((item) => item.name === action.schema)
              ?.programs?.filter((item) => item.key.kind === action.routineKind)
              .map((item) => item.key.name) ?? [],
          );
          const nextPrograms = receipt.capture?.snapshot.schemas
            .find((item) => item.name === action.schema)
            ?.programs?.filter((item) => item.key.kind === action.routineKind) ?? [];
          const createdProgram = nextPrograms.find(
            (item) => !prevKeys.has(item.key.name) && splitRoutineKeyName(item.key.name).baseName === targetBaseName,
          ) ?? nextPrograms.find(
            (item) => item.key.name === action.name || splitRoutineKeyName(item.key.name).baseName === targetBaseName,
          );
          const createdKey: ObjectKey = createdProgram?.key ?? {
            kind: action.routineKind,
            schema: action.schema,
            name: action.name,
          };
          setBaseline(draft);
          onDirtyChange?.(false);
          setFeedback({ tone: "positive", message: t("routineDesigner.feedback.created", { value0: action.name }) });
          if (createdProgram) onRoutineCreated?.(createdKey, createdProgram);
          else onRoutineCreated?.(createdKey);
        } else if (action.kind === "alterCharacteristics") {
          setBaseline(draft);
          onDirtyChange?.(false);
          setFeedback({ tone: "positive", message: t("routineDesigner.feedback.altered", { value0: action.name }) });
        } else if (action.kind === "replace") {
          setBaseline(draft);
          onDirtyChange?.(false);
          if (receipt.warnings && receipt.warnings.length > 0) {
            setFeedback({ tone: "warning", message: receipt.warnings.join(" ") });
          } else if (dialect === "mySql" && receipt.warnings === undefined) {
            setFeedback({
              tone: "warning",
              message: t("routineDesigner.feedback.mysqlReplacedVerifyGrants", { value0: action.name }),
            });
          } else {
            setFeedback({ tone: "positive", message: t("routineDesigner.feedback.saved", { value0: action.name }) });
          }
        } else if (action.kind === "drop") {
          onDirtyChange?.(false);
          setFeedback({ tone: "positive", message: t("routineDesigner.feedback.dropped", { value0: action.name }) });
          onRoutineDropped?.(program?.key ?? { kind: action.routineKind, schema: action.schema, name: action.name });
        }
        setPendingAction(undefined);
      } else if (receipt.kind === "refreshFailed") {
        setFeedback({ tone: "warning", message: t("routineDesigner.feedback.refreshFailed", { value0: receipt.message }) });
        setPendingAction(undefined);
        if (action.kind === "drop") {
          onDirtyChange?.(false);
          onRoutineDropped?.(program?.key ?? { kind: action.routineKind, schema: action.schema, name: action.name });
        }
      } else {
        setFeedback({ tone: "warning", message: t("routineDesigner.feedback.outcomeUnknown") });
        setPendingAction(undefined);
      }
    } catch (error) {
      setModalError(error instanceof Error ? error.message : String(error));
    } finally {
      setExecuting(false);
    }
  }

  const tabOptions: readonly { value: RoutineDesignerTab; label: string }[] = [
    { value: "definition", label: t("routineDesigner.tab.definition") },
    { value: "properties", label: t("routineDesigner.tab.properties") },
    { value: "sql", label: t("routineDesigner.tab.sqlPreview") },
    ...(mode === "edit" && program ? [{ value: "dependencies" as const, label: t("routineDesigner.tab.dependencies") }] : []),
  ];

  const isProc = effectiveKind === "procedure";
  const canSave = canEdit && !validationError && (mode === "create" || dirty);
  const showMySqlReplaceInfo = dialect === "mySql" && mode === "edit" && canEdit;
  const displayTitle = mode === "create"
    ? t(isProc ? "routineDesigner.newProcedure" : "routineDesigner.newFunction")
    : (program?.key.name ?? draft.name);
  const hasBanners = Boolean(
    definitionUnavailable
    || isWeb
    || readOnlyLock
    || historyPreview
    || showMySqlReplaceInfo
    || feedback
    || (canEdit && validationError),
  );

  const signatureDisplay = useMemo(() => {
    if (program) {
      const { identityArgs: embeddedArgs } = splitRoutineKeyName(program.key.name);
      if (embeddedArgs !== undefined) {
        return program.key.name;
      }
      return `${program.key.name}(${program.arguments ?? ""})`;
    }
    return `${draft.name || "—"}(${draft.parameters})`;
  }, [draft.name, draft.parameters, program]);

  return (
    <section className="obj-designer ds-surface" aria-label={t("routineDesigner.designerLabel")}>
      <header className="obj-designer-header">
        <div className="obj-designer-identity">
          <span className="obj-designer-icon" aria-hidden="true">
            <ActionIcon name={isProc ? "procedure" : "function"} />
          </span>
          <h2 className="obj-designer-title" title={displayTitle}>
            {displayTitle}
          </h2>
          {dirty ? (
            <span
              className="obj-designer-dirty-dot"
              title={t("databaseWorkbench.unsavedChanges")}
              aria-hidden="true"
            />
          ) : null}
          <span className="obj-designer-pill" title={draft.schema}>{draft.schema}</span>
          <span className="obj-designer-pill" data-tone="accent">
            {t(isProc ? "routineDesigner.kindProcedure" : "routineDesigner.kindFunction")}
          </span>
          <ConnectionEnvironmentBadge environment={connectionEnvironment} readOnlyLock={readOnlyLock} compact />
        </div>

        <div className="obj-designer-tabs">
          <Segmented
            label={t("routineDesigner.sectionsLabel")}
            value={activeTab}
            options={tabOptions}
            onChange={setActiveTab}
          />
        </div>

        <div className="obj-designer-actions">
          {!isReadOnly && dirty ? (
            <button
              type="button"
              className="obj-btn-ghost"
              onClick={() => {
                setDraft(baseline);
                setSqlManuallyEdited(false);
                setFeedback(undefined);
              }}
            >
              {t("routineDesigner.discard")}
            </button>
          ) : null}
          {!isReadOnly && mode === "edit" && program ? (
            <button
              type="button"
              className="obj-btn-danger-subtle"
              onClick={() => {
                setModalError(undefined);
                setPendingAction({
                  kind: "drop",
                  routineKind: effectiveKind,
                  schema: program.key.schema,
                  name: program.key.name,
                  identityArguments: dialect === "postgreSql" ? identityArgs : null,
                });
              }}
            >
              {t(isProc ? "routineDesigner.dropProcedure" : "routineDesigner.dropFunction")}
            </button>
          ) : null}
          {!isReadOnly && !definitionUnavailable ? (
            <button
              type="button"
              className="ds-primary"
              disabled={!canSave}
              onClick={() => {
                setModalError(undefined);
                setPendingAction(previewAction);
              }}
            >
              {mode === "create"
                ? t(isProc ? "routineDesigner.createProcedure" : "routineDesigner.createFunction")
                : t("routineDesigner.save")}
            </button>
          ) : null}
        </div>
      </header>

      {hasBanners ? (
        <div className="obj-designer-banners">
          {definitionUnavailable ? (
            <div className="obj-designer-banner" data-tone="warning" role="alert">
              <ActionIcon name="lock" />
              <span>{t("routineDesigner.definitionUnavailableBanner")}</span>
            </div>
          ) : null}
          {isWeb ? (
            <div className="obj-designer-banner" data-tone="info" role="status">
              <ActionIcon name="info" />
              <span>{t("routineDesigner.webReadOnlyBanner")}</span>
            </div>
          ) : readOnlyLock ? (
            <div className="obj-designer-banner" data-tone="info" role="status">
              <ActionIcon name="lock" />
              <span>{t("routineDesigner.readOnlyLockBanner")}</span>
            </div>
          ) : historyPreview ? (
            <div className="obj-designer-banner" data-tone="info" role="status">
              <ActionIcon name="history" />
              <span>{t("routineDesigner.historyPreviewBanner")}</span>
            </div>
          ) : null}
          {showMySqlReplaceInfo ? (
            <div className="obj-designer-banner" data-tone="info" role="status">
              <ActionIcon name="info" />
              <span>{t(mysqlAlterPatch ? "routineDesigner.mysqlAlterInfo" : "routineDesigner.mysqlReplaceInfo")}</span>
            </div>
          ) : null}
          {feedback ? (
            <div className="obj-designer-banner" data-tone={feedback.tone} role="status">
              <ActionIcon name={feedback.tone === "positive" ? "check" : "warning"} />
              <span>{feedback.message}</span>
              <button
                type="button"
                className="obj-designer-banner-dismiss"
                aria-label={t("objects.close")}
                onClick={() => setFeedback(undefined)}
              >
                <ActionIcon name="close" />
              </button>
            </div>
          ) : null}
          {canEdit && validationError ? (
            <div className="obj-designer-banner" data-tone="warning" role="status">
              <ActionIcon name="warning" />
              <span>{validationError}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="obj-designer-body">
        {activeTab === "definition" ? (
          <div className="obj-designer-code-pane">
            {definitionUnavailable ? (
              <div className="obj-designer-body-unavailable">
                <ActionIcon name="lock" />
                <p>{t("objects.unavailable")}</p>
              </div>
            ) : (
              <>
                {mode === "create" && scaffoldOpen ? (
                  <div className="obj-scaffold-panel" aria-label={t("routineDesigner.scaffoldTitle")}>
                    <div className="obj-scaffold-grid">
                      <div className="obj-scaffold-field">
                        <label htmlFor={kindSelectId}>{t("routineDesigner.routineKind")}</label>
                        <select
                          id={kindSelectId}
                          className="ds-select"
                          value={draft.routineKind}
                          disabled={!canEdit}
                          onChange={(event) => patchScaffold({ routineKind: event.target.value as RoutineKind })}
                        >
                          <option value="function">{t("routineDesigner.kindFunction")}</option>
                          <option value="procedure">{t("routineDesigner.kindProcedure")}</option>
                        </select>
                      </div>

                      {dialect === "postgreSql" ? (
                        <div className="obj-scaffold-field">
                          <label htmlFor={schemaSelectId}>{t("routineDesigner.schema")}</label>
                          <select
                            id={schemaSelectId}
                            className="ds-select"
                            value={draft.schema}
                            disabled={!canEdit}
                            onChange={(event) => patchScaffold({ schema: event.target.value })}
                          >
                            {schemaNames.map((item) => (
                              <option key={item} value={item}>{item}</option>
                            ))}
                          </select>
                        </div>
                      ) : null}

                      <div className="obj-scaffold-field">
                        <label htmlFor={nameInputId}>{t("routineDesigner.name")}</label>
                        <input
                          id={nameInputId}
                          type="text"
                          value={draft.name}
                          disabled={!canEdit}
                          placeholder={t("routineDesigner.namePlaceholder")}
                          onChange={(event) => patchScaffold({ name: event.target.value })}
                          spellCheck={false}
                        />
                      </div>

                      <div className="obj-scaffold-field">
                        <label htmlFor={paramsInputId}>{t("routineDesigner.parameters")}</label>
                        <input
                          id={paramsInputId}
                          type="text"
                          value={draft.parameters}
                          disabled={!canEdit}
                          placeholder={t("routineDesigner.parametersPlaceholder")}
                          onChange={(event) => patchScaffold({ parameters: event.target.value })}
                          spellCheck={false}
                        />
                      </div>

                      {draft.routineKind === "function" ? (
                        <div className="obj-scaffold-field">
                          <label htmlFor={returnTypeInputId}>{t("routineDesigner.returnType")}</label>
                          <input
                            id={returnTypeInputId}
                            type="text"
                            value={draft.returnType}
                            disabled={!canEdit}
                            placeholder={t("routineDesigner.returnTypePlaceholder")}
                            onChange={(event) => patchScaffold({ returnType: event.target.value })}
                            spellCheck={false}
                          />
                        </div>
                      ) : null}

                      {dialect === "postgreSql" ? (
                        <div className="obj-scaffold-field">
                          <label htmlFor={languageSelectId}>{t("routineDesigner.language")}</label>
                          <select
                            id={languageSelectId}
                            className="ds-select"
                            value={draft.language}
                            disabled={!canEdit}
                            onChange={(event) => patchScaffold({ language: event.target.value })}
                          >
                            {PG_ROUTINE_LANGUAGES.map((lang) => (
                              <option key={lang} value={lang}>{lang}</option>
                            ))}
                          </select>
                        </div>
                      ) : (
                        <>
                          <div className="obj-scaffold-field">
                            <label htmlFor={securitySelectId}>{t("routineDesigner.sqlSecurity")}</label>
                            <select
                              id={securitySelectId}
                              className="ds-select"
                              value={draft.securityType}
                              disabled={!canEdit}
                              onChange={(event) => patchScaffold({ securityType: event.target.value as SqlSecurityType })}
                            >
                              {SQL_SECURITY_TYPES.map((sec) => (
                                <option key={sec} value={sec}>{sec}</option>
                              ))}
                            </select>
                          </div>
                          {draft.routineKind === "function" ? (
                            <div className="obj-scaffold-field">
                              <label htmlFor={dataAccessSelectId}>{t("routineDesigner.dataAccess")}</label>
                              <select
                                id={dataAccessSelectId}
                                className="ds-select"
                                value={draft.dataAccess}
                                disabled={!canEdit}
                                onChange={(event) => patchScaffold({ dataAccess: event.target.value as MySqlRoutineDataAccess })}
                              >
                                {MYSQL_ROUTINE_DATA_ACCESS.map((item) => (
                                  <option key={item} value={item}>{item}</option>
                                ))}
                              </select>
                            </div>
                          ) : null}
                        </>
                      )}
                    </div>

                    <div className="obj-scaffold-footer">
                      {dialect === "mySql" && draft.routineKind === "function" ? (
                        <label className="obj-hig-switch-inline">
                          <input
                            type="checkbox"
                            className="ds-switch"
                            checked={draft.deterministic}
                            disabled={!canEdit}
                            onChange={(event) => patchScaffold({ deterministic: event.target.checked })}
                          />
                          <span>{t("routineDesigner.deterministic")}</span>
                        </label>
                      ) : <span />}
                      <button type="button" disabled={!canEdit} onClick={applyScaffoldTemplate}>
                        {t("routineDesigner.applyTemplate")}
                      </button>
                    </div>
                  </div>
                ) : null}

                <ObjectSqlEditor
                  dialect={dialect}
                  value={draft.sql}
                  label={t("routineDesigner.definitionEditorLabel")}
                  placeholderText={t("routineDesigner.definitionPlaceholder")}
                  wrap={wrap}
                  readOnly={!canEdit}
                  onChange={handleSqlEditorChange}
                  onToggleWrap={() => setWrap((current) => !current)}
                  leadingActions={mode === "create" ? (
                    <button
                      type="button"
                      aria-expanded={scaffoldOpen}
                      onClick={() => setScaffoldOpen((open) => !open)}
                    >
                      {scaffoldOpen ? t("routineDesigner.scaffoldHide") : t("routineDesigner.scaffoldShow")}
                    </button>
                  ) : undefined}
                />
              </>
            )}
          </div>
        ) : null}

        {activeTab === "properties" ? (
          <div className="obj-designer-form-scroll">
            <div className="obj-designer-form-column">
              <div className="obj-hig-section">
                <p className="obj-hig-section-label">{t("routineDesigner.section.properties")}</p>
                <div className="obj-hig-card">
                  <div className="obj-hig-row">
                    <span className="obj-hig-label">{t("routineDesigner.routineKind")}</span>
                    <div className="obj-hig-control">
                      <span className="obj-hig-mono-badge">
                        {t(isProc ? "routineDesigner.kindProcedure" : "routineDesigner.kindFunction")}
                      </span>
                    </div>
                  </div>
                  <div className="obj-hig-row">
                    <span className="obj-hig-label">{t("routineDesigner.schema")}</span>
                    <div className="obj-hig-control">
                      <span className="obj-hig-mono-badge">{draft.schema}</span>
                    </div>
                  </div>
                  <div className="obj-hig-row">
                    <span className="obj-hig-label">{t("routineDesigner.signature")}</span>
                    <div className="obj-hig-control">
                      <span className="obj-hig-mono-badge">{signatureDisplay}</span>
                    </div>
                  </div>
                  <div className="obj-hig-row">
                    <span className="obj-hig-label">{t("routineDesigner.language")}</span>
                    <div className="obj-hig-control">
                      <span className="obj-hig-mono-badge">{program?.language || draft.language || "SQL"}</span>
                    </div>
                  </div>
                  <div className="obj-hig-row">
                    <span className="obj-hig-label">{t("routineDesigner.owner")}</span>
                    <div className="obj-hig-control">
                      <span className="obj-hig-mono-badge">
                        {program?.owner || "CURRENT_USER"}
                      </span>
                    </div>
                  </div>
                  <div className="obj-hig-row">
                    <span className="obj-hig-label">{t("routineDesigner.parameters")}</span>
                    <div className="obj-hig-control">
                      <span className="obj-hig-value">{(program?.arguments ?? draft.parameters) || "—"}</span>
                    </div>
                  </div>
                  {!isProc ? (
                    <div className="obj-hig-row">
                      <span className="obj-hig-label">{t("routineDesigner.returnType")}</span>
                      <div className="obj-hig-control">
                        <span className="obj-hig-mono-badge">{(program?.resultType ?? draft.returnType) || "—"}</span>
                      </div>
                    </div>
                  ) : null}
                  <div className="obj-hig-row">
                    <span className="obj-hig-label">{t("routineDesigner.sqlSecurity")}</span>
                    <div className="obj-hig-control">
                      <span className="obj-hig-mono-badge">
                        {program?.routineMeta?.securityType || draft.securityType}
                      </span>
                    </div>
                  </div>
                  {dialect === "mySql" ? (
                    <>
                      <div className="obj-hig-row">
                        <span className="obj-hig-label">{t("routineDesigner.deterministic")}</span>
                        <div className="obj-hig-control">
                          <span
                            className="obj-hig-status-pill"
                            data-tone={(program?.routineMeta?.deterministic ?? draft.deterministic) ? "positive" : undefined}
                          >
                            <span className="obj-hig-status-dot" aria-hidden="true" />
                            <span>
                              {(program?.routineMeta?.deterministic ?? draft.deterministic)
                                ? t("viewDesigner.yes")
                                : t("viewDesigner.no")}
                            </span>
                          </span>
                        </div>
                      </div>
                      <div className="obj-hig-row">
                        <span className="obj-hig-label">{t("routineDesigner.dataAccess")}</span>
                        <div className="obj-hig-control">
                          <span className="obj-hig-mono-badge">
                            {program?.routineMeta?.sqlDataAccess || draft.dataAccess}
                          </span>
                        </div>
                      </div>
                    </>
                  ) : null}
                  {program?.routineMeta?.comment ? (
                    <div className="obj-hig-row obj-hig-row-top">
                      <span className="obj-hig-label">{t("routineDesigner.comment")}</span>
                      <div className="obj-hig-control">
                        <span className="obj-hig-value">{program.routineMeta.comment}</span>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {activeTab === "sql" ? (
          <div className="obj-designer-sql-pane">
            {definitionUnavailable ? (
              <div className="obj-designer-body-unavailable">
                <ActionIcon name="lock" />
                <p>{t("objects.unavailable")}</p>
              </div>
            ) : (
              <DefinitionReader
                value={previewSql}
                wrap
                dialect={dialect}
                compact
                trailingActions={
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        void Promise.resolve()
                          .then(() => navigator.clipboard.writeText(previewSql))
                          .then(
                            () => setCopyFeedback({ text: t("routineDesigner.copiedDdl"), tone: "success" }),
                            () => setCopyFeedback({ text: t("routineDesigner.copyDdlFailed"), tone: "error" }),
                          );
                      }}
                    >
                      {t("routineDesigner.copyDdl")}
                    </button>
                    {!isWeb && onOpenSqlTab ? (
                      <button
                        type="button"
                        onClick={() => onOpenSqlTab(previewSql, `${splitRoutineKeyName(draft.name).baseName || effectiveKind}.sql`)}
                      >
                        {t("routineDesigner.openInSqlTab")}
                      </button>
                    ) : null}
                  </>
                }
              />
            )}
          </div>
        ) : null}

        {activeTab === "dependencies" && mode === "edit" && program ? (
          <div className="obj-designer-form-scroll">
            <div className="obj-designer-form-column">
              <ObjectDependencies
                snapshot={snapshot}
                objectKey={program.key}
                onSelect={onSelectObject}
                onSelectTable={onSelectTable}
              />
            </div>
          </div>
        ) : null}
      </div>

      {pendingAction ? (
        <RoutineConfirmDialog
          dialect={dialect}
          action={pendingAction}
          connectionLabel={connectionLabel}
          environment={connectionEnvironment}
          readOnlyLock={readOnlyLock}
          busy={executing}
          error={modalError}
          onConfirm={(effectiveAction) => { void executeAction(effectiveAction); }}
          onCancel={() => {
            setPendingAction(undefined);
            setModalError(undefined);
          }}
        />
      ) : null}
      <WorkspaceNotification message={copyFeedback} onDismiss={() => setCopyFeedback(undefined)} />
    </section>
  );
}
