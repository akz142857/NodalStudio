import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { defaultKeymap, history, historyField, historyKeymap, indentWithTab } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { sqlHighlightStyle } from "../../design-system/sql-highlight";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { sqlLanguage } from "../query/sql-validation";

// CodeMirror keeps mounted style modules on the document, even after the view is destroyed.
const objectSqlEditorTheme = EditorView.theme({
  "&": { height: "100%", color: "var(--ds-text)", backgroundColor: "var(--ds-field)" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--ds-font-mono)" },
  ".cm-content": { minHeight: "100%", padding: "10px 0", caretColor: "var(--ds-accent)" },
  ".cm-gutters": { backgroundColor: "var(--ds-window)", color: "var(--ds-secondary)", borderColor: "var(--ds-separator)" },
});

const historyFields = { history: historyField };

export type ObjectEditorHistory = RefObject<{
  state: { doc: string };
  scrollTop: number;
  scrollLeft: number;
} | null>;

export interface ObjectSqlEditorProps {
  editorHistory?: ObjectEditorHistory;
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
  editorHistory: historyRef,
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
  const documentRef = useRef(value);
  const replaceDocument = useRef<((text: string) => void) | undefined>(undefined);
  const [search, setSearch] = useState("");
  const [notFound, setNotFound] = useState(false);

  const reportChange = useEffectEvent((next: string) => {
    onChange(next);
  });

  useEffect(() => {
    if (!hostRef.current) return;
    const extensions = [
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
        if (update.docChanged) {
          documentRef.current = update.state.doc.toString();
          reportChange(documentRef.current);
        }
      }),
      objectSqlEditorTheme,
    ];
    const saved = historyRef?.current;
    const restore = saved && saved.state.doc === documentRef.current;
    const editor = new EditorView({
      parent: hostRef.current,
      state: restore
        ? EditorState.fromJSON(saved.state, { extensions }, historyFields)
        : EditorState.create({ doc: documentRef.current, extensions }),
    });
    if (restore) {
      editor.scrollDOM.scrollTop = saved.scrollTop;
      editor.scrollDOM.scrollLeft = saved.scrollLeft;
    }
    if (historyRef) historyRef.current = null;
    viewRef.current = editor;
    replaceDocument.current = (text) => editor.setState(EditorState.create({ doc: text, extensions }));
    return () => {
      if (historyRef) {
        // Keep only serializable state in memory, never the detached view or its listeners.
        historyRef.current = {
          state: editor.state.toJSON(historyFields) as { doc: string },
          scrollTop: editor.scrollDOM.scrollTop,
          scrollLeft: editor.scrollDOM.scrollLeft,
        };
      }
      editor.destroy();
      viewRef.current = undefined;
      replaceDocument.current = undefined;
    };
  }, [dialect, historyRef, label, placeholderText, readOnly, wrap]);

  useLayoutEffect(() => {
    // A snapshot replacement starts a new history. Typing already updated the
    // ref in the editor listener, so avoid re-reading a large document here.
    if (documentRef.current === value) return;
    documentRef.current = value;
    replaceDocument.current?.(value);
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
