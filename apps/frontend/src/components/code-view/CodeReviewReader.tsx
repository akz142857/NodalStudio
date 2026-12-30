import type { CodeEditStore } from "./code-edit-store";
import { codeProjectChanging } from "./code-project-change";
import { CodeSideBySide } from "./CodeSideBySide";
import { FileReaderToolbar } from "./FileReaderToolbar";
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from "react";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { sql } from "@codemirror/lang-sql";
import { defaultKeymap, history, historyKeymap, indentWithTab, selectAll, simplifySelection, standardKeymap } from "@codemirror/commands";
import { Compartment, countColumn, type EditorSelection, EditorState, StateEffect, Text, type Extension } from "@codemirror/state";
import { foldGutter, syntaxHighlighting } from "@codemirror/language";
import { getChunks, goToNextChunk, goToPreviousChunk, uncollapseUnchanged, unifiedMergeView } from "@codemirror/merge";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { gotoLine, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Decoration, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type KeyBinding } from "@codemirror/view";
import { sqlHighlightStyle } from "../../design-system/sql-highlight";
import { useI18n, type Translate } from "../../i18n";
import type { CodeDefinitionPosition, CodeDocumentHighlightRange, CodeExtension, CodeExtensionPlatform } from "../../platform/code-review";
import { IconButton } from "../IconButton";
import { selectAllInCodeMirror } from "../editor-selection";
import { CODE_SHORTCUTS, formatCommandShortcut } from "../command-shortcuts";
import { codeColumnSelection, copyColumnBlock, selectedText } from "./code-column-selection";
import { codeDefinitionLinks } from "./code-definition-links";
import { contentDigest, normalizeReviewText, reviewDiffCollapse, reviewDiffConfig, type CheckRange } from "./code-review-checks";
import type { CheckedFile } from "./use-code-review-checks";
import { codeFileType, fileExtension } from "./code-review-file-types";
import { createCodeFindPanel, replaceKeys } from "./code-review-find";
import { codeReferenceHighlights } from "./code-review-references";
import { diffHunkNavigationExtension, diskUpdateDecorations, sourceChangeDecorations, sourceChanges, type SourceChange } from "./code-review-source-changes";
import { addLineComment, deleteLineComment, LINE_COMMENTS_CHANGED_EVENT, loadLineComments, relocateLineComment, unknownReviewSource, type LineComment } from "./code-review-line-comments";
import { lineCommentExtension } from "./code-review-line-comment-extension";
import { trackReaderScopes, type ReaderScope } from "./code-review-sticky-scroll";
import { pythonDebugSourceExtension, type PythonDebugSource } from "./python-debug-source";
import { isCodeContextMenuKey, useCodeContextMenu } from "./use-code-context-menu";
import type { ExtensionActivity } from "./CodeReviewExtensions";
import { useExtensionSyntax } from "./use-extension-syntax";
import { getSelectionStats, vscodeSelection } from "./vscode-selection";
export { CodeFileIcon } from "./CodeFileIcon";

export interface CodeReaderHandle {
  openFind: () => void;
  openGoToLine: () => void;
}

const noExtensions: CodeExtension[] = [];
const noLineComments: LineComment[] = [];
const vsixMarks: Record<string, Decoration> = {
  keyword: Decoration.mark({ class: "cm-vsix-keyword" }),
  string: Decoration.mark({ class: "cm-vsix-string" }),
  comment: Decoration.mark({ class: "cm-vsix-comment" }),
  number: Decoration.mark({ class: "cm-vsix-number" }),
  variable: Decoration.mark({ class: "cm-vsix-variable" }),
  type: Decoration.mark({ class: "cm-vsix-type" }),
  tag: Decoration.mark({ class: "cm-vsix-keyword" }),
  property: Decoration.mark({ class: "cm-vsix-variable" }),
  function: Decoration.mark({ class: "cm-vsix-variable" }),
};
const sourcePairing = [closeBrackets(), keymap.of(closeBracketsKeymap)];
const protectProjectSwitch = EditorState.changeFilter.of(() => !codeProjectChanging());
const readerSearchKeys: readonly KeyBinding[] = [
  { key: "Ctrl-g", scope: "editor search-panel", run: openLinePrompt },
  ...replaceKeys,
  ...searchKeymap,
];

function openLinePrompt(view: EditorView) {
  if (!gotoLine(view)) return false;
  view.dom.querySelector<HTMLInputElement>(".cm-goto-line input")?.focus();
  return true;
}
const languages: Record<string, () => Promise<Extension>> = {
  go: () => import("@codemirror/lang-go").then(({ go }) => go()),
  java: () => import("@codemirror/lang-java").then(({ java }) => java()),
  php: () => import("@codemirror/lang-php").then(({ php }) => php()),
  py: () => import("@codemirror/lang-python").then(({ python }) => python()),
  rs: () => import("@codemirror/lang-rust").then(({ rust }) => rust()),
  js: () => import("@codemirror/lang-javascript").then(({ javascript }) => javascript()),
  jsx: () => import("@codemirror/lang-javascript").then(({ javascript }) => javascript({ jsx: true })),
  ts: () => import("@codemirror/lang-javascript").then(({ javascript }) => javascript({ typescript: true })),
  tsx: () => import("@codemirror/lang-javascript").then(({ javascript }) => javascript({ typescript: true, jsx: true })),
  json: () => import("@codemirror/lang-json").then(({ json }) => json()),
  md: () => import("@codemirror/lang-markdown").then(({ markdown }) => markdown()),
  yaml: () => import("@codemirror/lang-yaml").then(({ yaml }) => yaml()),
  sql: () => Promise.resolve(sql()),
};
const plainText: Extension = [];

