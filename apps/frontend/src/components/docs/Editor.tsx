import { useEffect, useLayoutEffect, useEffectEvent, useRef, useState } from "react";
import { EditorState, Compartment, Annotation, Transaction } from "@codemirror/state";
import { EditorView, keymap, drawSelection } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { tags } from "@lezer/highlight";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { search, searchKeymap } from "@codemirror/search";
import { unifiedMergeView } from "@codemirror/merge";
import { useI18n } from "../../i18n";
import { docs, type Root } from "../../platform/docs";
import type { CodeReviewMedia } from "../../platform/code-review";
import { useMediaObjectUrl } from "../code-view/use-media-object-url";
import { AgentContentCanvas } from "../agents/renderer";
import { localPath, wikiLinks } from "./links";
import { leaf } from "./session";
import "../code-view/markdown-content.css";

const externalChange = Annotation.define<boolean>();
const documentStyle = HighlightStyle.define([
  { tag: tags.heading1, class: "tok-heading1" },
  { tag: tags.heading2, class: "tok-heading2" },
  { tag: tags.heading, fontWeight: "bold" },
  { tag: tags.strong, fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: [tags.link, tags.url], color: "var(--ds-accent)" },
  { tag: tags.monospace, fontFamily: "var(--ds-font-mono)" },
  { tag: tags.processingInstruction, color: "var(--ds-secondary)" },
]);
interface Position {
  scroll?: number;
  cursor?: number;
}
interface Props {
  value: string;
  original?: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  label: string;
  source?: boolean;
  position?: Position;
  line?: number;
  onReady?: (editor?: EditorView) => void;
}
export function Editor({ value, original, onChange, disabled = false, label, source, position, onReady, line }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [lock] = useState(() => new Compartment());
  const editor = useRef<EditorView | null>(null);
  const change = useEffectEvent(onChange);
  const ready = useEffectEvent((view?: EditorView) => onReady?.(view));
  const initial = useEffectEvent(() => ({ value, position }));
  useLayoutEffect(() => {
    const start = initial();
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: start.value,
        selection: { anchor: Math.min(start.position?.cursor ?? 0, start.value.length) },
        extensions: [
          lock.of(EditorState.readOnly.of(false)),
          EditorView.lineWrapping,
          history(),
          drawSelection(),
          search({ top: true }),
          keymap.of([...searchKeymap, ...defaultKeymap, ...historyKeymap]),
          markdown(),
          syntaxHighlighting(documentStyle),
          EditorView.contentAttributes.of({ "aria-label": label, role: "textbox", "aria-multiline": "true" }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.transactions.some((tr) => tr.annotation(externalChange)))
              change(update.state.doc.toString());
          }),
          ...(original === undefined
            ? []
            : unifiedMergeView({ original, mergeControls: false, highlightChanges: true })),
        ],
      }),
    });
    editor.current = view;
    ready(view);
    view.scrollDOM.scrollTop = start.position?.scroll ?? 0;
    if (!host.current?.closest("[hidden]")) view.focus();
    return () => {
      if (start.position) {
        start.position.scroll = view.scrollDOM.scrollTop;
        start.position.cursor = view.state.selection.main.head;
      }
      ready(undefined);
      view.destroy();
      editor.current = null;
    };
  }, [label, original, lock]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    view.dispatch({
      effects: lock.reconfigure([EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled)]),
    });
  }, [disabled, label, original, lock]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || view.state.doc.toString() === value) return;
    const anchor = Math.min(view.state.selection.main.head, value.length);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      selection: { anchor },
      annotations: [externalChange.of(true), Transaction.addToHistory.of(false)],
    });
  }, [value]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || !line) return;
    const pos = view.state.doc.line(Math.min(line, view.state.doc.lines)).from;
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  }, [line, position]);
  return <div ref={host} className={"docs-editor" + (source ? " is-source" : "")} />;
}

export function Media({
  root,
  path,
  inline = false,
  alt,
}: {
  root: Root;
  path: string;
  inline?: boolean;
  alt?: string;
}) {
  const { t } = useI18n();
  const [data, set] = useState<CodeReviewMedia>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    let live = true;
    void docs.media(root, path).then(
      (media) => {
        if (live) set(media);
      },
      () => {
        if (live) fail(true);
      },
    );
    return () => {
      live = false;
    };
  }, [root, path]);
  const url = useMediaObjectUrl(data);
  const pdf = /\.pdf$/i.test(path);
  const content =
    failed || (data && !url) ? (
      <span>{t("docs.media")}</span>
    ) : !url ? (
      <span>{t("docs.loading")}</span>
    ) : pdf ? (
      <iframe title={leaf(path)} src={url} />
    ) : (
      <img src={url} alt={alt ?? leaf(path)} />
    );
  if (inline) return content;
  return (
    <div className="docs-media">
      {content}
      {pdf && (
        <button
          onClick={() => {
            void docs.pdf(root, path).catch(() => fail(true));
          }}
        >
          {t("docs.reader")}
        </button>
      )}
    </div>
  );
}

export function Preview({
  text,
  path,
  root,
  navigate,
  external,
}: {
  text: string;
  path: string;
  root: Root;
  navigate: (url: string) => void;
  external: (url: string) => void;
}) {
  return (
    <div className="docs-preview">
      <AgentContentCanvas
        text={wikiLinks(text)}
        onCopy={(value) => {
          void navigator.clipboard.writeText(value);
        }}
        allowLocalImages={false}
        allowRemoteImages={false}
        onOpenExternalUrl={external}
        enableCitations={false}
        generateHeadingIds
        className="code-review-markdown-content"
        renderDocumentRef={({ href, label, image }) => {
          if (!image)
            return (
              <button type="button" className="docs-link" title={href} onClick={() => navigate(href)}>
                {label}
              </button>
            );
          const target = localPath(path, href);
          return target && /\.(png|jpe?g|webp|gif|bmp|avif|ico)$/i.test(target) ? (
            <Media inline key={target} root={root} path={target} alt={label} />
          ) : (
            <span>{label || href}</span>
          );
        }}
      />
    </div>
  );
}
