import { useI18n } from "../../i18n";
import { autocompletion, type Completion, type CompletionContext } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { linter, lintGutter } from "@codemirror/lint";
import { Annotation, Compartment, EditorState } from "@codemirror/state";
import { EditorView, highlightActiveLine, lineNumbers, keymap, placeholder } from "@codemirror/view";
import { sqlHighlightStyle } from "../../design-system/sql-highlight";
import { forwardRef, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SchemaObjectMenu } from "../SchemaObjectMenu";
import type { DatabaseSnapshot } from "../../platform";
import { databaseAdaptation, useAdaptation } from "../../platform/local-adaptation";
import { buildSqlCompletionCatalog, compareSqlCompletions, sqlCompletionContext, sqlCompletionSource } from "./sql-completion";
import { executableSql } from "./query-format";
import { sqlIdentifierDrop } from "./sql-identifier-drag";
import { currentSqlStatement, sqlLanguage, sqlSyntaxDiagnostics } from "./sql-validation";


export interface SqlEditorHandle {
  getCurrentStatementSql(): string;
  getExecutableSql(): string;
  focus(): void;
}

interface SqlEditorProps {
  value: string;
  snapshot?: DatabaseSnapshot;
  onChange: (value: string) => void;
  onSelectionChange?: (selection: { document: string; sql: string } | undefined) => void;
  onRun: (sqlText: string) => void;
  executing: boolean;
  disabled: boolean;
  placeholderText?: string;
  onStop: () => void;
}

const syncDraft = Annotation.define<boolean>();