function useReaderLanguage(extension: string): Extension | undefined {
  const alias = extension === "yml" ? "yaml"
    : ["pyw", "pyi"].includes(extension) ? "py"
    : ["cjs", "mjs"].includes(extension) ? "js"
    : ["cts", "mts"].includes(extension) ? "ts"
    : extension === "phtml" ? "php" : extension === "markdown" ? "md" : extension;
  const load = Object.hasOwn(languages, alias) ? languages[alias] : undefined;
  const [language, setLanguage] = useState<{ load: typeof load; support: Extension }>();
  useEffect(() => {
    if (!load) return;
    let active = true;
    void load().catch(() => plainText).then((support) => {
      if (active) setLanguage({ load, support });
    });
    return () => { active = false; };
  }, [load]);
  if (!load) return plainText;
  return language?.load === load ? language.support : undefined;
}

const readerNavigationKeys: readonly KeyBinding[] = [
  ...standardKeymap.filter(({ key }) => key?.startsWith("Arrow")),
  { key: "Mod-a", run: selectAll },
  { key: "Escape", run: simplifySelection },
];

const sourceTheme = EditorView.theme({
  "&": { height: "100%", color: "var(--ds-text)", background: "var(--ds-surface)" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--ds-font-mono)", fontSize: "max(12px, var(--monospace-font-size, 12px))", lineHeight: "1.55", cursor: "text" },
  ".cm-gutters": { background: "var(--ds-surface)", color: "var(--ds-tertiary)", border: "none", cursor: "default" },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "36px", paddingInlineEnd: "9px" },
  ".cm-foldGutter .cm-gutterElement": { paddingInlineEnd: "5px", cursor: "pointer" },
  ".cm-content": { paddingBlock: "8px", minHeight: "100%" },
  ".cm-line": { paddingInline: "10px" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "transparent" },
  ".cm-inlineChangedLine, .cm-source-added-line, .cm-source-modified-line": { backgroundColor: "color-mix(in srgb, var(--ds-positive) 14%, transparent)" },
  ".cm-inlineChangedLineGutter": { backgroundColor: "var(--ds-positive)" },
  ".cm-deletedLineGutter": { backgroundColor: "var(--ds-danger)" },
  ".cm-deletedChunk": { backgroundColor: "var(--ds-danger-soft)" },
  ".cm-changedText": { backgroundImage: "none", textDecoration: "underline" },
  ".cm-deletedText": { backgroundImage: "none", textDecoration: "line-through" },
});

function readerPhrases(t: Translate) {
  return EditorState.phrases.of({
    "Toggle replace": t("codeReview.editor.toggleReplace"),
    "Replace with": t("codeReview.editor.replaceWith"),
    "Replace": t("codeReview.editor.replace"),
    "replaced match on line $": t("codeReview.editor.replacedMatch"),
    "Replace all": t("codeReview.editor.replaceAll"),
    "Replace in selection": t("codeReview.editor.replaceInSelection"),
    "replaced $ matches": t("codeReview.editor.replacedMatches"),
    "Find in file": t("codeReview.editor.findInFile"),
    "Search options": t("codeReview.editor.searchOptions"),
    "Match case": t("codeReview.editor.matchCase"),
    "Match whole word": t("codeReview.editor.matchWholeWord"),
    "Use regular expression": t("codeReview.editor.useRegexp"),
    "Invalid regular expression": t("codeReview.editor.invalidRegexp"),
    "No matches": t("codeReview.editor.noMatches"),
    "1 match": t("codeReview.editor.oneMatch"),
    "$ matches": t("codeReview.editor.manyMatches"),
    "Match $1 of $2": t("codeReview.editor.matchOf"),
    "Previous match": t("codeReview.editor.previousMatch"),
    "Next match": t("codeReview.editor.nextMatch"),
    "Close find": t("codeReview.editor.closeFind"),
    close: t("codeReview.editor.close"),
    "current match": t("codeReview.editor.currentMatch"),
    "on line": t("codeReview.editor.onLine"),
    "Go to line": t("codeReview.editor.goToLine"),
    go: t("codeReview.editor.go"),
    "$ unchanged lines": t("codeReview.editor.unchangedLines"),
  });
}

