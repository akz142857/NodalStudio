import { useEffect, useLayoutEffect, useEffectEvent, useRef, useState } from "react";
import { EditorState, Compartment, Annotation, Transaction } from "@codemirror/state";
import type { InlineRequest } from "./InlineAgent";
import { Decoration, WidgetType, EditorView, keymap } from "@codemirror/view";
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
import { MarkdownFrame } from "../code-view/CodeMarkdownPreview";
import { useQuery } from "@tanstack/react-query";
import { CodeReviewReader } from "../code-view/CodeReviewReader";
import { errorText } from "./error";
import { CodeMediaPreview } from "../code-view/CodeMediaPreview";
import { getSelectionStats, vscodeSelection, type SelectionStats } from "../code-view/vscode-selection";
import "../code-view/code-review.css";
import { localPath, wikiLinks } from "./links";
import { imagePaste } from "./image-paste";
import { documentMediaKind, leaf, type Tab } from "./session";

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
class AssistantWidget extends WidgetType {
  constructor(readonly host: HTMLElement) { super(); }
  toDOM() { return this.host; }
}

interface Props {
  assistant?: InlineRequest;
  value: string;
  original?: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  label: string;
  source?: boolean;
  position?: Position;
  jump?: Tab["jump"];
  onReady?: (editor?: EditorView) => void;
  onSelectionStats?: (stats: SelectionStats | null) => void;
  onCitation?: (index: number) => void;
  citationCount?: number;
}
export function Editor({
  assistant,
  value,
  original,
  onChange,
  disabled = false,
  label,
  source,
  position,
  onReady,
  onSelectionStats,
  jump,
  onCitation,
  citationCount = 0,
}: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [slot] = useState(() => new Compartment());
  const [lock] = useState(() => new Compartment());
  const editor = useRef<EditorView | null>(null);
  const cite = useEffectEvent((index: number) => onCitation?.(index));
  const change = useEffectEvent(onChange);
  const ready = useEffectEvent((view?: EditorView) => onReady?.(view));
  const reportSelection = useEffectEvent((stats: SelectionStats | null) => onSelectionStats?.(stats));
  const initial = useEffectEvent(() => ({ value, position }));
  useLayoutEffect(() => {
    const start = initial();
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: start.value,
        selection: { anchor: Math.min(start.position?.cursor ?? 0, start.value.length) },
        extensions: [
          slot.of([]),
          lock.of(EditorState.readOnly.of(false)),
          EditorView.lineWrapping,
          ...(citationCount
            ? [
                EditorView.decorations.compute(["doc"], (state) => {
                  const marks = [];
                  for (const match of state.doc.toString().matchAll(/\[S([1-9]\d*)\](?!\()/g)) {
                    if (Number(match[1]) > citationCount) continue;
                    marks.push(
                      Decoration.mark({ class: "docs-citation", attributes: { "data-source": match[1] } }).range(
                        match.index,
                        match.index + match[0].length,
                      ),
                    );
                  }
                  return Decoration.set(marks);
                }),
                EditorView.domEventHandlers({
                  click(event) {
                    const id = (event.target as Element).closest<HTMLElement>(".docs-citation")?.dataset.source;
                    if (!id) return false;
                    cite(Number(id) - 1);
                    return true;
                  },
                }),
              ]
            : []),
          history(),
          imagePaste,
          vscodeSelection({ gutterLineSelect: false }),
          search({ top: true }),
          keymap.of([...searchKeymap, ...defaultKeymap, ...historyKeymap]),
          markdown(),
          syntaxHighlighting(documentStyle),
          EditorView.contentAttributes.of({ "aria-label": label, role: "textbox", "aria-multiline": "true" }),
          EditorView.updateListener.of((update) => {
            if (start.position && update.selectionSet) start.position.cursor = update.state.selection.main.head;
            if (update.selectionSet || update.docChanged) reportSelection(getSelectionStats(update.state));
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
    reportSelection(getSelectionStats(view.state));
    view.scrollDOM.scrollTop = start.position?.scroll ?? 0;
    const remember = () => {
      if (start.position) start.position.scroll = view.scrollDOM.scrollTop;
    };
    view.scrollDOM.addEventListener("scroll", remember);
    if (!host.current?.closest("[hidden]") && !document.activeElement?.closest(".docs-search, .docs-tree"))
      view.focus();
    return () => {
      if (start.position) {
        start.position.scroll = view.scrollDOM.scrollTop;
        start.position.cursor = view.state.selection.main.head;
      }
      view.scrollDOM.removeEventListener("scroll", remember);
      reportSelection(null);
      ready(undefined);
      view.destroy();
      editor.current = null;
    };
  }, [label, original, lock, citationCount, slot]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || !assistant) return;
    const { host, source } = assistant;
    const pos = source.range?.to ?? view.state.selection.main.head;
    const widget = Decoration.widget({ widget: new AssistantWidget(host), block: true, side: 1 });
    const decoration = EditorView.decorations.compute(["doc"], ({ doc }) => {
      const end = doc.lineAt(Math.min(pos, doc.length)).to;
      return Decoration.set([widget.range(end)]);
    });
    view.dispatch({ effects: slot.reconfigure(decoration) });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => view.requestMeasure()) : null;
    observer?.observe(host);
    return () => {
      observer?.disconnect();
      if (editor.current === view) view.dispatch({ effects: slot.reconfigure([]) });
    };
  }, [assistant, slot, label, original, citationCount]);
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
    // A disk refresh replaces the entire document, including the two boundaries
    // that CodeMirror can otherwise map to valid cursor positions.
    view.plugin(imagePaste)?.cancel();
    const anchor = Math.min(view.state.selection.main.head, value.length);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      selection: { anchor },
      annotations: [externalChange.of(true), Transaction.addToHistory.of(false)],
    });
  }, [value]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || !jump) return;
    const line = view.state.doc.line(Math.min(jump.line, view.state.doc.lines));
    const pos = Math.min(line.to, line.from + (jump.column ?? 1) - 1);
    const range = jump.range;
    const selection = range && range.to <= view.state.doc.length
      ? { anchor: range.from, head: range.to } : { anchor: pos };
    view.dispatch({ selection, effects: EditorView.scrollIntoView(selection.anchor, { y: "center" }) });
  }, [jump]);
  return <div ref={host} className={"docs-editor" + (source ? " is-source" : "")} />;
}