export const SqlEditor = forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor(
  { value, snapshot, onChange, onSelectionChange, onRun, executing, disabled, placeholderText, onStop },
  ref,
) {
  const { t: bt, locale } = useI18n();
  const tr = (en: string, zh: string) => locale === "zh-CN" ? zh : en;
  const [menu, setMenu] = useState<{ x: number; y: number; document: string; snapshotId?: string; selection: string; statement: string }>();
  const [editMessage, setEditMessage] = useState("");
  const [editing, setEditing] = useState(false);
  const editRevision = useRef(0);
  const editBusy = useRef(false);
  const language = useMemo(() => new Compartment(), []);
  const completionConfig = useMemo(() => new Compartment(), []);
  const dropConfig = useMemo(() => new Compartment(), []);
  const catalog = useMemo(() => buildSqlCompletionCatalog(snapshot, bt), [snapshot, bt]);
  const [completionContext, setCompletionContext] = useState<ReturnType<typeof sqlCompletionContext>>();
  const dialect = snapshot?.database.databaseType ?? "postgreSql";
  const completionEnabled = !disabled;
  const scope = databaseAdaptation(snapshot?.sourceId);
  const { scores: tableScores } = useAdaptation(scope, "table", undefined, completionEnabled);
  const { scores: related } = useAdaptation(scope, "cooccurrence", completionContext?.tableKey, completionEnabled && Boolean(completionContext?.join && completionContext.tableKey));
  const { scores: columnScores } = useAdaptation(scope, "sqlColumn", completionContext?.tableKey, completionEnabled && completionContext?.mode === "columns" && Boolean(completionContext.tableKey));
  const completionDataRef = useRef({ catalog, tableScores, related, columnScores, completionContext });
  completionDataRef.current = { catalog, tableScores, related, columnScores, completionContext };
  const completionExtension = useMemo(() => {
    if (!completionEnabled) return [];
    const stableSource = (context: CompletionContext) => {
      const currentCatalog = completionDataRef.current.catalog;
      completionDataRef.current.completionContext = sqlCompletionContext(context.state, context.pos, currentCatalog);
      return sqlCompletionSource(currentCatalog)(context);
    };
    const stableCompare = (a: Completion, b: Completion) => {
      const current = completionDataRef.current;
      return compareSqlCompletions(a, b, current.tableScores, current.related, current.columnScores, current.completionContext);
    };
    return autocompletion({
      override: [stableSource],
      // CodeMirror calls this comparator after its fuzzy score comparison ties.
      compareCompletions: stableCompare,
    });
  }, [completionEnabled]);
  const appliedCompletionRef = useRef<typeof completionExtension>(undefined);
  const configuredCompletion = useEffectEvent(() => completionExtension);
  const configuredDrop = useEffectEvent(() => sqlIdentifierDrop(snapshot));
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | undefined>(undefined);
  const currentValueRef = useRef(value);
  const onChangeRef = useRef(onChange);
  currentValueRef.current = value;
  onChangeRef.current = onChange;
  const reportSelection = useEffectEvent((state: EditorState) => {
    const { from, to, head } = state.selection.main;
    const context = sqlCompletionContext(state, head, catalog);
    completionDataRef.current.completionContext = context;
    setCompletionContext((current) => current?.tableKey === context.tableKey && current?.join === context.join && current?.mode === context.mode
      ? current : context);
    const sql = state.sliceDoc(from, to).trim();
    onSelectionChange?.(sql ? { document: state.doc.toString(), sql } : undefined);
  });
  const editorLanguage = useEffectEvent(() => [
    EditorState.phrases.of({ Completions: bt("queryEditor.completions") }),
    placeholder(placeholderText ?? bt("business.writeAReadOnlySELECTQuery")),
    EditorView.contentAttributes.of({ "aria-label": bt("business.sQLEditor") }),
  ]);

  useImperativeHandle(ref, () => ({
    getCurrentStatementSql() {
      const view = viewRef.current;
      return view ? currentSqlStatement(view.state.doc.toString(), view.state.selection.main.head, dialect) : "";
    },
    getExecutableSql() {
      const view = viewRef.current;
      if (!view) return "";
      const selection = view.state.selection.main;
      return executableSql(view.state.doc.toString(), selection.from, selection.to);
    },
    focus() { viewRef.current?.focus(); },
  }), [dialect]);

  useEffect(() => {
    if (!hostRef.current) return;
    const initialCompletion = configuredCompletion();
    appliedCompletionRef.current = initialCompletion;
    const state = EditorState.create({
      doc: currentValueRef.current,
      extensions: [
        sqlLanguage(dialect),
        syntaxHighlighting(sqlHighlightStyle),
        history(),
        language.of(editorLanguage()),
        linter((view) => sqlSyntaxDiagnostics(view.state), { delay: 250 }),
        lineNumbers(),
        highlightActiveLine(),
        lintGutter(),
        completionConfig.of(initialCompletion),
        dropConfig.of(configuredDrop()),
        keymap.of([
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged || update.selectionSet) {
            editRevision.current++;
            setMenu(undefined);
            reportSelection(update.state);
          }
          if (update.transactions.some((transaction) => transaction.docChanged && !transaction.annotation(syncDraft))) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
        EditorView.theme({
          "&": { height: "100%", fontSize: "13px", color: "var(--ds-text)", backgroundColor: "var(--ds-field)" },
          ".cm-scroller": { overflow: "auto", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },
          ".cm-content": { minHeight: "100%", padding: "12px 0", caretColor: "var(--ds-accent)" },
          ".cm-activeLine": { backgroundColor: "transparent" },
          "&.cm-focused .cm-activeLine:not(:has(.cm-placeholder))": { backgroundColor: "var(--ds-focus-tint)" },
          ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px", minWidth: "30px" },
          ".cm-line": { padding: "0 12px" },
          ".cm-cursor": { borderLeftColor: "var(--ds-accent)" },
          "&.cm-sql-identifier-drop-target": { boxShadow: "inset 0 0 0 1px var(--ds-accent)" },
          ".cm-sql-identifier-drop-cursor": {
            position: "absolute", zIndex: 3, width: "2px", background: "var(--ds-accent)",
            borderRadius: "2px", pointerEvents: "none",
          },
          ".cm-sql-identifier-drop-cursor::before": {
            content: '""', position: "absolute", top: "-2px", left: "-2px", width: "6px", height: "6px",
            borderRadius: "50%", background: "var(--ds-accent)",
          },
          ".cm-placeholder": { color: "var(--ds-tertiary)" },
          ".cm-selectionBackground, .cm-content ::selection": { backgroundColor: "var(--ds-selection) !important" },
          ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--ds-selection)", color: "var(--ds-selection-text)" },
          ".cm-searchMatch": { backgroundColor: "var(--ds-warning-soft)" },
          ".cm-diagnostic-error": { borderLeftColor: "var(--ds-danger)" },
          ".cm-gutters": { backgroundColor: "var(--ds-field)", color: "var(--ds-tertiary)", borderRight: "1px solid var(--ds-separator)" },
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    reportSelection(view.state);
    return () => {
      view.destroy();
      viewRef.current = undefined;
    };
  }, [dialect, language, completionConfig, dropConfig]);

  useEffect(() => {
    if (!viewRef.current || appliedCompletionRef.current === completionExtension) return;
    appliedCompletionRef.current = completionExtension;
    viewRef.current.dispatch({ effects: completionConfig.reconfigure(completionExtension) });
  }, [completionConfig, completionExtension]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: dropConfig.reconfigure(configuredDrop()) });
    reportSelection(view.state);
  }, [snapshot, dropConfig]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: language.reconfigure(editorLanguage()) });
  }, [bt, language, placeholderText]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.doc.toString() === value) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, annotations: syncDraft.of(true) });
  }, [value]);

  async function edit(action: "copy" | "cut" | "paste" | "format") {
    const view = viewRef.current;
    if (!view || editBusy.current) return;
    const selection = view.state.selection.main;
    const document = view.state.doc.toString();
    const revision = editRevision.current;
    const isCurrent = () => viewRef.current === view && editRevision.current === revision;
    editBusy.current = true; setEditing(true); setEditMessage("");
    try {
      let from = selection.from, to = selection.to, insert = "";
      if (action === "copy" || action === "cut") {
        if (selection.empty) return;
        await navigator.clipboard.writeText(document.slice(from, to));
        if (action === "copy") return;
      } else if (action === "paste") {
        insert = await navigator.clipboard.readText();
        if (!insert) return;
      } else {
        if (selection.empty) { from = 0; to = document.length; }
        const text = document.slice(from, to);
        if (!text.trim()) return;
        const { formatDialect, mysql, postgresql, sqlite } = await import("sql-formatter");
        const formatted = formatDialect(text.trim(), { dialect: dialect === "sqlite" ? sqlite : dialect === "mySql" ? mysql : postgresql, tabWidth: 2 });
        // Keep selected fragment boundaries so adjacent SQL tokens cannot merge.
        insert = selection.empty ? formatted : (text.match(/^\s*/)?.[0] ?? "") + formatted + (text.match(/\s*$/)?.[0] ?? "");
      }
      if (!isCurrent()) {
        if (viewRef.current === view) setEditMessage(tr("The editor changed. Please try the action again.", "编辑内容或选区已变化，请重试操作。"));
        return;
      }
      view.dispatch({ changes: { from, to, insert }, selection: action === "format" && !selection.empty ? { anchor: from, head: from + insert.length } : { anchor: from + insert.length }, annotations: isolateHistory.of("full"), userEvent: `input.${action}` });
      view.focus();
    } catch {
      if (viewRef.current === view) setEditMessage(action === "format" ? tr("Unable to format this SQL. The original text is unchanged.", "无法格式化此 SQL，原文已保留。") : tr("Clipboard access failed. The SQL is unchanged; try the keyboard shortcut.", "剪贴板访问失败，SQL 未修改；可尝试键盘快捷键。"));
    } finally {
      editBusy.current = false;
      if (viewRef.current) setEditing(false);
    }
  }

  function openMenu(x: number, y: number) {
    const view = viewRef.current;
    if (!view) return;
    const document = view.state.doc.toString();
    const selection = view.state.selection.main;
    setEditMessage("");
    setMenu({ x, y, document, snapshotId: snapshot?.id, selection: selection.empty ? "" : document.slice(selection.from, selection.to), statement: currentSqlStatement(document, selection.head, dialect) });
  }
  return <div className="query-sql-editor-shell" onMouseDownCapture={event => { if (event.button === 2) event.preventDefault(); }} onContextMenu={event => {
    event.preventDefault(); event.stopPropagation(); openMenu(event.clientX, event.clientY);
  }} onKeyDown={event => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault(); event.stopPropagation();
      const view = viewRef.current;
      const position = view?.coordsAtPos(view.state.selection.main.head);
      const bounds = hostRef.current?.getBoundingClientRect();
      openMenu(position?.left ?? bounds?.left ?? 0, position?.bottom ?? bounds?.top ?? 0);
    }
  }}>
    {editMessage ? <p className="query-editor-action-message" role="alert">{editMessage}</p> : null}
    <div className="query-sql-editor ds-editor-frame" ref={hostRef} aria-label={bt("business.sQLEditor")} />
    {menu && menu.document === value && menu.snapshotId === snapshot?.id ? <SchemaObjectMenu x={menu.x} y={menu.y} name={bt("business.sQLEditor")} onClose={restoreFocus => { setMenu(undefined); if (restoreFocus) viewRef.current?.focus(); }} actions={[
      { label: tr("Run selected SQL", "执行选中 SQL"), disabled: disabled || executing || !menu.selection.trim(), run: () => onRun(menu.selection) },
      { label: tr("Run current statement", "执行当前语句"), disabled: disabled || executing || !menu.statement.trim(), run: () => onRun(menu.statement) },
      ...(executing ? [{ label: tr("Stop query", "停止查询"), separatorBefore: true, run: onStop }] : []),
      { label: tr("Copy", "复制"), separatorBefore: true, disabled: editing || !menu.selection, run: () => void edit("copy") },
      { label: tr("Cut", "剪切"), disabled: editing || !menu.selection, run: () => void edit("cut") },
      { label: tr("Paste", "粘贴"), disabled: editing, run: () => void edit("paste") },
      { label: tr("Select all", "全选"), disabled: !menu.document, run: () => { const view = viewRef.current; if (view) { view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } }); view.focus(); } } },
      { label: menu.selection ? tr("Format selected SQL", "格式化选中 SQL") : tr("Format SQL", "格式化 SQL"), separatorBefore: true, disabled: editing || !(menu.selection || menu.document).trim(), run: () => void edit("format") },
    ]} /> : null}
  </div>;
});
