import { DialogGrip } from "../../design-system/DialogGrip";
import { useId, useLayoutEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type {
  CaptureSnapshotResult,
  ConnectionEnvironment,
  DatabaseSnapshot,
  MySqlViewAlgorithm,
  NodalStudioPlatform,
  ObjectKey,
  SqlSecurityType,
  TableDefinition,
  ViewCheckOption,
  ViewDdlAction,
  ViewDefinition,
} from "../../platform/types";
import { schemaDdlTargetKey, type SchemaDdlTarget } from "../../platform/schema-ddl";
import { createViewEditSession, type ViewDesignerTab, type ViewDraft, type ViewEditSession } from "./view-edit-session";
import { WorkspaceNotification, type WorkspaceNotificationMessage } from "../WorkspaceNotification";
import { ActionIcon } from "../ActionIcon";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import { DefinitionReader } from "../ObjectDocument";
import { SchemaIndexDetails } from "../SchemaIndexDetails";
import { ObjectDependencies } from "../SchemaProgramDetails";
import { Segmented } from "../Segmented";
import { extractDefinerUser, isCurrentUserDefiner, isValidMySqlDefiner } from "./mysql-event-sql";
import { ObjectSqlEditor } from "./ObjectSqlEditor";
import {
  MYSQL_VIEW_ALGORITHMS,
  SQL_SECURITY_TYPES,
  VIEW_CHECK_OPTIONS,
  buildViewDdl,
  buildViewDdlInput,
  extractViewQueryBody,
  normalizeCheckOption,
  normalizeSqlSecurity,
  normalizeViewAlgorithm,
  type ViewDialect,
} from "./view-sql";
import "./object-designer.css";

function createInitialViewDraft(
  mode: "create" | "edit",
  dialect: ViewDialect,
  schema: string,
  view?: ViewDefinition,
  defaultMaterialized = false,
): ViewDraft {
  if (mode === "create" || !view) {
    return {
      schema: dialect === "sqlite" ? "main" : schema,
      name: "",
      query: "SELECT 1 AS id",
      materialized: dialect === "postgreSql" && defaultMaterialized,
      algorithm: "UNDEFINED",
      definer: "CURRENT_USER",
      securityType: "DEFINER",
      checkOption: "NONE",
      securityInvoker: false,
      securityBarrier: false,
      withData: true,
      comment: "",
    };
  }
  const meta = view.viewMeta;
  return {
    schema: view.key.schema,
    name: view.key.name,
    query: extractViewQueryBody(view.definition, dialect),
    materialized: dialect === "postgreSql" && view.materialized,
    algorithm: normalizeViewAlgorithm(meta?.algorithm),
    definer: meta?.definer ?? "CURRENT_USER",
    securityType: normalizeSqlSecurity(meta?.sqlSecurity),
    checkOption: normalizeCheckOption(meta?.checkOption),
    securityInvoker: Boolean(meta?.securityInvoker),
    securityBarrier: Boolean(meta?.securityBarrier),
    withData: true,
    comment: view.comment ?? "",
  };
}

// All fields are scalar. Avoid serializing the entire SQL on every input event.
function sameViewDraft(left: ViewDraft, right: ViewDraft) {
  if (left === right) return true;
  for (const key of Object.keys(left) as (keyof ViewDraft)[]) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function draftToAction(mode: "create" | "edit", dialect: ViewDialect, draft: ViewDraft): ViewDdlAction {
  const isMat = dialect === "postgreSql" && draft.materialized;
  return {
    kind: mode === "create" ? "create" : "replace",
    spec: {
      schema: dialect === "sqlite" ? "main" : draft.schema,
      name: draft.name.trim() || "new_view",
      selectSql: draft.query,
      materialized: isMat,
      withData: isMat ? draft.withData : true,
      algorithm: dialect === "mySql" ? draft.algorithm : null,
      definer: dialect === "mySql" ? (isCurrentUserDefiner(draft.definer) ? null : draft.definer.trim()) : null,
      sqlSecurity: dialect === "mySql" ? draft.securityType : null,
      checkOption: dialect !== "sqlite" && !isMat && draft.checkOption !== "NONE" ? draft.checkOption : null,
      securityInvoker: dialect === "postgreSql" && !isMat ? (draft.securityInvoker ? true : null) : null,
      securityBarrier: dialect === "postgreSql" && !isMat ? (draft.securityBarrier ? true : null) : null,
      comment: dialect === "postgreSql" ? draft.comment : null,
    },
  };
}

export interface ViewConfirmDialogProps {
  dialect: ViewDialect;
  action: ViewDdlAction;
  connectionLabel: string;
  environment?: ConnectionEnvironment;
  readOnlyLock?: boolean;
  busy?: boolean;
  error?: string;
  onConfirm: (effectiveAction: ViewDdlAction) => void;
  onCancel: () => void;
}

export function ViewConfirmDialog({
  dialect,
  action,
  connectionLabel,
  environment,
  readOnlyLock,
  busy = false,
  error,
  onConfirm,
  onCancel,
}: ViewConfirmDialogProps) {
  const { t } = useI18n();
  const [typedName, setTypedName] = useState("");
  const [cascade, setCascade] = useState(action.kind === "drop" ? Boolean(action.cascade) : false);
  const [concurrently, setConcurrently] = useState(
    action.kind === "refreshMaterialized" ? Boolean(action.concurrently) : false,
  );
  const titleId = useId();
  const sqlPreviewLabelId = useId();
  const confirmInputId = useId();

  const effectiveAction = useMemo<ViewDdlAction>(() => {
    if (action.kind === "drop" && dialect === "postgreSql") {
      return { ...action, cascade };
    }
    if (action.kind === "refreshMaterialized") {
      return { ...action, concurrently };
    }
    return action;
  }, [action, cascade, concurrently, dialect]);

  const sqlPreview = useMemo(() => buildViewDdl(dialect, effectiveAction), [dialect, effectiveAction]);
  const isDrop = effectiveAction.kind === "drop";
  const isProd = environment === "production";
  const targetViewName = effectiveAction.kind === "create" || effectiveAction.kind === "replace"
    ? effectiveAction.spec.name
    : effectiveAction.name;
  const requiresTypedName = isDrop && isProd;
  const canConfirm = !busy && !readOnlyLock && (!requiresTypedName || typedName.trim() === targetViewName);

  const title = effectiveAction.kind === "create"
    ? t("viewDesigner.confirm.createTitle")
    : effectiveAction.kind === "replace"
      ? t("viewDesigner.confirm.replaceTitle")
      : effectiveAction.kind === "refreshMaterialized"
        ? t("viewDesigner.confirm.refreshTitle")
        : effectiveAction.materialized
          ? t("viewDesigner.confirm.dropMaterializedTitle")
          : t("viewDesigner.confirm.dropTitle");

  const targetSchema = effectiveAction.kind === "create" || effectiveAction.kind === "replace"
    ? effectiveAction.spec.schema
    : effectiveAction.schema;
  const qualifiedViewName = `${targetSchema}.${targetViewName}`;

  return (
    <ModalSurface labelledBy={titleId} onDismiss={busy ? () => {} : onCancel}>
      <div className="db-workbench-dialog-backdrop" role="presentation">
        <section
          className="obj-confirm-dialog ds-surface"
          aria-labelledby={titleId}
          data-danger={isDrop ? "true" : undefined}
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
              <span className="obj-confirm-icon" data-danger={(isDrop || isProd) ? "true" : undefined} aria-hidden="true">
                <ActionIcon name={isDrop || isProd ? "warning" : "copy"} />
              </span>
              <div className="obj-confirm-heading">
                <div className="obj-confirm-title-row">
                  <h3 id={titleId}>{title}</h3>
                  <ConnectionEnvironmentBadge environment={environment} readOnlyLock={readOnlyLock} compact />
                </div>
                <dl className="obj-confirm-meta-card">
                  <div>
                    <dt>{t("viewDesigner.confirm.connection")}</dt>
                    <dd>{connectionLabel}</dd>
                  </div>
                  <div>
                    <dt>{t("viewDesigner.viewName")}</dt>
                    <dd><code>{qualifiedViewName}</code></dd>
                  </div>
                </dl>
              </div>
            </header>
            {isProd ? (
              <div className="obj-designer-banner" data-tone="danger" role="alert">
                <ActionIcon name="warning" />
                <span>{t("viewDesigner.confirm.prodWarning")}</span>
              </div>
            ) : null}
            {dialect === "postgreSql" && effectiveAction.kind === "drop" ? (
              <label className="obj-hig-check">
                <input
                  type="checkbox"
                  checked={cascade}
                  disabled={busy}
                  onChange={(event) => setCascade(event.target.checked)}
                />
                <span>{t("viewDesigner.confirm.cascadeOption")}</span>
              </label>
            ) : null}
            {dialect === "postgreSql" && effectiveAction.kind === "refreshMaterialized" ? (
              <label className="obj-hig-check">
                <input
                  type="checkbox"
                  checked={concurrently}
                  disabled={busy}
                  onChange={(event) => setConcurrently(event.target.checked)}
                />
                <span>{t("viewDesigner.refreshConcurrently")}</span>
              </label>
            ) : null}
            <div className="obj-confirm-field">
              <span id={sqlPreviewLabelId} className="obj-confirm-field-label">{t("viewDesigner.confirm.sqlPreview")}</span>
              <pre className="obj-confirm-sql" aria-labelledby={sqlPreviewLabelId} tabIndex={0}>{sqlPreview}</pre>
            </div>
            {requiresTypedName ? (
              <div className="obj-confirm-prod-gate">
                <label htmlFor={confirmInputId}>
                  {t("viewDesigner.confirm.dropProdPrompt", { value0: targetViewName })}
                </label>
                <input
                  id={confirmInputId}
                  type="text"
                  value={typedName}
                  disabled={busy}
                  placeholder={t("viewDesigner.confirm.dropProdPlaceholder", { value0: targetViewName })}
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
                className={isDrop ? "ds-danger" : "ds-primary"}
                disabled={!canConfirm}
              >
                {busy
                  ? t("viewDesigner.confirm.running")
                  : isDrop
                    ? t("viewDesigner.confirm.dropApply")
                    : t("viewDesigner.confirm.apply")}
              </button>
            </div>
          </form>
          <DialogGrip windowKey="view-sql" />
        </section>
      </div>
    </ModalSurface>
  );
}

export interface ViewDesignerProps {
  editSession?: ViewEditSession;
  mode: "create" | "edit";
  platform: NodalStudioPlatform;
  snapshot: DatabaseSnapshot;
  schema: string;
  view?: ViewDefinition;
  defaultMaterialized?: boolean;
  ddlTarget?: SchemaDdlTarget;
  connectionName?: string;
  connectionEnvironment?: ConnectionEnvironment;
  readOnlyLock: boolean;
  historyPreview?: boolean;
  runtimeKind?: "desktop" | "web";
  onDirtyChange?: (dirty: boolean) => void;
  onOpenViewData?: () => void;
  onOpenSqlTab?: (sql: string, title?: string) => void;
  onDdlCommitted?: (target: SchemaDdlTarget, capture?: CaptureSnapshotResult) => void;
  onViewCreated?: (key: ObjectKey, createdView?: ViewDefinition) => void;
  onViewDropped?: (key: ObjectKey) => void;
  onSelectObject?: (key: ObjectKey) => void;
  onSelectTable?: (table: TableDefinition) => void;
}

export function ViewDesigner({
  editSession,
  mode,
  platform,
  snapshot,
  schema,
  view,
  defaultMaterialized = false,
  ddlTarget,
  connectionName,
  connectionEnvironment,
  readOnlyLock,
  historyPreview = false,
  runtimeKind = "desktop",
  onDirtyChange,
  onOpenViewData,
  onOpenSqlTab,
  onDdlCommitted,
  onViewCreated,
  onViewDropped,
  onSelectObject,
  onSelectTable,
}: ViewDesignerProps) {
  const { t } = useI18n();
  const dialect: ViewDialect = snapshot.database.databaseType;
  const initialDraft = useMemo(
    () => createInitialViewDraft(mode, dialect, schema, view, defaultMaterialized),
    [defaultMaterialized, dialect, mode, schema, view],
  );
  const [localSession] = useState(() => editSession ?? createViewEditSession());
  const session = editSession ?? localSession;
  const { pending, editor, activeTab: selectedTab, wrap, executing, feedback } = useStore(session);
  const activeTab = selectedTab === "dependencies" && !view ? "editor" : selectedTab;
  const draft = pending?.draft ?? initialDraft;
  const dirty = Boolean(pending);
  const [copyFeedback, setCopyFeedback] = useState<WorkspaceNotificationMessage>();
  const setFeedback = (value: typeof feedback) => session.setState({ feedback: value });
  const [refreshConcurrently, setRefreshConcurrently] = useState(false);

  const nameInputId = useId();
  const schemaSelectId = useId();
  const algorithmId = useId();
  const definerId = useId();
  const securityId = useId();
  const checkOptionId = useId();
  const securityInvokerId = useId();
  const securityInvokerHelpId = useId();
  const securityBarrierId = useId();
  const securityBarrierHelpId = useId();
  const withDataId = useId();
  const commentId = useId();

  const isWeb = runtimeKind === "web";
  const matchingTarget = ddlTarget?.databaseType === dialect && ddlTarget.sourceId === snapshot.sourceId ? ddlTarget : undefined;
  const target = useMemo(() => matchingTarget && schemaDdlTargetKey(matchingTarget), [matchingTarget]);
  const missing = mode === "edit" && !view;
  // New snapshots of unrelated tables do not invalidate this editor. A different
  // definition or connection must never inherit an earlier draft's write intent.
  const conflict = Boolean(pending && (missing || (target && target !== pending.target)
    || !sameViewDraft(pending.baseline, initialDraft)));
  const isPgMatviewEdit = dialect === "postgreSql" && mode === "edit" && Boolean(view?.materialized);
  const isReadOnly = isWeb || readOnlyLock || historyPreview || !matchingTarget || missing;
  // PostgreSQL does not support CREATE OR REPLACE MATERIALIZED VIEW; edits require drop + recreate,
  // while Refresh Materialized View and Drop remain available.
  const canEdit = !isReadOnly && !isPgMatviewEdit && !conflict && !executing;

  useLayoutEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // Only a reviewed revision can be saved or discarded, including late editor events.
  const [review, setReview] = useState<{
    action: ViewDdlAction | "reset" | "compare";
    pending: typeof pending;
    target: typeof target;
    initialDraft: ViewDraft;
    connectionEnvironment: typeof connectionEnvironment;
    isReadOnly: boolean;
  }>();
  if (review && (review.pending !== pending || review.target !== target || review.isReadOnly !== isReadOnly
    || review.connectionEnvironment !== connectionEnvironment || !sameViewDraft(review.initialDraft, initialDraft))) {
    setReview(undefined);
  }
  function beginReview(action: ViewDdlAction | "reset" | "compare") {
    if (session.getState().executing) return;
    if (typeof action === "object" && feedback?.tone === "danger") setFeedback(undefined);
    setReview({ action, pending, target, initialDraft, connectionEnvironment, isReadOnly });
  }
  const pendingAction = typeof review?.action === "object" ? review.action : undefined;
  const modalError = pendingAction && feedback?.tone === "danger" ? feedback.message : undefined;

  const validationError = useMemo(() => {
    if (!draft.name.trim()) return t("viewDesigner.validationNameRequired");
    if (!draft.query.trim()) return t("viewDesigner.validationQueryRequired");
    if (dialect === "mySql" && !isValidMySqlDefiner(draft.definer)) {
      return t("viewDesigner.validationDefinerInvalid");
    }
    return undefined;
  }, [dialect, draft, t]);

  const previewAction = useMemo(() => draftToAction(mode, dialect, draft), [dialect, draft, mode]);
  const previewSql = useMemo(() => activeTab === "sql" ? buildViewDdl(dialect, previewAction) : "",
    [activeTab, dialect, previewAction]);

  const definerUser = dialect === "mySql" ? extractDefinerUser(draft.definer) : undefined;
  const showRdsDefinerWarning = Boolean(
    dialect === "mySql"
    && mode === "edit"
    && canEdit
    && definerUser
    && matchingTarget?.databaseType === "mySql"
    && (!matchingTarget.username || definerUser.toLowerCase() !== matchingTarget.username.toLowerCase()),
  );

  const schemaNames = useMemo(() => {
    const names = snapshot.schemas.map((item) => item.name);
    if (draft.schema && !names.includes(draft.schema)) names.unshift(draft.schema);
    return names;
  }, [draft.schema, snapshot.schemas]);

  const connectionLabel = connectionName
    || (matchingTarget
      ? matchingTarget.databaseType === "sqlite"
        ? matchingTarget.filePath
        : `${matchingTarget.username}@${matchingTarget.host}:${matchingTarget.port}/${matchingTarget.database}`
      : snapshot.database.name);

  function patchDraft(patch: Partial<ViewDraft>) {
    if (!canEdit || !target) return;
    session.setState((current) => {
      if (current.executing) return current;
      const previous = current.pending?.draft ?? initialDraft;
      const next = { ...previous, ...patch };
      if (sameViewDraft(next, previous)) return current;
      return {
        pending: sameViewDraft(next, initialDraft)
          ? undefined : { draft: next, baseline: initialDraft, target },
        feedback: undefined,
      };
    });
  }

  async function executeAction(action: ViewDdlAction) {
    const current = session.getState();
    if (!matchingTarget || !target || isReadOnly || conflict || current.executing || current.pending !== pending
      || (action.kind === "drop" && dirty)) return;
    session.setState({ executing: true, feedback: undefined });
    try {
      const receipt = await platform.executeViewDdl(buildViewDdlInput(matchingTarget, action));
      setReview(undefined);
      if (receipt.kind === "refreshed") {
        const captured = receipt.capture.snapshot;
        if (captured.sourceId !== matchingTarget.sourceId || captured.database.databaseType !== dialect
          || captured.database.name !== snapshot.database.name) {
          setFeedback({ tone: "warning", message: t("dbContext.mismatch") });
          return;
        }
        onDdlCommitted?.(matchingTarget, receipt.capture);
      }
      // Never clear a newer draft if the owner changed during the round trip.
      if (session.getState().pending !== pending) return;
      if (receipt.kind === "outcomeUnknown") {
        setFeedback({ tone: "warning", message: t("viewDesigner.feedback.outcomeUnknown") });
        return;
      }
      if (action.kind === "drop") {
        // Only a completed drop may close the executing tab.
        session.setState({ executing: false });
        onViewDropped?.({ kind: "view", schema: action.schema, name: action.name });
      }
      if (receipt.kind === "refreshFailed") {
        setFeedback({ tone: "warning", message: t("viewDesigner.feedback.refreshFailed", { value0: receipt.message }) });
      } else if (action.kind === "create" || action.kind === "replace") {
        const key: ObjectKey = { kind: "view", schema: action.spec.schema, name: action.spec.name };
        const published = receipt.capture.snapshot.schemas.find((item) => item.name === key.schema)
          ?.views.find((item) => item.key.name === key.name);
        session.setState({
          pending: undefined, editor: { current: null },
          committed: published && { view: published, snapshotId: snapshot.id, target },
          feedback: { tone: "positive", message: t(action.kind === "create"
            ? "viewDesigner.feedback.created" : "viewDesigner.feedback.saved", { value0: action.spec.name }) },
        });
        if (action.kind === "create") {
          if (published) onViewCreated?.(key, published);
          else onViewCreated?.(key);
        }
      } else {
        setFeedback({ tone: "positive", message: t(action.kind === "drop"
          ? "viewDesigner.feedback.dropped" : "viewDesigner.feedback.refreshed", { value0: action.name }) });
      }
    } catch (error) {
      setFeedback({ tone: "danger", message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (session.getState().executing) session.setState({ executing: false });
    }
  }

  const tabOptions: readonly { value: ViewDesignerTab; label: string }[] = [
    { value: "editor", label: t("viewDesigner.tab.editor") },
    { value: "advanced", label: t("viewDesigner.tab.advanced") },
    { value: "sql", label: t("viewDesigner.tab.sqlPreview") },
    ...(mode === "edit" && view ? [{ value: "dependencies" as const, label: t("viewDesigner.tab.dependencies") }] : []),
  ];

  const canSave = canEdit && !validationError && (mode === "create" || dirty);
  const displayTitle = mode === "create"
    ? (draft.materialized ? t("viewDesigner.newMaterializedView") : t("viewDesigner.newView"))
    : (view?.key.name ?? draft.name);
  const hasBanners = Boolean(
    isWeb
    || readOnlyLock
    || historyPreview
    || conflict
    || isPgMatviewEdit
    || feedback
    || (canEdit && validationError),
  );

  const dropButton = !isReadOnly && mode === "edit" && view ? (
    <button
      type="button"
      className="obj-btn-danger-subtle"
      disabled={dirty || executing}
      onClick={() => {
        beginReview({
          kind: "drop",
          schema: view.key.schema,
          name: view.key.name,
          materialized: view.materialized,
        });
      }}
    >
      {view.materialized ? t("viewDesigner.dropMaterializedView") : t("viewDesigner.dropView")}
    </button>
  ) : null;

  return (
    <section className="obj-designer ds-surface" aria-label={t("viewDesigner.designerLabel")}>
      <header className="obj-designer-header">
        <div className="obj-designer-identity">
          <span className="obj-designer-icon" aria-hidden="true">
            <ActionIcon name={draft.materialized ? "grid" : "copy"} />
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
          {draft.materialized ? (
            <span className="obj-designer-pill" data-tone="accent">{t("viewDesigner.materialized")}</span>
          ) : null}
          <ConnectionEnvironmentBadge environment={connectionEnvironment} readOnlyLock={readOnlyLock} compact />
        </div>

        <div className="obj-designer-tabs">
          <Segmented
            label={t("viewDesigner.sectionsLabel")}
            value={activeTab}
            options={tabOptions}
            onChange={(next) => session.setState({ activeTab: next })}
          />
        </div>

        <div className="obj-designer-actions">
          {mode === "edit" && view && onOpenViewData ? (
            <button type="button" onClick={onOpenViewData}>
              {t(dirty ? "viewDesigner.publishedData" : "viewDesigner.openData")}
            </button>
          ) : null}
          {!isReadOnly && isPgMatviewEdit && view ? (
            <button
              type="button"
              disabled={executing || conflict}
              onClick={() => {
                beginReview({
                  kind: "refreshMaterialized",
                  schema: view.key.schema,
                  name: view.key.name,
                  concurrently: refreshConcurrently,
                });
              }}
            >
              {t("viewDesigner.refreshShort")}
            </button>
          ) : null}
          {dirty && !historyPreview && !isWeb ? (
            <button
              type="button"
              className="obj-btn-ghost"
              disabled={executing}
              onClick={() => beginReview("reset")}
            >
              {t("viewDesigner.discard")}
            </button>
          ) : null}
          {isPgMatviewEdit ? dropButton : null}
          {!isReadOnly && !isPgMatviewEdit ? (
            <button
              type="button"
              className="ds-primary"
              disabled={!canSave}
              onClick={() => beginReview(previewAction)}
            >
              {mode === "create" ? t("viewDesigner.create") : t("viewDesigner.save")}
            </button>
          ) : null}
        </div>
      </header>

      {mode === "create" ? (
        <div className="obj-designer-create-bar">
          <div className="obj-designer-inline-field">
            <label htmlFor={nameInputId}>{t("viewDesigner.viewName")}</label>
            <input
              id={nameInputId}
              type="text"
              value={draft.name}
              disabled={isReadOnly}
              placeholder={t("viewDesigner.viewNamePlaceholder")}
              onChange={(event) => patchDraft({ name: event.target.value })}
              spellCheck={false}
            />
          </div>
          {dialect === "postgreSql" ? (
            <div className="obj-designer-inline-field">
              <label htmlFor={schemaSelectId}>{t("viewDesigner.schema")}</label>
              <select
                id={schemaSelectId}
                className="ds-select"
                value={draft.schema}
                disabled={isReadOnly}
                onChange={(event) => patchDraft({ schema: event.target.value })}
              >
                {schemaNames.map((item) => (
                  <option key={item} value={item}>{item}</option>
                ))}
              </select>
            </div>
          ) : null}
          {dialect === "postgreSql" ? (
            <label className="obj-hig-switch-inline">
              <input
                type="checkbox"
                className="ds-switch"
                checked={draft.materialized}
                disabled={isReadOnly}
                onChange={(event) => patchDraft({ materialized: event.target.checked })}
              />
              <span>{t("viewDesigner.materializedToggle")}</span>
            </label>
          ) : null}
        </div>
      ) : null}

      {hasBanners ? (
        <div className="obj-designer-banners">
          {isWeb ? (
            <div className="obj-designer-banner" data-tone="info" role="status">
              <ActionIcon name="info" />
              <span>{t("viewDesigner.webReadOnlyBanner")}</span>
            </div>
          ) : readOnlyLock ? (
            <div className="obj-designer-banner" data-tone="info" role="status">
              <ActionIcon name="lock" />
              <span>{t("viewDesigner.readOnlyLockBanner")}</span>
            </div>
          ) : historyPreview ? (
            <div className="obj-designer-banner" data-tone="info" role="status">
              <ActionIcon name="history" />
              <span>{t("viewDesigner.historyPreviewBanner")}</span>
            </div>
          ) : null}
          {isPgMatviewEdit && !isReadOnly ? (
            <div className="obj-designer-banner" data-tone="info" role="status">
              <ActionIcon name="info" />
              <span>{t("viewDesigner.pgMatviewRebuildInfo")}</span>
            </div>
          ) : null}
          {conflict ? (
            <div className="obj-designer-banner" data-tone="warning" role="alert">
              <ActionIcon name="warning" />
              <span>{t(missing ? "viewDesigner.missingDraft" : "viewDesigner.conflict")}</span>
              {view ? (
                <button type="button" onClick={() => beginReview("compare")}>{t("viewDesigner.compare")}</button>
              ) : (
                <button type="button" onClick={() => session.setState({ activeTab: "sql" })}>
                  {t("viewDesigner.tab.sqlPreview")}
                </button>
              )}
            </div>
          ) : null}
          {feedback && !modalError ? (
            <div className="obj-designer-banner" data-tone={feedback.tone} role={feedback.tone === "danger" ? "alert" : "status"}>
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
        {activeTab === "editor" ? (
          <ObjectSqlEditor
            editorHistory={editor}
            dialect={dialect}
            value={draft.query}
            label={t("viewDesigner.queryEditorLabel")}
            placeholderText={t("viewDesigner.queryPlaceholder")}
            wrap={wrap}
            readOnly={!canEdit}
            onChange={(nextQuery) => patchDraft({ query: nextQuery })}
            onToggleWrap={() => session.setState({ wrap: !wrap })}
          />
        ) : null}

        {activeTab === "advanced" ? (
          <div className="obj-designer-form-scroll">
            <div className="obj-designer-form-column">
              {dialect === "mySql" ? (
                <>
                  {showRdsDefinerWarning ? (
                    <div className="obj-designer-banner" data-tone="warning" role="status">
                      <ActionIcon name="warning" />
                      <span>{t("viewDesigner.rdsDefinerWarning", { value0: draft.definer })}</span>
                      <button type="button" onClick={() => patchDraft({ definer: "CURRENT_USER" })}>
                        {t("viewDesigner.useCurrentUser")}
                      </button>
                    </div>
                  ) : null}

                  <div className="obj-hig-section">
                    <p className="obj-hig-section-label">{t("viewDesigner.section.mysqlOptions")}</p>
                    <div className="obj-hig-card">
                      <div className="obj-hig-row">
                        <label className="obj-hig-label" htmlFor={algorithmId}>{t("viewDesigner.algorithm")}</label>
                        <div className="obj-hig-control">
                          <select
                            id={algorithmId}
                            className="ds-select obj-hig-input-sm"
                            value={draft.algorithm}
                            disabled={!canEdit}
                            onChange={(event) => patchDraft({ algorithm: event.target.value as MySqlViewAlgorithm })}
                          >
                            {MYSQL_VIEW_ALGORITHMS.map((alg) => (
                              <option key={alg} value={alg}>{alg}</option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="obj-hig-row">
                        <label className="obj-hig-label" htmlFor={definerId}>{t("viewDesigner.definer")}</label>
                        <div className="obj-hig-control">
                          <input
                            id={definerId}
                            className="obj-hig-input-md"
                            type="text"
                            value={draft.definer}
                            disabled={!canEdit}
                            placeholder={t("viewDesigner.definerPlaceholder")}
                            onChange={(event) => patchDraft({ definer: event.target.value })}
                            spellCheck={false}
                          />
                          {canEdit && !isCurrentUserDefiner(draft.definer) ? (
                            <button type="button" onClick={() => patchDraft({ definer: "CURRENT_USER" })}>
                              {t("viewDesigner.useCurrentUser")}
                            </button>
                          ) : null}
                        </div>
                      </div>

                      <div className="obj-hig-row">
                        <label className="obj-hig-label" htmlFor={securityId}>{t("viewDesigner.sqlSecurity")}</label>
                        <div className="obj-hig-control">
                          <select
                            id={securityId}
                            className="ds-select obj-hig-input-sm"
                            value={draft.securityType}
                            disabled={!canEdit}
                            onChange={(event) => patchDraft({ securityType: event.target.value as SqlSecurityType })}
                          >
                            {SQL_SECURITY_TYPES.map((sec) => (
                              <option key={sec} value={sec}>{sec}</option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="obj-hig-row">
                        <label className="obj-hig-label" htmlFor={checkOptionId}>{t("viewDesigner.checkOption")}</label>
                        <div className="obj-hig-control">
                          <select
                            id={checkOptionId}
                            className="ds-select obj-hig-input-sm"
                            value={draft.checkOption}
                            disabled={!canEdit}
                            onChange={(event) => patchDraft({ checkOption: event.target.value as ViewCheckOption })}
                          >
                            {VIEW_CHECK_OPTIONS.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt === "NONE" ? t("viewDesigner.checkOptionNone") : opt}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </div>
                  </div>

                  {mode === "edit" && view ? (
                    <div className="obj-hig-section">
                      <p className="obj-hig-section-label">{t("viewDesigner.section.properties")}</p>
                      <div className="obj-hig-card">
                        <div className="obj-hig-row">
                          <span className="obj-hig-label">{t("viewDesigner.database")}</span>
                          <div className="obj-hig-control">
                            <span className="obj-hig-mono-badge">{view.key.schema}</span>
                          </div>
                        </div>
                        <div className="obj-hig-row">
                          <span className="obj-hig-label">{t("viewDesigner.sqlSecurity")}</span>
                          <div className="obj-hig-control">
                            <span className="obj-hig-mono-badge">{view.viewMeta?.sqlSecurity || draft.securityType}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : null}

              {dialect === "postgreSql" ? (
                <>
                  <div className="obj-hig-section">
                    <p className="obj-hig-section-label">{t("viewDesigner.section.pgOptions")}</p>
                    <div className="obj-hig-card">
                      <div className="obj-hig-row">
                        <span className="obj-hig-label">{t("viewDesigner.viewKind")}</span>
                        <div className="obj-hig-control">
                          {mode === "create" ? (
                            <div className="obj-hig-radios" role="radiogroup" aria-label={t("viewDesigner.viewKind")}>
                              <label className="obj-hig-check">
                                <input
                                  type="radio"
                                  name="pg-view-kind"
                                  checked={!draft.materialized}
                                  disabled={!canEdit}
                                  onChange={() => patchDraft({ materialized: false })}
                                />
                                <span>{t("viewDesigner.kindRegular")}</span>
                              </label>
                              <label className="obj-hig-check">
                                <input
                                  type="radio"
                                  name="pg-view-kind"
                                  checked={draft.materialized}
                                  disabled={!canEdit}
                                  onChange={() => patchDraft({ materialized: true })}
                                />
                                <span>{t("viewDesigner.kindMaterialized")}</span>
                              </label>
                            </div>
                          ) : (
                            <span className="obj-hig-mono-badge">
                              {draft.materialized ? t("viewDesigner.kindMaterialized") : t("viewDesigner.kindRegular")}
                            </span>
                          )}
                        </div>
                      </div>

                      {!draft.materialized ? (
                        <>
                          <div className="obj-hig-row obj-hig-row-switch">
                            <div className="obj-hig-label-group">
                              <label className="obj-hig-label" htmlFor={securityInvokerId}>
                                {t("viewDesigner.securityInvoker")}
                              </label>
                              <span id={securityInvokerHelpId} className="obj-hig-label-sub">
                                {t("viewDesigner.securityInvokerHelp")}
                              </span>
                            </div>
                            <div className="obj-hig-control obj-hig-control-end">
                              <input
                                id={securityInvokerId}
                                type="checkbox"
                                className="ds-switch"
                                aria-describedby={securityInvokerHelpId}
                                checked={draft.securityInvoker}
                                disabled={!canEdit}
                                onChange={(event) => patchDraft({ securityInvoker: event.target.checked })}
                              />
                            </div>
                          </div>

                          <div className="obj-hig-row obj-hig-row-switch">
                            <div className="obj-hig-label-group">
                              <label className="obj-hig-label" htmlFor={securityBarrierId}>
                                {t("viewDesigner.securityBarrier")}
                              </label>
                              <span id={securityBarrierHelpId} className="obj-hig-label-sub">
                                {t("viewDesigner.securityBarrierHelp")}
                              </span>
                            </div>
                            <div className="obj-hig-control obj-hig-control-end">
                              <input
                                id={securityBarrierId}
                                type="checkbox"
                                className="ds-switch"
                                aria-describedby={securityBarrierHelpId}
                                checked={draft.securityBarrier}
                                disabled={!canEdit}
                                onChange={(event) => patchDraft({ securityBarrier: event.target.checked })}
                              />
                            </div>
                          </div>

                          <div className="obj-hig-row">
                            <label className="obj-hig-label" htmlFor={checkOptionId}>{t("viewDesigner.checkOption")}</label>
                            <div className="obj-hig-control">
                              <select
                                id={checkOptionId}
                                className="ds-select obj-hig-input-sm"
                                value={draft.checkOption}
                                disabled={!canEdit}
                                onChange={(event) => patchDraft({ checkOption: event.target.value as ViewCheckOption })}
                              >
                                {VIEW_CHECK_OPTIONS.map((opt) => (
                                  <option key={opt} value={opt}>
                                    {opt === "NONE" ? t("viewDesigner.checkOptionNone") : opt}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="obj-hig-row obj-hig-row-switch">
                            <label className="obj-hig-label" htmlFor={withDataId}>{t("viewDesigner.withData")}</label>
                            <div className="obj-hig-control obj-hig-control-end">
                              <input
                                id={withDataId}
                                type="checkbox"
                                className="ds-switch"
                                checked={draft.withData}
                                disabled={!canEdit}
                                onChange={(event) => patchDraft({ withData: event.target.checked })}
                              />
                            </div>
                          </div>

                          {mode === "edit" && view && !isReadOnly ? (
                            <div className="obj-hig-row obj-hig-row-top">
                              <span className="obj-hig-label">
                                {t("viewDesigner.refreshMaterialized")}
                                <span className="obj-hig-label-sub">{t("viewDesigner.refreshConcurrentlyHelp")}</span>
                              </span>
                              <div className="obj-hig-control-stack">
                                <label className="obj-hig-check">
                                  <input
                                    type="checkbox"
                                    checked={refreshConcurrently}
                                    onChange={(event) => setRefreshConcurrently(event.target.checked)}
                                  />
                                  <span>{t("viewDesigner.refreshConcurrently")}</span>
                                </label>
                                <div className="obj-hig-control">
                                  <button
                                    type="button"
                                    disabled={executing || conflict}
                                    onClick={() => {
                                      beginReview({
                                        kind: "refreshMaterialized",
                                        schema: view.key.schema,
                                        name: view.key.name,
                                        concurrently: refreshConcurrently,
                                      });
                                    }}
                                  >
                                    {t("viewDesigner.refreshMaterialized")}
                                  </button>
                                </div>
                              </div>
                            </div>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>

                  <div className="obj-hig-section">
                    <p className="obj-hig-section-label">{t("viewDesigner.section.comment")}</p>
                    <div className="obj-hig-card">
                      <div className="obj-hig-row obj-hig-row-top">
                        <label className="obj-hig-label" htmlFor={commentId}>{t("viewDesigner.comment")}</label>
                        <div className="obj-hig-control-stack">
                          <textarea
                            id={commentId}
                            className="obj-hig-textarea"
                            value={draft.comment}
                            disabled={!canEdit}
                            placeholder={t("viewDesigner.commentPlaceholder")}
                            onChange={(event) => patchDraft({ comment: event.target.value })}
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  {mode === "edit" && view ? (
                    <div className="obj-hig-section">
                      <p className="obj-hig-section-label">{t("viewDesigner.section.properties")}</p>
                      <div className="obj-hig-card">
                        <div className="obj-hig-row">
                          <span className="obj-hig-label">{t("viewDesigner.schema")}</span>
                          <div className="obj-hig-control">
                            <span className="obj-hig-mono-badge">{view.key.schema}</span>
                          </div>
                        </div>
                        <div className="obj-hig-row">
                          <span className="obj-hig-label">{t("viewDesigner.viewKind")}</span>
                          <div className="obj-hig-control">
                            <span className="obj-hig-mono-badge">
                              {view.materialized ? t("viewDesigner.kindMaterialized") : t("viewDesigner.kindRegular")}
                            </span>
                          </div>
                        </div>
                      </div>
                      {view.indexes && view.indexes.length > 0 ? (
                        <SchemaIndexDetails indexes={view.indexes} />
                      ) : null}
                    </div>
                  ) : null}
                </>
              ) : null}

              {dialect === "sqlite" ? (
                <div className="obj-hig-section">
                  <p className="obj-hig-section-label">{t("viewDesigner.section.sqliteInfo")}</p>
                  <div className="obj-hig-card">
                    <div className="obj-hig-info-block">
                      <p>{t("viewDesigner.sqliteNoAdvanced")}</p>
                      <p>{t("viewDesigner.sqliteAtomicRebuild")}</p>
                    </div>
                  </div>
                </div>
              ) : null}
              {!isPgMatviewEdit && dropButton ? (
                <div className="obj-hig-section">
                  <p className="obj-hig-section-label">{t("viewDesigner.dropView")}</p>
                  <div className="obj-hig-card">
                    <div className="obj-hig-row obj-hig-row-switch">
                      <span>{t(dirty ? "viewDesigner.dropDirty" : "viewDesigner.dropHint")}</span>
                      {dropButton}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {activeTab === "sql" ? (
          <div className="obj-designer-sql-pane">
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
                          () => setCopyFeedback({ text: t("viewDesigner.copiedDdl"), tone: "success" }),
                          () => setCopyFeedback({ text: t("viewDesigner.copyDdlFailed"), tone: "error" }),
                        );
                    }}
                  >
                    {t("viewDesigner.copyDdl")}
                  </button>
                  {!isWeb && !conflict && onOpenSqlTab ? (
                    <button
                      type="button"
                      onClick={() => onOpenSqlTab(previewSql, `${draft.name.trim() || "view"}.sql`)}
                    >
                      {t("viewDesigner.openInSqlTab")}
                    </button>
                  ) : null}
                </>
              }
            />
          </div>
        ) : null}

        {activeTab === "dependencies" && mode === "edit" && view ? (
          <div className="obj-designer-form-scroll">
            <div className="obj-designer-form-column">
              <ObjectDependencies
                snapshot={snapshot}
                objectKey={view.key}
                onSelect={onSelectObject}
                onSelectTable={onSelectTable}
              />
            </div>
          </div>
        ) : null}
      </div>

      {review?.action === "compare" && conflict && view ? (
        <ModalSurface label={t("viewDesigner.compare")} onDismiss={() => setReview(undefined)}>
          <div className="db-workbench-dialog-backdrop">
            <section className="obj-confirm-dialog ds-surface">
              <div className="obj-confirm-heading">
                <h3>{t("viewDesigner.compare")}</h3>
                <code>{connectionLabel} · {view.key.schema}.{view.key.name}</code>
              </div>
              {([
                ["viewDesigner.currentDefinition", initialDraft],
                ["viewDesigner.draftDefinition", draft],
              ] as const).map(([label, definition]) => (
                <div key={label} className="obj-confirm-field">
                  <span className="obj-confirm-field-label">{t(label)}</span>
                  <pre className="obj-confirm-sql" tabIndex={0} aria-label={t(label)}>
                    {buildViewDdl(dialect, draftToAction("create", dialect, definition))}
                  </pre>
                </div>
              ))}
              <div className="db-workbench-dialog-actions">
                <button type="button" data-modal-focus onClick={() => setReview(undefined)}>{t("business.close")}</button>
              </div>
              <DialogGrip windowKey="view-compare" titleSelector=".obj-confirm-heading" />
            </section>
          </div>
        </ModalSurface>
      ) : null}
      {review?.action === "reset" && dirty ? (
        <ModalSurface label={t("viewDesigner.confirmReset")} onDismiss={() => setReview(undefined)}>
          <div className="db-workbench-dialog-backdrop">
            <section className="db-workbench-dialog ds-surface">
              <h3>{t("viewDesigner.confirmReset")}</h3>
              <p>{t("viewDesigner.resetDetail")}</p>
              <div className="db-workbench-dialog-actions">
                <button type="button" data-modal-focus onClick={() => setReview(undefined)}>{t("business.cancel")}</button>
                <button type="button" className="ds-danger" onClick={() => {
                  const current = session.getState();
                  if (!current.executing && current.pending === review.pending) {
                    session.setState({ pending: undefined, editor: { current: null }, feedback: undefined, activeTab: "editor" });
                  }
                  setReview(undefined);
                }}>{t("viewDesigner.discard")}</button>
              </div>
            </section>
          </div>
        </ModalSurface>
      ) : null}
      {pendingAction && !isReadOnly && !conflict ? (
        <ViewConfirmDialog
          dialect={dialect}
          action={pendingAction}
          connectionLabel={connectionLabel}
          environment={connectionEnvironment}
          readOnlyLock={readOnlyLock}
          busy={executing}
          error={modalError}
          onConfirm={(effectiveAction) => { void executeAction(effectiveAction); }}
          onCancel={() => setReview(undefined)}
        />
      ) : null}
      <WorkspaceNotification message={copyFeedback} onDismiss={() => setCopyFeedback(undefined)} />
    </section>
  );
}
