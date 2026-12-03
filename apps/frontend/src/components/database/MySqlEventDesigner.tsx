import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { Annotation, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { ModalSurface } from "../../design-system/ModalSurface";
import { sqlHighlightStyle } from "../../design-system/sql-highlight";
import { useI18n } from "../../i18n";
import type {
  CaptureSnapshotResult,
  ConnectionEnvironment,
  DatabaseSnapshot,
  MySqlEventAction,
  MySqlEventOnCompletion,
  MySqlEventScheduleSpec,
  MySqlEventTargetStatus,
  NodalStudioPlatform,
  ObjectKey,
  ProgramDefinition,
  TableDefinition,
} from "../../platform/types";
import type { SchemaDdlTarget } from "../../platform/schema-ddl";
import { ActionIcon } from "../ActionIcon";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import { DefinitionReader } from "../ObjectDocument";
import { formatProgramStatus } from "../object-document-model";
import { ObjectDependencies } from "../SchemaProgramDetails";
import { Segmented } from "../Segmented";
import { sqlLanguage } from "../query/sql-validation";
import {
  MYSQL_EVENT_INTERVAL_UNITS,
  buildMySqlEventDdl,
  buildMySqlEventDdlInput,
  extractDefinerUser,
  isCurrentUserDefiner,
  isValidMySqlDefiner,
  mapMySqlEventStatusToTarget,
} from "./mysql-event-sql";
import "./mysql-event-designer.css";

type DesignerTab = "definition" | "schedule" | "properties" | "sql" | "dependencies";

interface EventDraft {
  name: string;
  definer: string;
  status: MySqlEventTargetStatus;
  onCompletion: MySqlEventOnCompletion;
  scheduleKind: "at" | "every";
  atTimestamp: string;
  atIntervalEnabled: boolean;
  atIntervalValue: string;
  atIntervalUnit: string;
  everyValue: string;
  everyField: string;
  startsEnabled: boolean;
  starts: string;
  startsIntervalEnabled: boolean;
  startsIntervalValue: string;
  startsIntervalUnit: string;
  endsEnabled: boolean;
  ends: string;
  endsIntervalEnabled: boolean;
  endsIntervalValue: string;
  endsIntervalUnit: string;
  timeZone: string;
  comment: string;
  body: string;
}

const syncBodyAnnotation = Annotation.define<boolean>();

function createInitialDraft(mode: "create" | "edit", event?: ProgramDefinition): EventDraft {
  if (mode === "create" || !event) {
    return {
      name: "",
      definer: "CURRENT_USER",
      status: "ENABLE",
      onCompletion: "NOT PRESERVE",
      scheduleKind: "every",
      atTimestamp: "",
      atIntervalEnabled: false,
      atIntervalValue: "1",
      atIntervalUnit: "HOUR",
      everyValue: "1",
      everyField: "DAY",
      startsEnabled: false,
      starts: "",
      startsIntervalEnabled: false,
      startsIntervalValue: "1",
      startsIntervalUnit: "HOUR",
      endsEnabled: false,
      ends: "",
      endsIntervalEnabled: false,
      endsIntervalValue: "1",
      endsIntervalUnit: "HOUR",
      timeZone: "",
      comment: "",
      body: "BEGIN\n  \nEND",
    };
  }
  const meta = event.eventMeta;
  const scheduleKind: "at" | "every" = meta?.scheduleType === "ONE TIME" ? "at" : "every";
  return {
    name: event.key.name,
    definer: meta?.definer ?? (event.owner || "CURRENT_USER"),
    status: mapMySqlEventStatusToTarget(meta?.status ?? event.enabled),
    onCompletion: meta?.onCompletion ?? "NOT PRESERVE",
    scheduleKind,
    atTimestamp: meta?.executeAt ?? "",
    atIntervalEnabled: false,
    atIntervalValue: "1",
    atIntervalUnit: "HOUR",
    everyValue: meta?.intervalValue ?? "1",
    everyField: meta?.intervalField ?? "DAY",
    startsEnabled: Boolean(meta?.starts),
    starts: meta?.starts ?? "",
    startsIntervalEnabled: false,
    startsIntervalValue: "1",
    startsIntervalUnit: "HOUR",
    endsEnabled: Boolean(meta?.ends),
    ends: meta?.ends ?? "",
    endsIntervalEnabled: false,
    endsIntervalValue: "1",
    endsIntervalUnit: "HOUR",
    timeZone: meta?.timeZone ?? "SYSTEM",
    comment: meta?.comment ?? "",
    body: meta ? (meta.body ?? "") : (event.definition ?? ""),
  };
}

function draftToSchedule(draft: EventDraft): MySqlEventScheduleSpec {
  if (draft.scheduleKind === "at") {
    return {
      kind: "at",
      timestamp: draft.atTimestamp.trim(),
      interval: draft.atIntervalEnabled && draft.atIntervalValue.trim()
        ? { value: draft.atIntervalValue.trim(), unit: draft.atIntervalUnit }
        : null,
    };
  }
  return {
    kind: "every",
    intervalValue: draft.everyValue.trim(),
    intervalField: draft.everyField,
    starts: draft.startsEnabled && draft.starts.trim() ? draft.starts.trim() : null,
    startsInterval: draft.startsEnabled && draft.startsIntervalEnabled && draft.startsIntervalValue.trim()
      ? { value: draft.startsIntervalValue.trim(), unit: draft.startsIntervalUnit }
      : null,
    ends: draft.endsEnabled && draft.ends.trim() ? draft.ends.trim() : null,
    endsInterval: draft.endsEnabled && draft.endsIntervalEnabled && draft.endsIntervalValue.trim()
      ? { value: draft.endsIntervalValue.trim(), unit: draft.endsIntervalUnit }
      : null,
  };
}

function draftToAction(mode: "create" | "edit", schema: string, draft: EventDraft): MySqlEventAction {
  return {
    kind: mode === "create" ? "create" : "alter",
    spec: {
      schema,
      name: draft.name.trim() || "new_event",
      definer: isCurrentUserDefiner(draft.definer) ? null : draft.definer.trim(),
      schedule: draftToSchedule(draft),
      onCompletion: draft.onCompletion,
      status: draft.status,
      comment: draft.comment,
      body: draft.body,
      timeZone: draft.timeZone.trim() || null,
    },
  };
}

export interface MySqlEventConfirmDialogProps {
  action: MySqlEventAction;
  connectionLabel: string;
  environment?: ConnectionEnvironment;
  readOnlyLock?: boolean;
  busy?: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function MySqlEventConfirmDialog({
  action,
  connectionLabel,
  environment,
  readOnlyLock,
  busy = false,
  error,
  onConfirm,
  onCancel,
}: MySqlEventConfirmDialogProps) {
  const { t } = useI18n();
  const [typedName, setTypedName] = useState("");
  const titleId = useId();
  const sqlPreviewLabelId = useId();
  const confirmInputId = useId();
  const sqlPreview = useMemo(() => buildMySqlEventDdl(action), [action]);
  const isDrop = action.kind === "drop";
  const isProd = environment === "production";
  const targetEventName = action.kind === "create" || action.kind === "alter" ? action.spec.name : action.name;
  const requiresTypedName = isDrop && isProd;
  const canConfirm = !busy && !readOnlyLock && (!requiresTypedName || typedName.trim() === targetEventName);

  const title = action.kind === "create"
    ? t("mysqlEvent.confirm.createTitle")
    : action.kind === "alter"
      ? t("mysqlEvent.confirm.alterTitle")
      : action.kind === "setStatus"
        ? t("mysqlEvent.confirm.setStatusTitle")
        : t("mysqlEvent.confirm.dropTitle");

  return (
    <ModalSurface labelledBy={titleId} onDismiss={busy ? () => {} : onCancel}>
      <div className="db-workbench-dialog-backdrop" role="presentation">
        <section
          className="mysql-event-confirm-dialog ds-surface"
          aria-labelledby={titleId}
          data-danger={isDrop ? "true" : undefined}
          data-environment={environment || undefined}
        >
          <form
            className="mysql-event-confirm-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (canConfirm) onConfirm();
            }}
          >
            <header className="mysql-event-confirm-header">
              <h3 id={titleId}>{title}</h3>
              <ConnectionEnvironmentBadge environment={environment} readOnlyLock={readOnlyLock} />
            </header>
            <div className="mysql-event-confirm-meta">
              <span>{t("mysqlEvent.confirm.connection")}:</span>
              <strong>{connectionLabel}</strong>
            </div>
            {isProd ? (
              <div className="mysql-event-banner" data-tone="danger" role="alert">
                <ActionIcon name="warning" />
                <span>{t("mysqlEvent.confirm.prodWarning")}</span>
              </div>
            ) : null}
            <div className="mysql-event-field">
              <span id={sqlPreviewLabelId} className="mysql-event-field-label">{t("mysqlEvent.confirm.sqlPreview")}</span>
              <pre className="mysql-event-confirm-sql" aria-labelledby={sqlPreviewLabelId} tabIndex={0}>{sqlPreview}</pre>
            </div>
            {requiresTypedName ? (
              <div className="mysql-event-prod-confirm">
                <label htmlFor={confirmInputId}>
                  {t("mysqlEvent.confirm.dropProdPrompt", { value0: targetEventName })}
                </label>
                <input
                  id={confirmInputId}
                  type="text"
                  value={typedName}
                  disabled={busy}
                  placeholder={t("mysqlEvent.confirm.dropProdPlaceholder", { value0: targetEventName })}
                  onChange={(event) => setTypedName(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
            ) : null}
            {error ? (
              <div className="mysql-event-banner" data-tone="danger" role="alert">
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
                  ? t("mysqlEvent.confirm.running")
                  : isDrop
                    ? t("mysqlEvent.confirm.dropApply")
                    : t("mysqlEvent.confirm.apply")}
              </button>
            </div>
          </form>
        </section>
      </div>
    </ModalSurface>
  );
}

function MySqlBodyEditor({
  value,
  wrap,
  readOnly,
  onChange,
}: {
  value: string;
  wrap: boolean;
  readOnly: boolean;
  onChange: (next: string) => void;
}) {
  const { t } = useI18n();
  const label = t("mysqlEvent.bodyEditorLabel");
  const placeholderText = t("mysqlEvent.bodyPlaceholder");
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | undefined>(undefined);
  const initialValueRef = useRef(value);
  const [search, setSearch] = useState("");
  const [notFound, setNotFound] = useState(false);

  const reportChange = useEffectEvent((next: string) => {
    onChange(next);
  });

  useEffect(() => {
    if (!hostRef.current) return;
    const editor = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: initialValueRef.current,
        extensions: [
          lineNumbers(),
          sqlLanguage("mySql"),
          syntaxHighlighting(sqlHighlightStyle),
          history(),
          placeholder(placeholderText),
          keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          ...(wrap ? [EditorView.lineWrapping] : []),
          EditorView.contentAttributes.of({
            "aria-label": label,
            role: "textbox",
            ...(readOnly ? { "aria-readonly": "true" } : {}),
          }),
          EditorView.updateListener.of((update) => {
            if (update.transactions.some((tr) => tr.docChanged && !tr.annotation(syncBodyAnnotation))) {
              reportChange(update.state.doc.toString());
            }
          }),
          EditorView.theme({
            "&": { height: "100%", color: "var(--ds-text)", backgroundColor: "var(--ds-field)" },
            ".cm-scroller": { overflow: "auto", fontFamily: "var(--ds-font-mono)" },
            ".cm-content": { minHeight: "100%", padding: "8px 0", caretColor: "var(--ds-accent)" },
            ".cm-gutters": { backgroundColor: "var(--ds-window)", color: "var(--ds-secondary)", borderColor: "var(--ds-separator)" },
          }),
        ],
      }),
    });
    viewRef.current = editor;
    return () => {
      editor.destroy();
      viewRef.current = undefined;
    };
  }, [label, placeholderText, readOnly, wrap]);

  useLayoutEffect(() => {
    initialValueRef.current = value;
    const editor = viewRef.current;
    if (!editor || editor.state.doc.toString() === value) return;
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: value },
      annotations: syncBodyAnnotation.of(true),
    });
  }, [value]);

  function findNext() {
    const editor = viewRef.current;
    if (!editor || !search) return;
    const docText = editor.state.doc.toString().toLocaleLowerCase();
    const needle = search.toLocaleLowerCase();
    const start = editor.state.selection.main.to;
    const next = docText.indexOf(needle, start);
    const from = next < 0 ? docText.indexOf(needle) : next;
    setNotFound(from < 0);
    if (from >= 0) {
      editor.dispatch({
        selection: { anchor: from, head: from + search.length },
        effects: EditorView.scrollIntoView(from, { y: "center" }),
      });
    }
  }

  return (
    <div className="mysql-event-definition-pane">
      <form
        className="mysql-event-editor-search"
        onSubmit={(event) => {
          event.preventDefault();
          findNext();
        }}
      >
        <input
          type="search"
          aria-label={t("document.search")}
          placeholder={t("document.search")}
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setNotFound(false);
          }}
        />
        <button type="submit" disabled={!search}>{t("document.findNext")}</button>
        {notFound ? <span role="status">{t("document.noMatch")}</span> : null}
      </form>
      <div className="mysql-event-editor-host" ref={hostRef} />
    </div>
  );
}