export function CodeReviewDraft({ title, text, onEdit, outline, dock, footer, readerRef, wrap = false, recovered, actions }: {
  recovered?: boolean;
  actions?: ReactNode;
  title: string;
  text: string;
  onEdit: (text: string) => void;
  outline: ReactNode;
  dock: ReactNode;
  footer: ReactNode;
  readerRef?: Ref<CodeReaderHandle>;
  wrap?: boolean;
}) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const phrases = useRef(new Compartment());
  const contentAttrs = useRef(new Compartment());
  const wrapping = useRef(new Compartment());
  const [caret] = useState(createCaret);
  const draft = useRef({ text, onEdit, title, t });
  useLayoutEffect(() => { draft.current = { text, onEdit, title, t }; }, [text, onEdit, title, t]);
  useImperativeHandle(readerRef, () => ({
    openFind: () => { if (editor.current) openSearchPanel(editor.current); },
    openGoToLine: () => { if (editor.current) openLinePrompt(editor.current); },
  }), []);
  useLayoutEffect(() => {
    if (!host.current) return;
    const phrasesSlot = phrases.current;
    const attrsSlot = contentAttrs.current;
    const view = new EditorView({
      parent: host.current,
      doc: draft.current.text,
      extensions: [
        protectProjectSwitch,
        attrsSlot.of(EditorView.contentAttributes.of({ "aria-label": draft.current.title, role: "textbox", spellcheck: "false" })),
        phrasesSlot.of(readerPhrases(draft.current.t)), wrapping.current.of([]), sourceTheme, vscodeSelection(), codeColumnSelection, sourcePairing, lineNumbers(), history(),
        highlightActiveLine(), highlightActiveLineGutter(),
        search({ createPanel: createCodeFindPanel }), keymap.of([...readerSearchKeys, ...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) caret.update(update.state);
          if (update.docChanged) draft.current.onEdit(update.state.doc.toString());
        }),
      ],
    });
    editor.current = view;
    caret.update(view.state);
    view.focus();
    return () => { editor.current = null; view.destroy(); };
  }, [caret]);
  useLayoutEffect(() => {
    editor.current?.dispatch({
      effects: [
        phrases.current.reconfigure(readerPhrases(t)),
        contentAttrs.current.reconfigure(EditorView.contentAttributes.of({ "aria-label": title, role: "textbox", spellcheck: "false" })),
        wrapping.current.reconfigure(wrap ? EditorView.lineWrapping : []),
      ],
    });
  }, [t, title, wrap]);
  return <>
    <div className="code-review-reader-toolbar">
      <div className="code-review-reader-context"><span className="code-review-status-context">{t(recovered ? "codeReview.edit.recovered" : "codeReview.draftSession")}</span></div>
      <div className="code-review-reader-actions" role="group" aria-label={t("codeReview.readerActions")}>
        {actions}
        <IconButton icon="search" className="code-review-tool" data-code-find="" label={t("codeReview.find")}
          onClick={() => { if (editor.current) openSearchPanel(editor.current); }} />
      </div>
    </div>
    <div className="code-review-reader-body"><div className="code-review-reader-host ds-editor-frame" ref={host} />{outline}</div>
    {dock}
    <div className="code-review-reading-status">
      {footer}
      <ReaderPosition caret={caret} onClick={() => { if (editor.current) openLinePrompt(editor.current); }} />
      <span>{t("codeReview.plainText")}</span>
    </div>
  </>;
}

export interface ReadingPosition {
  /** Every range, kept only with a multi-range selection and only reused on the same text (see `stamp`). */
  selection?: EditorSelection;
  /** Content stamp of the document `selection` belongs to. Equal length alone is not equal text. */
  stamp?: number;
  anchor: number;
  head: number;
  length: number;
  scroll: ReturnType<EditorView["scrollSnapshot"]>;
}

export type DefinitionArrival = { position: CodeDefinitionPosition; match?: string; comment?: Pick<LineComment, "line" | "lineText"> } | { viewport: ReadingPosition }
  | { check: { mode: "diff" | "source"; evidence: string | null; indexOnly: boolean; text: string; range?: CheckRange } };

export interface DefinitionGesture {
  position: CodeDefinitionPosition;
  text: string;
  viewport: ReadingPosition;
}

// FNV-1a over the UTF-16 text. Collisions only cost a misplaced multi-cursor
// restore (positions are still within bounds), never an edit.
function textStamp(doc: Text) {
  let hash = 0x811c9dc5;
  for (const iter = doc.iter(); !iter.next().done;) {
    const chunk = iter.value;
    // `iter` yields line breaks as their own chunks, so the hash does not
    // depend on how the rope happens to be split.
    for (let i = 0; i < chunk.length; i++) hash = Math.imul(hash ^ chunk.charCodeAt(i), 0x01000193);
  }
  return hash >>> 0;
}

function sameText(saved: ReadingPosition, doc: Text) {
  return saved.length === doc.length && saved.stamp !== undefined && saved.stamp === textStamp(doc);
}

function diagnosticSpan(doc: EditorState["doc"], range: CheckRange) {
  const line = doc.line(range.line + 1);
  const from = range.column === undefined ? line.from : line.from + range.column;
  const to = range.endLine !== undefined ? doc.line(range.endLine + 1).from + (range.endColumn ?? 0)
    : range.column === undefined ? line.to : from + (range.length ?? 0);
  return { from, to };
}

function expandCheckLine(view: EditorView, lineNumber: number) {
  const chunks = getChunks(view.state)?.chunks;
  if (!chunks) return;
  const { doc } = view.state;
  const { margin, minSize } = reviewDiffCollapse;
  let from = 1;
  for (const chunk of [...chunks, null]) {
    const to = chunk ? doc.lineAt(chunk.fromB).number - 1 - margin : doc.lines;
    if (to - from + 1 >= minSize && from <= lineNumber && lineNumber <= to) {
      view.dispatch({ effects: uncollapseUnchanged.of(doc.line(from).from) });
      return;
    }
    if (chunk) from = doc.lineAt(Math.min(doc.length, chunk.toB)).number + margin;
  }
}

