import type { Monaco } from "./monaco-runtime";
import type { MonacoLabSample } from "./samples";
import { applyAppTheme } from "./theme";

type MonacoNs = Monaco;
type TextModel = ReturnType<MonacoNs["editor"]["createModel"]>;
type CodeEditor = ReturnType<MonacoNs["editor"]["create"]>;
type ViewState = ReturnType<CodeEditor["saveViewState"]>;
type Disposable = { dispose(): void };

export type MonacoLabStatus = {
  sampleId: string;
  language: string;
  uri: string;
  lineCount: number;
  selectionCount: number;
  dirty: boolean;
  eol: "LF" | "CRLF";
  alternativeVersionId: number;
  composing: boolean;
  modelCount: number;
};

// `getAlternativeVersionId` returns to the baseline only through undo/redo.
// Typing a character and deleting it leaves the text equal but the id new, so
// the id alone over-reports changes. Equal ids prove equal text; otherwise compare.
type SampleEntry = { model: TextModel; baseVersion: number; baseText: string; viewState: ViewState };

function isDirty(entry: SampleEntry, lf: Parameters<TextModel["getValue"]>[0]) {
  const { model } = entry;
  if (model.getAlternativeVersionId() === entry.baseVersion) return false;
  return model.getValueLength(lf) !== entry.baseText.length || model.getValue(lf) !== entry.baseText;
}

export type MonacoLabSession = {
  open(sample: MonacoLabSample): void;
  reset(sample: MonacoLabSample): void;
  /** Marks the current text as the saved baseline (in memory only; nothing is written). */
  markBaseline(): void;
  setWordWrap(enabled: boolean): void;
  refreshTheme(): void;
  /** LF snapshot of the active model. */
  getText(): string;
  dispose(): void;
};

export const monacoLabModelUri = (monaco: MonacoNs, sampleId: string) =>
  monaco.Uri.from({ scheme: "inmemory", authority: "monaco-lab", path: `/${sampleId}` });

function readEditorFont() {
  const style = getComputedStyle(document.documentElement);
  const fontFamily = style.getPropertyValue("--ds-font-mono").trim() || "monospace";
  const size = Number.parseFloat(style.getPropertyValue("--monospace-font-size"));
  return { fontFamily, fontSize: Math.max(12, Number.isFinite(size) ? size : 12) };
}

export function createMonacoLabSession(
  monaco: MonacoNs,
  container: HTMLElement,
  onStatus: (status: MonacoLabStatus) => void,
): MonacoLabSession {
  const entries = new Map<string, SampleEntry>();
  const listeners: Disposable[] = [];
  let activeId: string | null = null;
  let composing = false;
  let disposed = false;

  applyAppTheme(monaco);
  const editor = monaco.editor.create(container, {
    model: null,
    ...readEditorFont(),
    lineHeight: 1.55,
    automaticLayout: true,
    minimap: { enabled: false },
    stickyScroll: { enabled: false },
    multiCursorModifier: "alt",
    // Normal drag stays linear; Shift+Alt (Shift+Option) drag is column selection.
    columnSelection: false,
    // External URLs must go through the platform layer, not Monaco's opener.
    links: false,
    scrollBeyondLastLine: false,
    renderWhitespace: "selection",
    wordWrap: "off",
  });

  const emit = () => {
    if (disposed || !activeId) return;
    const entry = entries.get(activeId);
    if (!entry) return;
    const { model } = entry;
    const alternativeVersionId = model.getAlternativeVersionId();
    onStatus({
      sampleId: activeId,
      language: model.getLanguageId(),
      uri: model.uri.toString(),
      lineCount: model.getLineCount(),
      selectionCount: editor.getSelections()?.length ?? 0,
      dirty: isDirty(entry, monaco.editor.EndOfLinePreference.LF),
      eol: model.getEOL() === "\n" ? "LF" : "CRLF",
      alternativeVersionId,
      composing,
      modelCount: monaco.editor.getModels().length,
    });
  };

  listeners.push(
    editor.onDidChangeCursorSelection(emit),
    editor.onDidChangeModelContent(emit),
    editor.onDidChangeModel(emit),
    editor.onDidCompositionStart(() => { composing = true; emit(); }),
    editor.onDidCompositionEnd(() => { composing = false; emit(); }),
  );

  const createEntry = (sample: MonacoLabSample): SampleEntry => {
    const uri = monacoLabModelUri(monaco, sample.id);
    monaco.editor.getModel(uri)?.dispose();
    const model = monaco.editor.createModel(sample.text(), sample.language, uri);
    model.setEOL(monaco.editor.EndOfLineSequence.LF);
    const entry: SampleEntry = { model, baseVersion: model.getAlternativeVersionId(), baseText: model.getValue(monaco.editor.EndOfLinePreference.LF), viewState: null };
    entries.set(sample.id, entry);
    return entry;
  };

  const saveActiveViewState = () => {
    if (!activeId) return;
    const entry = entries.get(activeId);
    if (entry) entry.viewState = editor.saveViewState();
  };

  const open = (sample: MonacoLabSample) => {
    if (disposed) return;
    saveActiveViewState();
    const entry = entries.get(sample.id) ?? createEntry(sample);
    activeId = sample.id;
    editor.setModel(entry.model);
    if (entry.viewState) editor.restoreViewState(entry.viewState);
    editor.focus();
    emit();
  };

  return {
    open,
    reset(sample) {
      if (disposed) return;
      if (activeId === sample.id) editor.setModel(null);
      entries.get(sample.id)?.model.dispose();
      entries.delete(sample.id);
      if (activeId === sample.id) activeId = null;
      open(sample);
    },
    markBaseline() {
      const entry = activeId ? entries.get(activeId) : undefined;
      if (!entry) return;
      entry.baseVersion = entry.model.getAlternativeVersionId();
      entry.baseText = entry.model.getValue(monaco.editor.EndOfLinePreference.LF);
      emit();
    },
    setWordWrap(enabled) {
      editor.updateOptions({ wordWrap: enabled ? "on" : "off" });
    },
    refreshTheme() {
      if (!disposed) applyAppTheme(monaco);
    },
    getText() {
      const entry = activeId ? entries.get(activeId) : undefined;
      return entry ? entry.model.getValue(monaco.editor.EndOfLinePreference.LF) : "";
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const listener of listeners) listener.dispose();
      editor.setModel(null);
      editor.dispose();
      for (const entry of entries.values()) entry.model.dispose();
      entries.clear();
      activeId = null;
    },
  };
}