function SourcePreview({ root, path, heading, fail, revision }: {
  revision: number;
  root: Root;
  path: string;
  heading?: React.ReactNode;
  fail: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const preview = useQuery({
    queryKey: ["docs-preview", root.id, path],
    queryFn: () => docs.previewText(root, path),
    networkMode: "always",
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const previous = useRef(revision);
  const { refetch } = preview;
  useEffect(() => {
    if (previous.current === revision) return;
    previous.current = revision;
    void refetch();
  }, [revision, refetch]);
  if (preview.isPending) return <p role="status">{t("docs.loading")}</p>;
  if (preview.isError) return (
    <div className="docs-empty">
      {heading}
      <p role="status">{errorText(t, preview.error)}</p>
      {["encoding", "large"].includes(preview.error instanceof Error ? preview.error.message : String(preview.error)) && (
        <button type="button" className="docs-link" onClick={() => void docs.openExternal(root, path).catch(fail)}>
          {t("docs.openInDefaultApp")}
        </button>
      )}
    </div>
  );
  return <CodeReviewReader path={path} text={preview.data.text} heading={heading}
    lineCommentsEnabled={false} comparison={t("codeReview.singleFileReadOnly")}
    onCopy={(text) => void navigator.clipboard.writeText(text).catch(fail)} />;
}

export function Media({
  revision = 0,
  root,
  path,
  fail,
  heading,
  actions,
}: {
  revision?: number;
  actions?: React.ReactNode;
  heading?: React.ReactNode;
  root: Root;
  path: string;
  fail: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const kind = documentMediaKind(path);
  if (!kind) return <SourcePreview revision={revision} root={root} path={path} heading={heading} fail={fail} />;
  return (
    <CodeMediaPreview
      actions={actions}
      source={{ projectId: root.id, path, readMedia: () => docs.media(root, path), ephemeral: true }}
      kind={kind}
      filename={leaf(path)}
      heading={
        <>
          {heading}
          {kind === "pdf" && (
            <button className="docs-link" type="button" onClick={() => void docs.pdf(root, path).catch(fail)}>
              {t("docs.reader")}
            </button>
          )}
        </>
      }
      footer={<span>{path}</span>}
    />
  );
}

// A Markdown file can contain thousands of images. Only decode nearby attachments.
function InlineImage({ root, path, alt }: { root: Root; path: string; alt: string }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [data, set] = useState<CodeReviewMedia>();
  useEffect(() => {
    let generation = 0;
    const observer = new IntersectionObserver(
      ([entry]) => {
        const current = ++generation;
        if (!entry.isIntersecting) {
          set(undefined);
          return;
        }
        void docs.media(root, path).then(
          (media) => {
            if (current === generation && media.kind === "image") set(media);
          },
          () => {},
        );
      },
      { rootMargin: "200px" },
    );
    observer.observe(anchor.current!);
    return () => {
      generation++;
      observer.disconnect();
    };
  }, [root, path]);
  const url = useMediaObjectUrl(data);
  return (
    <span ref={anchor} className="docs-inline-image">
      {url ? <img src={url} alt={alt} /> : alt || leaf(path)}
    </span>
  );
}

export function Preview({
  assistant,
  text,
  path,
  root,
  navigate,
  position,
  external,
}: {
  text: string;
  path: string;
  root: Root;
  assistant?: InlineRequest;
  position?: { previewScroll?: number };
  navigate: (url: string) => void;
  external: (url: string) => void;
}) {
  const article = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = article.current;
    const canvas = frame?.querySelector(".code-review-markdown-content");
    if (!assistant || !frame || !canvas) return;
    const { host, anchor } = assistant;
    // Keep the panel outside the rendered block, so it never changes the Markdown.
    let block = anchor?.endContainer;
    while (block && block.parentNode !== canvas) block = block.parentNode ?? undefined;
    const top = frame.getBoundingClientRect().top;
    const next = block?.nextSibling ?? (block ? null :
      Array.from(canvas.children).find(child => child.getBoundingClientRect().bottom > top) ?? null);
    canvas.insertBefore(host, next);
    if (anchor && block && typeof Highlight !== "undefined" && CSS.highlights)
      CSS.highlights.set("docs-source", new Highlight(anchor));
    return () => {
      host.remove();
      if (typeof CSS !== "undefined") CSS.highlights?.delete("docs-source");
    };
  }, [assistant, text]);
  useLayoutEffect(() => {
    const node = article.current;
    if (!node || !position) return;
    node.scrollTop = position.previewScroll ?? 0;
    const remember = () => {
      position.previewScroll = node.scrollTop;
    };
    node.addEventListener("scroll", remember);
    return () => {
      node.removeEventListener("scroll", remember);
      position.previewScroll = node.scrollTop;
    };
  }, [position]);
  return (
    <MarkdownFrame
      frameRef={article}
      label={path}
      className="docs-preview"
      text={wikiLinks(text)}
      onCopy={(value) => {
        void navigator.clipboard.writeText(value);
      }}
      documentLinks={{
        onOpenExternalUrl: external,
        renderDocumentRef: ({ href, label, image }) => {
          if (!image)
            return (
              <button type="button" className="docs-link" title={href} onClick={() => navigate(href)}>
                {label}
              </button>
            );
          const target = localPath(path, href);
          return target && documentMediaKind(target) === "image" ? (
            <InlineImage key={target} root={root} path={target} alt={label} />
          ) : (
            <span>{label || href}</span>
          );
        },
      }}
    />
  );
}