// A caret move should only repaint the position and (when present) the
// breakpoint button, not the editor, diff overview or sticky scope list.
function createCaret() {
  let position = { line: 1, column: 1, cursors: 1, selectedChars: 0, selectedLines: 0 };
  const listeners = new Set<() => void>();
  return {
    read: () => position,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(state: EditorState) {
      const head = state.selection.main.head;
      const line = state.doc.lineAt(head);
      const column = countColumn(line.text, state.tabSize, head - line.from) + 1;
      const cursors = state.selection.ranges.length;
      const stats = getSelectionStats(state);
      const selectedChars = stats?.chars ?? 0;
      const selectedLines = stats?.lines ?? 0;
      if (position.line === line.number && position.column === column && position.cursors === cursors
        && position.selectedChars === selectedChars && position.selectedLines === selectedLines) return;
      position = { line: line.number, column, cursors, selectedChars, selectedLines };
      for (const listener of listeners) listener();
    },
  };
}

type Caret = ReturnType<typeof createCaret>;

function ReaderPosition({ caret, onClick }: { caret: Caret; onClick: () => void }) {
  const { t } = useI18n();
  const cursor = useSyncExternalStore(caret.subscribe, caret.read);
  const selectionSummary = cursor.selectedChars > 0
    ? cursor.selectedLines > 1
      ? t("codeReview.selectionLines", { lines: cursor.selectedLines, chars: cursor.selectedChars })
      : t("codeReview.selectionChars", { chars: cursor.selectedChars })
    : "";
  return <button type="button" className="code-review-position" data-code-go-to-line="" aria-keyshortcuts="Control+G"
    title={`${t("codeReview.goToLine")} (${formatCommandShortcut(CODE_SHORTCUTS["go-to-line"])})`} aria-label={t("codeReview.goToLine")}
    onClick={onClick}>
    {cursor.cursors > 1 ? t("codeReview.cursors", cursor) : t("codeReview.caret", cursor)}
    {selectionSummary && <span className="code-review-selection-count"> ({selectionSummary})</span>}
  </button>;
}

function ReaderBreakpoint({ caret, source }: { caret: Caret; source: PythonDebugSource }) {
  const { t } = useI18n();
  const line = useSyncExternalStore(caret.subscribe, () => caret.read().line);
  return <IconButton icon="breakpoint" className="code-review-tool" data-code-breakpoint="" aria-pressed={source.lines.includes(line)}
    description={formatCommandShortcut(CODE_SHORTCUTS["debug-breakpoint"])}
    label={t("codeReview.debug.breakpoint", { line })} onClick={() => source.toggle(line)} />;
}

