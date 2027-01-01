import { useLayoutEffect, useRef, useState } from "react";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view";
import { standardKeymap } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { MergeView } from "@codemirror/merge";
import { sqlHighlightStyle } from "../../design-system/sql-highlight";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { IconButton } from "../IconButton";
import { reviewDiffConfig } from "./code-review-checks";
import "./code-side-by-side.css";

interface Props {
  path: string;
  comparison: string;
  before: string;
  after: string;
  language: Extension;
  theme: Extension;
  onReturn(this: void, line: number): void;
}

// Leave the original reader mounted so its selection, comment composer and
// merge widgets survive closing the comparison, including in a review round.
export function CodeSideBySide(props: Props) {
  const { t } = useI18n();
  const [opened, open] = useState<Pick<Props, "before" | "after" | "path" | "comparison">>();
  if (opened && (opened.before !== props.before || opened.after !== props.after
    || opened.path !== props.path || opened.comparison !== props.comparison)) open(undefined);
  return <>
    <IconButton className="code-review-tool" icon="splitRight" label={t("codeSplit.open")}
      onClick={() => open({ before: props.before, after: props.after, path: props.path, comparison: props.comparison })} />
    {opened && <Comparison {...props} onClose={() => open(undefined)} />}
  </>;
}

function Comparison({ path, before, after, language, theme, comparison, onClose, onReturn }: Props & { onClose(this: void): void }) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<MergeView | null>(null);
  const [position, setPosition] = useState({ index: 0, count: 0 });
  const left = t("codeSplit.before");
  const right = t("codeSplit.after");
  useLayoutEffect(() => {
    if (!host.current) return;
    const panel = (doc: string, label: string) => ({
      doc,
      extensions: [
        language, theme, syntaxHighlighting(sqlHighlightStyle), lineNumbers(), highlightActiveLine(), EditorView.lineWrapping,
        EditorState.readOnly.of(true), EditorView.editable.of(false), keymap.of(standardKeymap),
        EditorView.contentAttributes.of({ "aria-label": label, "aria-readonly": "true", role: "textbox", tabindex: "0" }),
      ],
    });
    const merge = new MergeView({
      parent: host.current, a: panel(before, left), b: panel(after, right), diffConfig: reviewDiffConfig,
    });
    view.current = merge;
    reveal(merge, 0);
    // The native WebView may suspend animation frames while occluded.
    queueMicrotask(() => {
      if (view.current === merge) setPosition({ index: 0, count: merge.chunks.length });
    });
    return () => {
      view.current = null;
      merge.destroy();
    };
  }, [before, after, language, theme, left, right]);
  const move = (delta: number) => {
    const current = view.current;
    if (!current || !current.chunks.length) return;
    const count = current.chunks.length;
    const index = (position.index + delta + count) % count;
    reveal(current, index);
    setPosition({ index, count });
  };
  const locate = () => {
    const state = view.current?.b.state;
    if (!state) return;
    const line = state.doc.lineAt(state.selection.main.head).number;
    onClose();
    queueMicrotask(() => onReturn(line));
  };
  return <ModalSurface label={t("codeSplit.open")} onDismiss={onClose}>
    <div className="code-split ds-surface">
      <header data-modal-focus tabIndex={-1}>
        <strong title={path}>{path}</strong>
        <span aria-live="polite">{position.count ? `${position.index + 1} / ${position.count}` : t("codeSplit.same")}</span>
        <IconButton icon="chevronUp" label={t("codeReview.previous")} disabled={!position.count} onClick={() => move(-1)} />
        <IconButton icon="chevronDown" label={t("codeReview.next")} disabled={!position.count} onClick={() => move(1)} />
        <Button size="small" onClick={locate}>{t("codeSplit.locate")}</Button>
        <IconButton icon="close" label={t("codeSplit.close")} onClick={onClose} />
      </header>
      <div className="code-split-labels"><span>{left}</span><span>{right}</span></div>
      <div ref={host} className="code-split-views" />
      <footer>{comparison}</footer>
      <DialogGrip windowKey="code-split" minWidth={520} minHeight={300} />
    </div>
  </ModalSurface>;
}

function reveal(merge: MergeView, index: number) {
  const chunk = merge.chunks[index];
  if (!chunk) return;
  // A deletion at EOF can start one character past the new document.
  const anchor = Math.min(chunk.fromB, merge.b.state.doc.length);
  merge.b.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
}
