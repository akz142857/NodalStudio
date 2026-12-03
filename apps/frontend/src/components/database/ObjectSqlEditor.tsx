import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { Annotation, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { sqlHighlightStyle } from "../../design-system/sql-highlight";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { sqlLanguage } from "../query/sql-validation";

const syncDocAnnotation = Annotation.define<boolean>();

export interface ObjectSqlEditorProps {
  dialect: "postgreSql" | "mySql" | "sqlite";
  value: string;
  label: string;
  placeholderText: string;
  wrap: boolean;
  readOnly: boolean;
  onChange: (next: string) => void;
  onToggleWrap?: () => void;
  leadingActions?: ReactNode;
  trailingActions?: ReactNode;
}

export function ObjectSqlEditor({
  dialect,
  value,
  label,
  placeholderText,
  wrap,
  readOnly,
  onChange,
  onToggleWrap,
  leadingActions,
  trailingActions,
}: ObjectSqlEditorProps) {
  const { t } = useI18n();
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
          sqlLanguage(dialect),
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
            if (update.transactions.some((tr) => tr.docChanged && !tr.annotation(syncDocAnnotation))) {
              reportChange(update.state.doc.toString());
            }
          }),
          EditorView.theme({
            "&": { height: "100%", color: "var(--ds-text)", backgroundColor: "var(--ds-field)" },
            ".cm-scroller": { overflow: "auto", fontFamily: "var(--ds-font-mono)" },
            ".cm-content": { minHeight: "100%", padding: "10px 0", caretColor: "var(--ds-accent)" },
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
  }, [dialect, label, placeholderText, readOnly, wrap]);

  useLayoutEffect(() => {
    initialValueRef.current = value;
    const editor = viewRef.current;
    if (!editor || editor.state.doc.toString() === value) return;
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: value },
      annotations: syncDocAnnotation.of(true),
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
    <div className="obj-designer-code-pane">
      <div className="obj-editor-toolbar">
        <div className="obj-editor-toolbar-leading">
          {leadingActions}
          <form
            className="obj-editor-search-form"
            onSubmit={(event) => {
              event.preventDefault();
              findNext();
            }}
          >
            <div className="obj-editor-search-box">
              <ActionIcon name="search" />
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
            </div>
            <button type="submit" disabled={!search}>{t("document.findNext")}</button>
            {notFound ? <span className="obj-editor-search-status" role="status">{t("document.noMatch")}</span> : null}
          </form>
        </div>
        {trailingActions || onToggleWrap ? (
          <div className="obj-editor-toolbar-trailing">
            {trailingActions}
            {onToggleWrap ? (
              <button type="button" aria-pressed={wrap} onClick={onToggleWrap}>
                {t("document.wrap")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="obj-editor-host ds-editor-frame" ref={hostRef} />
    </div>
  );
}