export function CodeReviewReader({ path, text, edit, original, sourceBaseline, sourceFileChange, diskBaseline, onCopy, onRevealInFinder, viewSwitcher, heading, fallbackCopy, footer, dock, comparison, readPosition, onPosition,
  onDefinition, onReferences, onBack, arrival, onArrival, outline, checkResult, projectId = "", reviewKey, commentScopeKind, extensionsApi, extensions = noExtensions, onSyntaxActivity, readerRef, debugSource, wrap = false, lineCommentsEnabled = true }: {
  path: string;
  text: string;
  edit?: { store: CodeEditStore; version: string; onFirstChange?: () => void };
  original?: string;
  sourceBaseline?: string;
  sourceFileChange?: "added" | "deleted";
  diskBaseline?: string;
  onCopy: (text: string) => void;
  onRevealInFinder?: () => void;
  viewSwitcher?: ReactNode;
  heading: ReactNode;
  fallbackCopy?: string;
  footer?: ReactNode;
  dock?: ReactNode;
  comparison: string;
  readPosition?: () => ReadingPosition | undefined;
  onPosition?: (position: ReadingPosition) => void;
  onDefinition?: (gesture: DefinitionGesture) => void;
  onReferences?: (position: CodeDefinitionPosition, text: string) => Promise<CodeDocumentHighlightRange[]>;
  onBack?: () => void;
  arrival?: DefinitionArrival;
  onArrival?: (found?: boolean) => void;
  outline?: ReactNode;
  checkResult?: CheckedFile;
  projectId?: string;
  reviewKey?: string;
  commentScopeKind?: "pr" | "branch";
  extensionsApi?: CodeExtensionPlatform;
  extensions?: CodeExtension[];
  onSyntaxActivity?: (path: string, activity: ExtensionActivity) => void;
  readerRef?: Ref<CodeReaderHandle>;
  debugSource?: PythonDebugSource;
  wrap?: boolean;
  lineCommentsEnabled?: boolean;
}) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const sticky = useRef<HTMLElement>(null);
  const editor = useRef<EditorView | null>(null);
  const phrases = useRef(new Compartment());
  const contributedSyntax = useRef(new Compartment());
  const sourceChangesSlot = useRef(new Compartment());
  const diskUpdatesSlot = useRef(new Compartment());
  const diffHunkNavSlot = useRef(new Compartment());
  const lineCommentsSlot = useRef(new Compartment());
  const debuggerSlot = useRef(new Compartment());
  const wrapping = useRef(new Compartment());
  const translator = useRef(t);
  const location = useRef({ readPosition, onPosition, onDefinition, onReferences, onBack });
  const contextMenu = useCodeContextMenu();
  const [caret] = useState(createCaret);
  const [scopes, setScopes] = useState<ReaderScope[]>([]);
  const commentScope = reviewKey || projectId || "default";
  const [commentState, setCommentState] = useState<{ key: string; items: LineComment[] }>(() => ({
    key: `${commentScope}\0${path}`,
    items: lineCommentsEnabled ? loadLineComments(commentScope, path) : noLineComments,
  }));
  const currentCommentKey = `${commentScope}\0${path}`;
  const [staleCopy, setStaleCopy] = useState<{ key: string; line: number }>();
  useEffect(() => {
    if (!lineCommentsEnabled) return;
    const sync = () => setCommentState({ key: currentCommentKey, items: loadLineComments(commentScope, path) });
    window.addEventListener(LINE_COMMENTS_CHANGED_EVENT, sync);
    return () => window.removeEventListener(LINE_COMMENTS_CHANGED_EVENT, sync);
  }, [commentScope, currentCommentKey, lineCommentsEnabled, path]);
  const lineComments = useMemo(() => {
    if (!lineCommentsEnabled) return noLineComments;
    return commentState.key === currentCommentKey ? commentState.items : loadLineComments(commentScope, path);
  }, [commentScope, commentState, currentCommentKey, lineCommentsEnabled, path]);
  const [composerState, setComposerState] = useState<{ key: string; line: number | null }>({ key: currentCommentKey, line: null });
  const composerLine = composerState.key === currentCommentKey ? composerState.line : null;
  const normalizedText = useMemo(() => normalizeReviewText(text), [text]);
  const normalizedOriginal = useMemo(() => original === undefined ? undefined : normalizeReviewText(original), [original]);
  const doc = useMemo(() => Text.of(normalizedText.split("\n")), [normalizedText]);
  const editable = Boolean(edit);
  const editRef = useRef(edit);
  useLayoutEffect(() => { editRef.current = edit; }, [edit]);
  // Refetching a saved file must not replace the live view or its undo stack.
  const buffer = edit?.store.snapshot().get(path);
  const initialDoc = buffer?.initialDoc ?? doc;
  const changes = useMemo(() => sourceChanges(doc, sourceBaseline === undefined ? undefined : normalizeReviewText(sourceBaseline), sourceFileChange),
    [doc, sourceBaseline, sourceFileChange]);
  const diskChanges = useMemo(() => sourceChanges(doc, diskBaseline === undefined ? undefined : normalizeReviewText(diskBaseline), undefined),
    [doc, diskBaseline]);
  const changesRef = useRef(changes);
  const goToReaderLine = useCallback((line: number, y: "center" | "start") => {
    const view = editor.current;
    if (!view || line > view.state.doc.lines) return;
    expandCheckLine(view, line);
    const anchor = view.state.doc.line(line).from;
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y }) });
    view.focus();
  }, []);
  const syntax = useExtensionSyntax(extensionsApi, extensions, projectId, path, normalizedText, onSyntaxActivity);
  const tokens = buffer?.dirty ? undefined : syntax?.tokens;
  const language = useReaderLanguage(fileExtension(path));
  const highlightsAvailable = Boolean(onReferences);
  const canNavigate = Boolean(onDefinition);
  useLayoutEffect(() => {
    translator.current = t;
    location.current = { readPosition, onPosition, onDefinition, onReferences, onBack };
    changesRef.current = changes;
  }, [t, readPosition, onPosition, onDefinition, onReferences, onBack, changes]);
  useImperativeHandle(readerRef, () => ({
    openFind: () => { if (editor.current) openSearchPanel(editor.current); },
    openGoToLine: () => { if (editor.current) openLinePrompt(editor.current); },
  }), []);
  const definitionAt = useCallback((view: EditorView, offset: number) => {
    const word = view.state.wordAt(offset);
    const visit = location.current.onDefinition;
    if (!word || !visit) return false;
    const line = view.state.doc.lineAt(word.from);
    visit({
      position: { line: line.number - 1, character: word.from - line.from },
      text: view.state.doc.toString(),
      viewport: { anchor: word.from, head: word.from, length: view.state.doc.length, scroll: view.scrollSnapshot() },
    });
    return true;
  }, []);

  useLayoutEffect(() => {
    if (!host.current || language === undefined) return;
    const phrasesSlot = phrases.current;
    const syntaxSlot = contributedSyntax.current;
    const { readPosition: restore, onPosition: remember } = location.current;
    const saved = restore?.();
    const store = editRef.current?.store;
    const autoFirstChange = !saved && normalizedOriginal === undefined && changesRef.current.length > 0
      ? initialDoc.line(Math.min(changesRef.current[0].from, initialDoc.lines)).from
      : undefined;
    const selection = saved?.selection && sameText(saved, initialDoc) ? saved.selection : saved ? {
      anchor: Math.min(saved.anchor, initialDoc.length),
      head: Math.min(saved.head, initialDoc.length),
    } : autoFirstChange !== undefined ? { anchor: autoFirstChange, head: autoFirstChange } : undefined;
    let active = true;
    const stickyScroll = trackReaderScopes((next) => {
      if (!active) return;
      setScopes((previous) => previous.length === next.length && previous.every((scope, index) =>
        scope.from === next[index].from && scope.text === next[index].text) ? previous : next);
    });
    const extensions: Extension[] = [
      EditorState.readOnly.of(!editable),
      ...(store ? [protectProjectSwitch, history(), sourcePairing, EditorView.domEventHandlers({
        compositionstart: () => store.setComposing(path, true),
        compositionend: () => store.setComposing(path, false),
      })] : []),
      phrasesSlot.of(readerPhrases(translator.current)),
      EditorView.editable.of(editable),
      EditorView.contentAttributes.of({ "aria-label": path, "aria-readonly": String(!editable), spellcheck: "false", autocorrect: "off", autocapitalize: "off", role: "textbox", tabindex: "0" }),
      debuggerSlot.current.of([]),
      wrapping.current.of([]),
      lineNumbers(),
      lineCommentsSlot.current.of([]),
      ...(normalizedOriginal === undefined ? [foldGutter(), codeColumnSelection] : []),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      sourceChangesSlot.current.of([]),
      diskUpdatesSlot.current.of([]),
      diffHunkNavSlot.current.of([]),
      stickyScroll,
      EditorView.scrollMargins.of(() => ({ top: sticky.current?.offsetHeight ?? 0 })),
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) caret.update(update.state);
        const editing = editRef.current;
        if (!update.docChanged || !editing) return;
        const first = !editing.store.snapshot().has(path);
        editing.store.change(path, editing.version, initialDoc, update.state);
        if (first) editing.onFirstChange?.();
      }),
      search({ createPanel: createCodeFindPanel }),
      ...(highlightsAvailable ? [codeReferenceHighlights((position) =>
        location.current.onReferences?.(position, view.state.doc.toString()) ?? Promise.resolve([]))] : []),
      keymap.of([...readerSearchKeys, ...(editable ? [...historyKeymap, ...defaultKeymap, indentWithTab] : readerNavigationKeys)]),
      keymap.of([
        { key: "F12", run: (view) => definitionAt(view, view.state.selection.main.head) },
        { key: "Alt-ArrowLeft", run: () => {
          const back = location.current.onBack;
          if (!back) return false;
          back();
          return true;
        } },
      ]),
      ...(canNavigate ? [codeDefinitionLinks(definitionAt)] : []),
      sourceTheme,
      vscodeSelection(),
      // CodeMirror caches deleted-line widgets when the merge view is created.
      language,
      syntaxSlot.of([]),
      syntaxHighlighting(sqlHighlightStyle),
      ...(normalizedOriginal === undefined ? [] : unifiedMergeView({
        original: normalizedOriginal,
        mergeControls: false,
        collapseUnchanged: reviewDiffCollapse,
        diffConfig: reviewDiffConfig,
      })),
    ];
    const restored = store?.snapshot().get(path)?.state;
    const state = restored
      ? restored.update({ effects: StateEffect.reconfigure.of(extensions) }).state
      : EditorState.create({ doc: initialDoc, selection, extensions });
    const view = new EditorView({
      parent: host.current, state,
      scrollTo: saved?.length === state.doc.length ? saved.scroll
        : selection ? EditorView.scrollIntoView(state.selection.main.head, { y: "center" }) : undefined,
    });
    editor.current = view;
    caret.update(view.state);
    return () => {
      active = false;
      setScopes([]);
      const selection = view.state.selection;
      const { anchor, head } = selection.main;
      store?.setComposing(path, false);
      if (store?.snapshot().has(path)) {
        const detached = [history(), EditorState.allowMultipleSelections.of(true)];
        store.detach(path, view.state.update({ effects: StateEffect.reconfigure.of(detached) }).state);
      }
      remember?.({
        anchor, head, ...(selection.ranges.length > 1 ? { selection, stamp: textStamp(view.state.doc) } : {}),
        length: view.state.doc.length, scroll: view.scrollSnapshot(),
      });
      editor.current = null;
      view.destroy();
    };
  }, [canNavigate, caret, definitionAt, editable, highlightsAvailable, initialDoc, language, normalizedOriginal, path]);

  useLayoutEffect(() => {
    editor.current?.dispatch({ effects: phrases.current.reconfigure(readerPhrases(t)) });
  }, [t]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    const ranges = (tokens ?? []).flatMap(({ from, to, style }) => {
      const mark = vsixMarks[style];
      return mark ? [mark.range(from, to)] : [];
    });
    view.dispatch({ effects: contributedSyntax.current.reconfigure(ranges.length ? EditorView.decorations.of(Decoration.set(ranges, true)) : []) });
  }, [canNavigate, definitionAt, highlightsAvailable, language, normalizedOriginal, normalizedText, path, tokens]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    const hunkNav = {
      previousLabel: t("codeReview.previous"),
      nextLabel: t("codeReview.next"),
      onNavigate: (line: number) => goToReaderLine(line, "center"),
    };
    view.dispatch({
      effects: [
        sourceChangesSlot.current.reconfigure(changes.length ? sourceChangeDecorations(changes, hunkNav) : []),
        diffHunkNavSlot.current.reconfigure(normalizedOriginal !== undefined ? diffHunkNavigationExtension(hunkNav) : []),
        diskUpdatesSlot.current.reconfigure(diskChanges.length ? diskUpdateDecorations(diskChanges) : []),
      ],
    });
  }, [canNavigate, changes, definitionAt, diskChanges, doc, goToReaderLine, highlightsAvailable, language, normalizedOriginal, normalizedText, path, t]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    if (!lineCommentsEnabled) {
      view.dispatch({ effects: lineCommentsSlot.current.reconfigure([]) });
      return;
    }
    view.dispatch({
      effects: lineCommentsSlot.current.reconfigure(
        lineCommentExtension({
          comments: lineComments,
          composerLine,
          labels: {
            addTrigger: (line) => t("codeReview.lineComment.addOnLine", { line }),
            placeholder: t("codeReview.lineComment.placeholder"),
            cancel: t("codeReview.cancel"),
            submit: t("codeReview.lineComment.submit"),
            lineBadge: (line) => t("codeReview.lineComment.lineBadge", { line }),
            copy: t("codeReview.copy"),
            delete: t("codeReview.lineComment.delete"),
          },
          onOpenComposer: (line) => setComposerState({ key: currentCommentKey, line }),
          onCloseComposer: () => setComposerState({ key: currentCommentKey, line: null }),
          onSubmitComment: (line, body) => {
            const scope = commentScopeKind ?? (normalizedOriginal !== undefined ? "worktree" : "file_bookmark");
            const lineText = line <= view.state.doc.lines ? view.state.doc.line(line).text : undefined;
            const next = addLineComment(commentScope, path, line, body, scope, { lineText });
            setCommentState({ key: currentCommentKey, items: next });
            setComposerState({ key: currentCommentKey, line: null });
          },
          onDeleteComment: (id) => {
            const next = deleteLineComment(commentScope, path, id);
            setCommentState({ key: currentCommentKey, items: next });
          },
          onCopyComment: (comment) => {
            const match = relocateLineComment(comment, view.state.doc);
            if (match.status === "stale" || unknownReviewSource(comment)) return setStaleCopy({ key: currentCommentKey, line: comment.line });
            setStaleCopy(undefined);
            onCopy(`${path}:${match.line} — ${comment.text}`);
          },
        }),
      ),
    });
  }, [canNavigate, commentScope, commentScopeKind, composerLine, currentCommentKey, definitionAt, doc, highlightsAvailable, language, lineComments, lineCommentsEnabled, normalizedOriginal, normalizedText, onCopy, path, t]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (view) view.dispatch({ effects: debuggerSlot.current.reconfigure(debugSource ? pythonDebugSourceExtension(view.state, debugSource) : []) });
  }, [canNavigate, debugSource, definitionAt, editable, highlightsAvailable, initialDoc, language, normalizedOriginal, path]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (view) view.dispatch({ effects: wrapping.current.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [canNavigate, definitionAt, doc, highlightsAvailable, language, normalizedOriginal, normalizedText, path, wrap]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || !checkResult) return;
    let active = true;
    let applied = false;
    void contentDigest(normalizedText).then((digest) => {
      if (!active || digest !== checkResult.digest) return;
      const diagnostics = checkResult.findings.flatMap<Diagnostic>((finding) => finding.range
        ? [{ ...diagnosticSpan(view.state.doc, finding.range), severity: finding.severity,
          source: `${checkResult.provider ?? "markdownlint"} · ${finding.rule}`, message: finding.message }] : []);
      if (diagnostics.length) {
        view.dispatch(setDiagnostics(view.state, diagnostics));
        applied = true;
      }
    }).catch(() => { /* Leave the reader usable when diagnostic verification fails. */ });
    return () => {
      active = false;
      if (applied && editor.current === view) view.dispatch(setDiagnostics(view.state, []));
    };
  }, [checkResult, canNavigate, highlightsAvailable, language, normalizedOriginal, normalizedText, path]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || !arrival) return;
    const { doc } = view.state;
    if ("viewport" in arrival) {
      const saved = arrival.viewport;
      const head = Math.min(saved.head, doc.length);
      view.dispatch({
        selection: saved.selection && sameText(saved, doc) ? saved.selection : { anchor: Math.min(saved.anchor, doc.length), head },
        effects: saved.length === doc.length ? saved.scroll : EditorView.scrollIntoView(head, { y: "center" }),
      });
    } else if ("check" in arrival) {
      if (normalizedText === arrival.check.text && arrival.check.range) {
        const { range } = arrival.check;
        expandCheckLine(view, range.line + 1);
        const { from, to } = diagnosticSpan(doc, range);
        view.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
      }
    } else {
      // The sidebar read and the editor load may resolve against different revisions.
      if (arrival.comment) {
        const verified = relocateLineComment(arrival.comment, doc);
        if (verified.status === "stale" || verified.line !== arrival.position.line + 1) {
          onArrival?.(false);
          return;
        }
      }
      const line = doc.line(Math.min(arrival.position.line + 1, doc.lines));
      const offset = Math.min(line.from + arrival.position.character, line.to);
      const end = Math.min(offset + (arrival.match?.length ?? 0), line.to);
      if (arrival.match !== undefined && (line.number !== arrival.position.line + 1 || doc.sliceString(offset, end) !== arrival.match)) {
        onArrival?.(false);
        return;
      }
      view.dispatch({ selection: { anchor: offset, head: end },
        effects: EditorView.scrollIntoView(offset, { y: "center" }) });
    }
    view.focus();
    onArrival?.();
  }, [arrival, changes, language, normalizedText, onArrival]);

  function goToChange(direction: "previous" | "next") {
    const view = editor.current;
    if (!view) return;
    if (normalizedOriginal !== undefined) {
      (direction === "previous" ? goToPreviousChunk : goToNextChunk)(view);
      return;
    }
    const line = view.state.doc.lineAt(view.state.selection.main.head).number;
    const change = direction === "previous"
      ? changes.slice().reverse().find((item) => item.from < line) ?? changes.at(-1)
      : changes.find((item) => item.from > line) ?? changes[0];
    if (change) goToReaderLine(change.from, "center");
  }

  function changeMarker(change: SourceChange) {
    const lines = change.from === change.to ? String(change.from) : `${change.from}–${change.to}`;
    const label = t(`codeReview.changeMarker.${change.kind}`, { lines });
    const position = {
      "--code-change-start": `${100 * (change.from - 1) / doc.lines}%`,
      "--code-change-length": `${100 * (change.to - change.from + 1) / doc.lines}%`,
    } as CSSProperties;
    return <button key={`${change.kind}-${change.from}`} type="button" data-kind={change.kind} title={label} aria-label={label}
      style={position} onClick={() => goToReaderLine(change.from, "center")} />;
  }

  function showContextMenu(event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) {
    const view = editor.current;
    if (!view || !(event.target instanceof Element)) return;
    if (!event.target.closest(".cm-scroller") || event.target.closest(".cm-gutters")) return;
    const { head } = view.state.selection.main;
    const selection = selectedText(view.state);
    const point = "clientX" in event && (event.clientX !== 0 || event.clientY !== 0)
      ? view.posAtCoords({ x: event.clientX, y: event.clientY }, false) : head;
    const offset = event.target.closest(".cm-deletedChunk, .cm-collapsedLines") ? null : point;
    const line = offset === null ? undefined : view.state.doc.lineAt(offset);
    contextMenu.show(event, path, [
      { label: t("codeReview.menu.copySelection"), disabled: !selection, run: () => {
        if (!copyColumnBlock(view)) onCopy(selection);
      } },
      { label: t("codeReview.menu.selectAll"), disabled: view.state.doc.length === 0, run: () => { selectAllInCodeMirror(view); } },
      ...(line ? [{ label: t("codeReview.menu.copyLocation"), run: () => onCopy(`${path}:${line.number}`) }] : []),
      { label: t("codeReview.menu.findInFile"), separatorBefore: true, run: () => openSearchPanel(view) },
      { label: t("codeReview.goToLine"), run: () => openLinePrompt(view) },
      ...(canNavigate && offset !== null && view.state.wordAt(offset) ? [
        { label: t("codeReview.definition"), run: () => definitionAt(view, offset) },
      ] : []),
      ...(onRevealInFinder ? [{ label: t("codeReview.files.revealFinder"), separatorBefore: true, run: onRevealInFinder }] : []),
    ], view.contentDOM);
  }

  return <>
    <FileReaderToolbar viewSwitcher={viewSwitcher} heading={heading} editor={editor} copy={onCopy} text={fallbackCopy ?? text}>
        {!editable && language && normalizedOriginal !== undefined && normalizedOriginal !== normalizedText &&
          <CodeSideBySide path={path} before={normalizedOriginal} after={normalizedText} language={language}
            theme={sourceTheme} comparison={comparison} onReturn={line => goToReaderLine(line, "center")} />}
        {(changes.length > 0 || (original !== undefined && original !== text)) && <div className="code-review-change-actions">
          <IconButton icon="chevronUp" className="code-review-tool" label={t("codeReview.previous")}
            onClick={() => goToChange("previous")} />
          <IconButton icon="chevronDown" className="code-review-tool" label={t("codeReview.next")}
            onClick={() => goToChange("next")} />
        </div>}
        {debugSource && <ReaderBreakpoint caret={caret} source={debugSource} />}
    </FileReaderToolbar>
    {staleCopy?.key === currentCommentKey && <p role="alert" className="code-review-status">
      {t("codeReview.commentsPanel.stale", { path: `${path}:${staleCopy.line}` })}
    </p>}
    <div className="code-review-reader-body">
      <div className="code-review-reader-frame">
        <div className="code-review-reader-host ds-editor-frame" ref={host}
          onContextMenu={showContextMenu}
          onKeyDown={(event) => { if (isCodeContextMenuKey(event)) showContextMenu(event); }} />
        {scopes.length > 0 && <nav ref={sticky} className="code-review-sticky-scopes" aria-label={t("codeReview.stickyScopes")}>
          {scopes.map((scope) => <button type="button" key={scope.from} title={scope.text}
            onClick={() => goToReaderLine(scope.line, "start")}>
            <span aria-hidden="true">{scope.line}</span><code>{scope.text}</code>
          </button>)}
        </nav>}
      </div>
      {changes.length > 0 && <div className="code-review-change-overview" role="group" aria-label={t("codeReview.changeOverview")}>
        {changes.map(changeMarker)}
      </div>}
      {outline}
    </div>
    {contextMenu.surface}
    {dock}
    <div className="code-review-reading-status">
      {footer}
      <span className="code-review-status-context">{comparison}</span>
      <ReaderPosition caret={caret} onClick={() => { if (editor.current) openLinePrompt(editor.current); }} />
      <span title={syntax?.extension}>{syntax?.name ?? codeFileType(path) ?? t("codeReview.plainText")}</span>
    </div>
  </>;
}