export interface MySqlEventDesignerProps {
  mode: "create" | "edit";
  platform: NodalStudioPlatform;
  snapshot: DatabaseSnapshot;
  schema: string;
  event?: ProgramDefinition;
  ddlTarget?: SchemaDdlTarget;
  connectionName?: string;
  connectionEnvironment?: ConnectionEnvironment;
  readOnlyLock: boolean;
  historyPreview?: boolean;
  runtimeKind?: "desktop" | "web";
  onDirtyChange?: (dirty: boolean) => void;
  onClose?: () => void;
  onOpenSqlTab?: (sql: string, title?: string) => void;
  onDdlCommitted?: (target: SchemaDdlTarget, capture?: CaptureSnapshotResult) => void;
  onEventCreated?: (key: ObjectKey, createdEvent?: ProgramDefinition) => void;
  onEventDropped?: (key: ObjectKey) => void;
  onSelectObject?: (key: ObjectKey) => void;
  onSelectTable?: (table: TableDefinition) => void;
}

export function MySqlEventDesigner({
  mode,
  platform,
  snapshot,
  schema,
  event,
  ddlTarget,
  connectionName,
  connectionEnvironment,
  readOnlyLock,
  historyPreview = false,
  runtimeKind = "desktop",
  onDirtyChange,
  onOpenSqlTab,
  onDdlCommitted,
  onEventCreated,
  onEventDropped,
  onSelectObject,
  onSelectTable,
}: MySqlEventDesignerProps) {
  const { t } = useI18n();
  const initialDraft = useMemo(() => createInitialDraft(mode, event), [mode, event]);
  const [baseline, setBaseline] = useState<EventDraft>(initialDraft);
  const [draft, setDraft] = useState<EventDraft>(initialDraft);
  const [activeTab, setActiveTab] = useState<DesignerTab>("definition");
  const [wrap, setWrap] = useState(true);
  const [schedulerState, setSchedulerState] = useState<{ key: string; status: string } | undefined>();
  const [copyFeedback, setCopyFeedback] = useState<string>("");
  const [pendingAction, setPendingAction] = useState<MySqlEventAction | undefined>();
  const [executing, setExecuting] = useState(false);
  const [modalError, setModalError] = useState<string | undefined>();
  const [feedback, setFeedback] = useState<{ tone: "positive" | "warning" | "danger"; message: string } | undefined>();

  const nameInputId = useId();
  const definerInputId = useId();
  const statusSelectId = useId();
  const onCompletionSelectId = useId();
  const atTimestampId = useId();
  const atIntervalValueId = useId();
  const atIntervalUnitId = useId();
  const everyValueId = useId();
  const everyUnitId = useId();
  const startsId = useId();
  const startsIntervalValueId = useId();
  const startsIntervalUnitId = useId();
  const endsId = useId();
  const endsIntervalValueId = useId();
  const endsIntervalUnitId = useId();
  const timeZoneId = useId();
  const commentId = useId();

  const isWeb = runtimeKind === "web";
  const mysqlTarget = ddlTarget?.databaseType === "mySql" ? ddlTarget : undefined;
  const legacyMetaMissing = mode === "edit" && Boolean(event) && !event?.eventMeta;
  const bodyUnavailable = mode === "edit" && Boolean(event?.eventMeta) && event!.eventMeta!.body == null;
  const isReadOnly = isWeb || readOnlyLock || historyPreview || !mysqlTarget;
  const canEdit = !isReadOnly && !bodyUnavailable && !legacyMetaMissing;

  const dirty = useMemo(
    () => canEdit && JSON.stringify(draft) !== JSON.stringify(baseline),
    [baseline, canEdit, draft],
  );
  const dirtyRef = useRef(dirty);
  useLayoutEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  // Separate target object identity from snapshot.id so post-save feedback and dirty edits
  // survive snapshot refreshes for the same event.
  const targetIdentity = `${mode}:${schema}:${event?.key.name ?? ""}`;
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
      }
    }
  }, [initialDraft, snapshot.id, targetIdentity]);

  const schedulerQueryKey = `${snapshot.sourceId}:${snapshot.id}`;
  useEffect(() => {
    if (isWeb || historyPreview) return;
    let cancelled = false;
    void platform.getMySqlEventSchedulerStatus(snapshot.sourceId).then(
      (result) => {
        if (!cancelled) setSchedulerState({ key: schedulerQueryKey, status: result.status });
      },
      () => {
        if (!cancelled) setSchedulerState(undefined);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [historyPreview, isWeb, platform, schedulerQueryKey, snapshot.sourceId]);

  const schedulerStatus = !isWeb && !historyPreview && schedulerState?.key === schedulerQueryKey ? schedulerState.status : undefined;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const validationError = useMemo(() => {
    if (!draft.name.trim()) return t("mysqlEvent.validationNameRequired");
    if (!isValidMySqlDefiner(draft.definer)) return t("mysqlEvent.validationDefinerInvalid");
    if (!bodyUnavailable && !legacyMetaMissing && !draft.body.trim()) return t("mysqlEvent.validationBodyRequired");
    if (draft.scheduleKind === "at" && !draft.atTimestamp.trim()) {
      return t("mysqlEvent.validationExecuteAtRequired");
    }
    if (draft.scheduleKind === "every" && !draft.everyValue.trim()) {
      return t("mysqlEvent.validationIntervalRequired");
    }
    return undefined;
  }, [bodyUnavailable, draft, legacyMetaMissing, t]);

  const previewAction = useMemo(() => draftToAction(mode, schema, draft), [draft, mode, schema]);
  const previewSql = useMemo(() => buildMySqlEventDdl(previewAction), [previewAction]);

  const normalizedScheduler = schedulerStatus?.trim().toUpperCase();
  const schedulerIsOff = normalizedScheduler === "OFF" || normalizedScheduler === "DISABLED";
  const schedulerIsOn = normalizedScheduler === "ON";

  const definerUser = extractDefinerUser(draft.definer);
  const showRdsDefinerWarning = Boolean(
    mode === "edit"
    && canEdit
    && definerUser
    && (!mysqlTarget?.username || definerUser.toLowerCase() !== mysqlTarget.username.toLowerCase()),
  );

  const currentStatusRaw = event?.eventMeta?.status ?? event?.enabled;
  const currentTargetStatus = mapMySqlEventStatusToTarget(currentStatusRaw);
  const nextToggleStatus: MySqlEventTargetStatus = currentTargetStatus === "ENABLE" ? "DISABLE" : "ENABLE";

  const connectionLabel = connectionName
    || (mysqlTarget ? `${mysqlTarget.username}@${mysqlTarget.host}:${mysqlTarget.port}/${mysqlTarget.database}` : snapshot.database.name);

  function patchDraft(patch: Partial<EventDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
  }

  async function executePendingAction() {
    if (!pendingAction || !mysqlTarget) return;
    setExecuting(true);
    setModalError(undefined);
    try {
      const receipt = await platform.executeMySqlEventDdl(buildMySqlEventDdlInput(mysqlTarget, pendingAction));
      if (receipt.kind === "refreshed") {
        syncNextSnapshotRef.current = true;
        onDdlCommitted?.(mysqlTarget, receipt.capture);
        if (pendingAction.kind === "create") {
          preserveFeedbackOnNextTransitionRef.current = true;
          const createdKey: ObjectKey = {
            kind: "event",
            schema: pendingAction.spec.schema,
            name: pendingAction.spec.name,
          };
          const createdEvent = receipt.capture?.snapshot.schemas
            .find((item) => item.name === createdKey.schema)
            ?.programs?.find((program) => program.key.kind === "event" && program.key.name === createdKey.name);
          setBaseline(draft);
          onDirtyChange?.(false);
          setFeedback({ tone: "positive", message: t("mysqlEvent.feedback.created", { value0: pendingAction.spec.name }) });
          if (createdEvent) onEventCreated?.(createdKey, createdEvent);
          else onEventCreated?.(createdKey);
        } else if (pendingAction.kind === "alter") {
          setBaseline(draft);
          onDirtyChange?.(false);
          setFeedback({ tone: "positive", message: t("mysqlEvent.feedback.saved", { value0: pendingAction.spec.name }) });
        } else if (pendingAction.kind === "setStatus") {
          setFeedback({
            tone: "positive",
            message: t("mysqlEvent.feedback.statusUpdated", { value0: pendingAction.name, value1: pendingAction.status }),
          });
        } else if (pendingAction.kind === "drop") {
          onDirtyChange?.(false);
          setFeedback({ tone: "positive", message: t("mysqlEvent.feedback.dropped", { value0: pendingAction.name }) });
          onEventDropped?.({ kind: "event", schema: pendingAction.schema, name: pendingAction.name });
        }
        setPendingAction(undefined);
      } else if (receipt.kind === "refreshFailed") {
        setFeedback({ tone: "warning", message: t("mysqlEvent.feedback.refreshFailed", { value0: receipt.message }) });
        setPendingAction(undefined);
        if (pendingAction.kind === "drop") {
          onDirtyChange?.(false);
          onEventDropped?.({ kind: "event", schema: pendingAction.schema, name: pendingAction.name });
        }
      } else {
        setFeedback({ tone: "warning", message: t("mysqlEvent.feedback.outcomeUnknown") });
        setPendingAction(undefined);
      }
    } catch (error) {
      setModalError(error instanceof Error ? error.message : String(error));
    } finally {
      setExecuting(false);
    }
  }

  const tabOptions: readonly { value: DesignerTab; label: string }[] = [
    { value: "definition", label: t("mysqlEvent.tab.definition") },
    { value: "schedule", label: t("mysqlEvent.tab.schedule") },
    { value: "properties", label: t("mysqlEvent.tab.properties") },
    { value: "sql", label: t("mysqlEvent.tab.sqlPreview") },
    ...(mode === "edit" && event ? [{ value: "dependencies" as const, label: t("mysqlEvent.tab.dependencies") }] : []),
  ];

  const canSave = canEdit && !validationError && (mode === "create" || dirty);

  return (
    <section className="mysql-event-designer ds-surface" aria-label={t("mysqlEvent.designerLabel")}>
      <header className="mysql-event-header">
        <div className="mysql-event-title-block">
          <div className="mysql-event-title-row">
            <h2>{mode === "create" ? t("mysqlEvent.newEvent") : (event?.key.name ?? draft.name)}</h2>
            <span className="mysql-event-schema-pill">{schema}</span>
            <ConnectionEnvironmentBadge environment={connectionEnvironment} readOnlyLock={readOnlyLock} compact />
            {normalizedScheduler ? (
              <span
                className="mysql-event-scheduler-pill"
                data-state={schedulerIsOn ? "on" : schedulerIsOff ? "off" : "unknown"}
              >
                {t("mysqlEvent.schedulerPill", { value0: normalizedScheduler })}
              </span>
            ) : null}
          </div>
          {mode === "create" ? (
            <div className="mysql-event-name-input-row">
              <label htmlFor={nameInputId}>{t("mysqlEvent.eventName")}</label>
              <input
                id={nameInputId}
                type="text"
                value={draft.name}
                disabled={isReadOnly}
                placeholder={t("mysqlEvent.eventNamePlaceholder")}
                onChange={(e) => patchDraft({ name: e.target.value })}
                spellCheck={false}
              />
            </div>
          ) : null}
        </div>

        <div className="mysql-event-header-actions">
          {!isReadOnly && mode === "edit" && (bodyUnavailable || legacyMetaMissing) && event ? (
            <button
              type="button"
              onClick={() => {
                setModalError(undefined);
                setPendingAction({
                  kind: "setStatus",
                  schema,
                  name: event.key.name,
                  status: nextToggleStatus,
                });
              }}
            >
              {nextToggleStatus === "ENABLE" ? t("mysqlEvent.enableEvent") : t("mysqlEvent.disableEvent")}
            </button>
          ) : null}
          {!isReadOnly && dirty ? (
            <button
              type="button"
              onClick={() => {
                setDraft(baseline);
                setFeedback(undefined);
              }}
            >
              {t("mysqlEvent.discard")}
            </button>
          ) : null}
          {!isReadOnly && !bodyUnavailable && !legacyMetaMissing ? (
            <button
              type="button"
              className="ds-primary"
              disabled={!canSave}
              onClick={() => {
                setModalError(undefined);
                setPendingAction(previewAction);
              }}
            >
              {mode === "create" ? t("mysqlEvent.create") : t("mysqlEvent.save")}
            </button>
          ) : null}
          {!isReadOnly && mode === "edit" && event ? (
            <button
              type="button"
              className="ds-danger"
              onClick={() => {
                setModalError(undefined);
                setPendingAction({ kind: "drop", schema, name: event.key.name });
              }}
            >
              {t("mysqlEvent.dropEvent")}
            </button>
          ) : null}
        </div>
      </header>

      <div className="mysql-event-banners">
        {schedulerIsOff && normalizedScheduler ? (
          <div className="mysql-event-banner" data-tone="warning" role="alert">
            <ActionIcon name="warning" />
            <span>{t("mysqlEvent.schedulerOffWarning", { value0: normalizedScheduler })}</span>
          </div>
        ) : null}
        {legacyMetaMissing ? (
          <div className="mysql-event-banner" data-tone="warning" role="alert">
            <ActionIcon name="warning" />
            <span>{t("mysqlEvent.legacyMetaMissingBanner")}</span>
          </div>
        ) : null}
        {bodyUnavailable ? (
          <div className="mysql-event-banner" data-tone="warning" role="alert">
            <ActionIcon name="lock" />
            <span>{t("mysqlEvent.bodyUnavailableBanner")}</span>
          </div>
        ) : null}
        {isWeb ? (
          <div className="mysql-event-banner" data-tone="info" role="status">
            <ActionIcon name="info" />
            <span>{t("mysqlEvent.webReadOnlyBanner")}</span>
          </div>
        ) : readOnlyLock ? (
          <div className="mysql-event-banner" data-tone="info" role="status">
            <ActionIcon name="lock" />
            <span>{t("mysqlEvent.readOnlyLockBanner")}</span>
          </div>
        ) : historyPreview ? (
          <div className="mysql-event-banner" data-tone="info" role="status">
            <ActionIcon name="history" />
            <span>{t("mysqlEvent.historyPreviewBanner")}</span>
          </div>
        ) : null}
        {feedback ? (
          <div className="mysql-event-banner" data-tone={feedback.tone} role="status">
            <ActionIcon name={feedback.tone === "positive" ? "check" : "warning"} />
            <span>{feedback.message}</span>
          </div>
        ) : null}
        {canEdit && validationError ? (
          <div className="mysql-event-banner" data-tone="warning" role="status">
            <ActionIcon name="warning" />
            <span>{validationError}</span>
          </div>
        ) : null}
      </div>

      <div className="mysql-event-tabs-bar">
        <Segmented
          label={t("mysqlEvent.sectionsLabel")}
          value={activeTab}
          options={tabOptions}
          onChange={setActiveTab}
        />
        <div className="mysql-event-tab-actions">
          {activeTab === "definition" && !bodyUnavailable ? (
            <button type="button" aria-pressed={wrap} onClick={() => setWrap((current) => !current)}>
              {t("document.wrap")}
            </button>
          ) : null}
          {activeTab === "sql" ? (
            <>
              <button
                type="button"
                onClick={() => {
                  void Promise.resolve()
                    .then(() => navigator.clipboard.writeText(previewSql))
                    .then(
                      () => setCopyFeedback(t("mysqlEvent.copiedDdl")),
                      () => setCopyFeedback(t("mysqlEvent.copyDdlFailed")),
                    );
                }}
              >
                {t("mysqlEvent.copyDdl")}
              </button>
              {!isWeb && onOpenSqlTab ? (
                <button
                  type="button"
                  onClick={() => onOpenSqlTab(previewSql, `${draft.name.trim() || "event"}.sql`)}
                >
                  {t("mysqlEvent.openInSqlTab")}
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      </div>

      {copyFeedback && activeTab === "sql" ? (
        <p className="object-document-status" role="status">{copyFeedback}</p>
      ) : null}

      <div className="mysql-event-body">
        {activeTab === "definition" ? (
          <div className="mysql-event-definition-pane">
            {bodyUnavailable ? (
              <div className="mysql-event-body-unavailable">
                <ActionIcon name="lock" />
                <p>{t("objects.unavailable")}</p>
              </div>
            ) : (
              <MySqlBodyEditor
                value={draft.body}
                wrap={wrap}
                readOnly={!canEdit}
                onChange={(nextBody) => patchDraft({ body: nextBody })}
              />
            )}

            <div className="mysql-event-structured-bar">
              {showRdsDefinerWarning ? (
                <div className="mysql-event-rds-hint" role="status">
                  <span>{t("mysqlEvent.rdsDefinerWarning", { value0: draft.definer })}</span>
                  <button type="button" onClick={() => patchDraft({ definer: "CURRENT_USER" })}>
                    {t("mysqlEvent.useCurrentUser")}
                  </button>
                </div>
              ) : null}
              <div className="mysql-event-structured-grid">
                <div className="mysql-event-field">
                  <label htmlFor={definerInputId}>{t("mysqlEvent.definer")}</label>
                  <div className="mysql-event-input-inline">
                    <input
                      id={definerInputId}
                      type="text"
                      value={draft.definer}
                      disabled={!canEdit}
                      placeholder={t("mysqlEvent.definerPlaceholder")}
                      onChange={(e) => patchDraft({ definer: e.target.value })}
                      spellCheck={false}
                    />
                    {canEdit && !isCurrentUserDefiner(draft.definer) ? (
                      <button type="button" onClick={() => patchDraft({ definer: "CURRENT_USER" })}>
                        {t("mysqlEvent.useCurrentUser")}
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="mysql-event-field">
                  <label htmlFor={statusSelectId}>{t("mysqlEvent.status")}</label>
                  <select
                    id={statusSelectId}
                    value={draft.status}
                    disabled={!canEdit}
                    onChange={(e) => patchDraft({ status: e.target.value as MySqlEventTargetStatus })}
                  >
                    <option value="ENABLE">{t("mysqlEvent.statusEnable")}</option>
                    <option value="DISABLE">{t("mysqlEvent.statusDisable")}</option>
                    <option value="DISABLE ON SLAVE">{t("mysqlEvent.statusDisableOnSlave")}</option>
                  </select>
                </div>

                <div className="mysql-event-field">
                  <label htmlFor={onCompletionSelectId}>{t("mysqlEvent.onCompletion")}</label>
                  <select
                    id={onCompletionSelectId}
                    value={draft.onCompletion}
                    disabled={!canEdit}
                    onChange={(e) => patchDraft({ onCompletion: e.target.value as MySqlEventOnCompletion })}
                  >
                    <option value="PRESERVE">{t("mysqlEvent.onCompletionPreserve")}</option>
                    <option value="NOT PRESERVE">{t("mysqlEvent.onCompletionNotPreserve")}</option>
                  </select>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {activeTab === "schedule" ? (
          <div className="mysql-event-scroll-pane">
            <div className="mysql-event-schedule-radios" role="radiogroup" aria-label={t("mysqlEvent.scheduleType")}>
              <label className="mysql-event-radio-option">
                <input
                  type="radio"
                  name="mysql-event-schedule-kind"
                  value="at"
                  checked={draft.scheduleKind === "at"}
                  disabled={!canEdit}
                  onChange={() => patchDraft({ scheduleKind: "at" })}
                />
                <span>{t("mysqlEvent.scheduleOneTime")}</span>
              </label>
              <label className="mysql-event-radio-option">
                <input
                  type="radio"
                  name="mysql-event-schedule-kind"
                  value="every"
                  checked={draft.scheduleKind === "every"}
                  disabled={!canEdit}
                  onChange={() => patchDraft({ scheduleKind: "every" })}
                />
                <span>{t("mysqlEvent.scheduleRecurring")}</span>
              </label>
            </div>

            {draft.scheduleKind === "at" ? (
              <div className="mysql-event-schedule-card">
                <div className="mysql-event-field">
                  <label htmlFor={atTimestampId}>{t("mysqlEvent.executeAt")}</label>
                  <div className="mysql-event-input-inline">
                    <input
                      id={atTimestampId}
                      type="text"
                      value={draft.atTimestamp}
                      disabled={!canEdit}
                      placeholder={t("mysqlEvent.executeAtPlaceholder")}
                      onChange={(e) => patchDraft({ atTimestamp: e.target.value })}
                      spellCheck={false}
                    />
                    {canEdit ? (
                      <button type="button" onClick={() => patchDraft({ atTimestamp: "CURRENT_TIMESTAMP" })}>
                        {t("mysqlEvent.useCurrentTimestamp")}
                      </button>
                    ) : null}
                  </div>
                </div>
                <label className="mysql-event-checkbox-option">
                  <input
                    type="checkbox"
                    checked={draft.atIntervalEnabled}
                    disabled={!canEdit}
                    onChange={(e) => patchDraft({ atIntervalEnabled: e.target.checked })}
                  />
                  <span>{t("mysqlEvent.intervalOffset")}</span>
                </label>
                {draft.atIntervalEnabled ? (
                  <div className="mysql-event-schedule-row">
                    <div className="mysql-event-field">
                      <label htmlFor={atIntervalValueId}>{t("mysqlEvent.intervalValue")}</label>
                      <input
                        id={atIntervalValueId}
                        type="text"
                        value={draft.atIntervalValue}
                        disabled={!canEdit}
                        onChange={(e) => patchDraft({ atIntervalValue: e.target.value })}
                        spellCheck={false}
                      />
                    </div>
                    <div className="mysql-event-field">
                      <label htmlFor={atIntervalUnitId}>{t("mysqlEvent.intervalUnit")}</label>
                      <select
                        id={atIntervalUnitId}
                        value={draft.atIntervalUnit}
                        disabled={!canEdit}
                        onChange={(e) => patchDraft({ atIntervalUnit: e.target.value })}
                      >
                        {MYSQL_EVENT_INTERVAL_UNITS.map((unit) => (
                          <option key={unit} value={unit}>{unit}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="mysql-event-schedule-card">
                <div className="mysql-event-schedule-row">
                  <div className="mysql-event-field">
                    <label htmlFor={everyValueId}>{t("mysqlEvent.everyInterval")}</label>
                    <input
                      id={everyValueId}
                      type="text"
                      value={draft.everyValue}
                      disabled={!canEdit}
                      onChange={(e) => patchDraft({ everyValue: e.target.value })}
                      spellCheck={false}
                    />
                  </div>
                  <div className="mysql-event-field">
                    <label htmlFor={everyUnitId}>{t("mysqlEvent.intervalUnit")}</label>
                    <select
                      id={everyUnitId}
                      value={draft.everyField}
                      disabled={!canEdit}
                      onChange={(e) => patchDraft({ everyField: e.target.value })}
                    >
                      {MYSQL_EVENT_INTERVAL_UNITS.map((unit) => (
                        <option key={unit} value={unit}>{unit}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <label className="mysql-event-checkbox-option">
                  <input
                    type="checkbox"
                    checked={draft.startsEnabled}
                    disabled={!canEdit}
                    onChange={(e) => patchDraft({ startsEnabled: e.target.checked })}
                  />
                  <span>{t("mysqlEvent.starts")}</span>
                </label>
                {draft.startsEnabled ? (
                  <>
                    <div className="mysql-event-field">
                      <label htmlFor={startsId}>{t("mysqlEvent.starts")}</label>
                      <input
                        id={startsId}
                        type="text"
                        value={draft.starts}
                        disabled={!canEdit}
                        placeholder={t("mysqlEvent.executeAtPlaceholder")}
                        onChange={(e) => patchDraft({ starts: e.target.value })}
                        spellCheck={false}
                      />
                    </div>
                    <label className="mysql-event-checkbox-option">
                      <input
                        type="checkbox"
                        checked={draft.startsIntervalEnabled}
                        disabled={!canEdit}
                        onChange={(e) => patchDraft({ startsIntervalEnabled: e.target.checked })}
                      />
                      <span>{t("mysqlEvent.intervalOffset")}</span>
                    </label>
                    {draft.startsIntervalEnabled ? (
                      <div className="mysql-event-schedule-row">
                        <div className="mysql-event-field">
                          <label htmlFor={startsIntervalValueId}>{t("mysqlEvent.intervalValue")}</label>
                          <input
                            id={startsIntervalValueId}
                            type="text"
                            value={draft.startsIntervalValue}
                            disabled={!canEdit}
                            onChange={(e) => patchDraft({ startsIntervalValue: e.target.value })}
                            spellCheck={false}
                          />
                        </div>
                        <div className="mysql-event-field">
                          <label htmlFor={startsIntervalUnitId}>{t("mysqlEvent.intervalUnit")}</label>
                          <select
                            id={startsIntervalUnitId}
                            value={draft.startsIntervalUnit}
                            disabled={!canEdit}
                            onChange={(e) => patchDraft({ startsIntervalUnit: e.target.value })}
                          >
                            {MYSQL_EVENT_INTERVAL_UNITS.map((unit) => (
                              <option key={unit} value={unit}>{unit}</option>
                            ))}
                          </select>
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : null}

                <label className="mysql-event-checkbox-option">
                  <input
                    type="checkbox"
                    checked={draft.endsEnabled}
                    disabled={!canEdit}
                    onChange={(e) => patchDraft({ endsEnabled: e.target.checked })}
                  />
                  <span>{t("mysqlEvent.ends")}</span>
                </label>
                {draft.endsEnabled ? (
                  <>
                    <div className="mysql-event-field">
                      <label htmlFor={endsId}>{t("mysqlEvent.ends")}</label>
                      <input
                        id={endsId}
                        type="text"
                        value={draft.ends}
                        disabled={!canEdit}
                        placeholder={t("mysqlEvent.executeAtPlaceholder")}
                        onChange={(e) => patchDraft({ ends: e.target.value })}
                        spellCheck={false}
                      />
                    </div>
                    <label className="mysql-event-checkbox-option">
                      <input
                        type="checkbox"
                        checked={draft.endsIntervalEnabled}
                        disabled={!canEdit}
                        onChange={(e) => patchDraft({ endsIntervalEnabled: e.target.checked })}
                      />
                      <span>{t("mysqlEvent.intervalOffset")}</span>
                    </label>
                    {draft.endsIntervalEnabled ? (
                      <div className="mysql-event-schedule-row">
                        <div className="mysql-event-field">
                          <label htmlFor={endsIntervalValueId}>{t("mysqlEvent.intervalValue")}</label>
                          <input
                            id={endsIntervalValueId}
                            type="text"
                            value={draft.endsIntervalValue}
                            disabled={!canEdit}
                            onChange={(e) => patchDraft({ endsIntervalValue: e.target.value })}
                            spellCheck={false}
                          />
                        </div>
                        <div className="mysql-event-field">
                          <label htmlFor={endsIntervalUnitId}>{t("mysqlEvent.intervalUnit")}</label>
                          <select
                            id={endsIntervalUnitId}
                            value={draft.endsIntervalUnit}
                            disabled={!canEdit}
                            onChange={(e) => patchDraft({ endsIntervalUnit: e.target.value })}
                          >
                            {MYSQL_EVENT_INTERVAL_UNITS.map((unit) => (
                              <option key={unit} value={unit}>{unit}</option>
                            ))}
                          </select>
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            )}

            <div className="mysql-event-field">
              <label htmlFor={timeZoneId}>{t("mysqlEvent.timeZone")}</label>
              <input
                id={timeZoneId}
                type="text"
                value={draft.timeZone}
                disabled={!canEdit}
                placeholder="SYSTEM / +08:00 / UTC"
                onChange={(e) => patchDraft({ timeZone: e.target.value })}
                spellCheck={false}
              />
              <p className="mysql-event-hint">{t("mysqlEvent.timeZoneHint")}</p>
            </div>
          </div>
        ) : null}

        {activeTab === "properties" ? (
          <div className="mysql-event-scroll-pane">
            <div className="mysql-event-field">
              <label htmlFor={commentId}>{t("mysqlEvent.comment")}</label>
              <textarea
                id={commentId}
                value={draft.comment}
                disabled={!canEdit}
                placeholder={t("mysqlEvent.commentPlaceholder")}
                onChange={(e) => patchDraft({ comment: e.target.value })}
              />
            </div>

            <dl className="object-document-properties">
              <div>
                <dt>{t("mysqlEvent.eventName")}</dt>
                <dd>
                  {draft.name || "—"}
                  {mode === "edit" ? (
                    <p className="mysql-event-hint">{t("mysqlEvent.eventNameReadOnlyHint")}</p>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt>{t("mysqlEvent.database")}</dt>
                <dd>{schema}</dd>
              </div>
              <div>
                <dt>{t("objects.language")}</dt>
                <dd>{event?.language || "SQL"}</dd>
              </div>
              <div>
                <dt>{t("objects.eventStatus")}</dt>
                <dd>{formatProgramStatus(currentStatusRaw ?? (draft.status === "ENABLE" ? "ENABLED" : draft.status === "DISABLE" ? "DISABLED" : "SLAVESIDE_DISABLED"), t)}</dd>
              </div>
              <div>
                <dt>{t("objects.owner")}</dt>
                <dd>{draft.definer || "CURRENT_USER"}</dd>
              </div>
            </dl>
          </div>
        ) : null}

        {activeTab === "sql" ? (
          <div className="mysql-event-sql-preview-pane">
            <DefinitionReader value={previewSql} wrap dialect="mySql" />
          </div>
        ) : null}

        {activeTab === "dependencies" && mode === "edit" && event ? (
          <div className="mysql-event-scroll-pane">
            <ObjectDependencies
              snapshot={snapshot}
              objectKey={event.key}
              onSelect={onSelectObject}
              onSelectTable={onSelectTable}
            />
          </div>
        ) : null}
      </div>

      {pendingAction ? (
        <MySqlEventConfirmDialog
          action={pendingAction}
          connectionLabel={connectionLabel}
          environment={connectionEnvironment}
          readOnlyLock={readOnlyLock}
          busy={executing}
          error={modalError}
          onConfirm={() => { void executePendingAction(); }}
          onCancel={() => {
            setPendingAction(undefined);
            setModalError(undefined);
          }}
        />
      ) : null}
    </section>
  );
}
