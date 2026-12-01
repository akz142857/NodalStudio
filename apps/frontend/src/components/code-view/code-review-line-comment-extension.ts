import { RangeSetBuilder, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, gutter, GutterMarker, WidgetType, type DecorationSet } from "@codemirror/view";
import type { LineComment } from "./code-review-line-comments";

export interface LineCommentLabels {
  addTrigger: (line: number) => string;
  placeholder: string;
  cancel: string;
  submit: string;
  lineBadge: (line: number) => string;
  copy: string;
  delete: string;
}

export interface LineCommentExtensionOptions {
  comments: readonly LineComment[];
  composerLine: number | null;
  labels: LineCommentLabels;
  onOpenComposer: (line: number) => void;
  onCloseComposer: () => void;
  onSubmitComment: (line: number, text: string) => void;
  onDeleteComment: (id: string) => void;
  onCopyComment: (comment: LineComment) => void;
}

class LineCommentGutterMarker extends GutterMarker {
  constructor(
    readonly line: number,
    readonly count: number,
    readonly active: boolean,
    readonly label: string,
    readonly onOpen: (line: number) => void,
  ) {
    super();
  }

  eq(other: LineCommentGutterMarker): boolean {
    return this.line === other.line
      && this.count === other.count
      && this.active === other.active
      && this.label === other.label;
  }

  toDOM(): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-line-comment-trigger";
    btn.dataset.line = String(this.line);
    if (this.count > 0) btn.dataset.hasComments = "true";
    if (this.active) btn.dataset.active = "true";
    btn.title = this.label;
    btn.setAttribute("aria-label", this.label);
    btn.textContent = "+";
    btn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.onOpen(this.line);
    });
    return btn;
  }
}

class LineCommentThreadWidget extends WidgetType {
  constructor(
    readonly line: number,
    readonly comments: readonly LineComment[],
    readonly showComposer: boolean,
    readonly options: LineCommentExtensionOptions,
  ) {
    super();
  }

  eq(other: LineCommentThreadWidget): boolean {
    if (this.line !== other.line || this.showComposer !== other.showComposer) return false;
    if (this.comments.length !== other.comments.length) return false;
    return this.comments.every((item, index) => item.id === other.comments[index].id && item.text === other.comments[index].text);
  }

  toDOM(): HTMLElement {
    const container = document.createElement("div");
    container.className = "cm-line-comment-thread";
    container.dataset.line = String(this.line);

    if (this.comments.length > 0) {
      const list = document.createElement("div");
      list.className = "cm-line-comment-list";
      for (const comment of this.comments) {
        const card = document.createElement("div");
        card.className = "cm-line-comment-card";

        const header = document.createElement("div");
        header.className = "cm-line-comment-header";

        const badge = document.createElement("span");
        badge.className = "cm-line-comment-badge";
        badge.textContent = this.options.labels.lineBadge(comment.line);
        header.append(badge);

        const actions = document.createElement("div");
        actions.className = "cm-line-comment-actions";

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "cm-line-comment-action";
        copyBtn.textContent = this.options.labels.copy;
        copyBtn.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.options.onCopyComment(comment);
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "cm-line-comment-action cm-line-comment-delete";
        delBtn.textContent = this.options.labels.delete;
        delBtn.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.options.onDeleteComment(comment.id);
        });

        actions.append(copyBtn, delBtn);
        header.append(actions);

        const body = document.createElement("p");
        body.className = "cm-line-comment-body";
        body.textContent = comment.text;

        card.append(header, body);
        list.append(card);
      }
      container.append(list);
    }

    if (this.showComposer) {
      const form = document.createElement("form");
      form.className = "cm-line-comment-composer";

      const textarea = document.createElement("textarea");
      textarea.className = "cm-line-comment-input";
      textarea.rows = 2;
      textarea.placeholder = this.options.labels.placeholder;
      textarea.setAttribute("aria-label", this.options.labels.placeholder);

      const footer = document.createElement("div");
      footer.className = "cm-line-comment-composer-footer";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "cm-line-comment-cancel";
      cancelBtn.textContent = this.options.labels.cancel;
      cancelBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.options.onCloseComposer();
      });

      const submitBtn = document.createElement("button");
      submitBtn.type = "submit";
      submitBtn.className = "cm-line-comment-submit";
      submitBtn.textContent = this.options.labels.submit;
      submitBtn.disabled = true;

      const submit = () => {
        const value = textarea.value.trim();
        if (!value) return;
        this.options.onSubmitComment(this.line, value);
      };

      const syncSubmitState = () => {
        submitBtn.disabled = !textarea.value.trim();
      };
      textarea.addEventListener("input", syncSubmitState);
      textarea.addEventListener("change", syncSubmitState);
      textarea.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          this.options.onCloseComposer();
        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          submit();
        }
      });

      form.addEventListener("submit", (event) => {
        event.preventDefault();
        event.stopPropagation();
        submit();
      });

      footer.append(cancelBtn, submitBtn);
      form.append(textarea, footer);
      container.append(form);

      requestAnimationFrame(() => textarea.focus());
    }

    return container;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildCommentDecorations(state: EditorState, options: LineCommentExtensionOptions): DecorationSet {
  const grouped = new Map<number, LineComment[]>();
  for (const comment of options.comments) {
    if (comment.line < 1 || comment.line > state.doc.lines) continue;
    const list = grouped.get(comment.line);
    if (list) list.push(comment);
    else grouped.set(comment.line, [comment]);
  }
  const lines = new Set<number>(grouped.keys());
  if (options.composerLine !== null && options.composerLine >= 1 && options.composerLine <= state.doc.lines) {
    lines.add(options.composerLine);
  }
  if (!lines.size) return Decoration.none;

  const sorted = [...lines].sort((a, b) => a - b);
  const builder = new RangeSetBuilder<Decoration>();
  for (const line of sorted) {
    const lineEnd = state.doc.line(line).to;
    builder.add(
      lineEnd,
      lineEnd,
      Decoration.widget({
        widget: new LineCommentThreadWidget(
          line,
          grouped.get(line) ?? [],
          options.composerLine === line,
          options,
        ),
        block: true,
        side: 1,
      }),
    );
  }
  return builder.finish();
}

export function lineCommentExtension(options: LineCommentExtensionOptions): Extension {
  const counts = new Map<number, number>();
  for (const comment of options.comments) {
    counts.set(comment.line, (counts.get(comment.line) ?? 0) + 1);
  }

  const widgets = StateField.define<DecorationSet>({
    create: (state) => buildCommentDecorations(state, options),
    update(value, tr) {
      return tr.docChanged ? buildCommentDecorations(tr.state, options) : value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  const commentGutter = gutter({
    class: "cm-line-comment-gutter",
    lineMarker: (view, block) => {
      const line = view.state.doc.lineAt(block.from).number;
      return new LineCommentGutterMarker(
        line,
        counts.get(line) ?? 0,
        options.composerLine === line,
        options.labels.addTrigger(line),
        options.onOpenComposer,
      );
    },
  });

  let hoveredBtn: HTMLElement | null = null;
  const clearHover = () => {
    hoveredBtn?.removeAttribute("data-hovered");
    hoveredBtn = null;
  };
  const hoverTracker = EditorView.domEventHandlers({
    mousemove(event, view) {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".cm-line-comment-thread, .cm-hunk-nav-bar, .cm-collapsedLines, .cm-deletedChunk")) {
        clearHover();
        return false;
      }
      const direct = target?.closest<HTMLElement>(".cm-line-comment-trigger");
      let nextBtn: HTMLElement | null = direct ?? null;
      if (!nextBtn) {
        const y = event.clientY - view.documentTop;
        if (y >= 0 && y <= view.contentHeight) {
          const block = view.lineBlockAtHeight(y);
          const line = view.state.doc.lineAt(block.from).number;
          nextBtn = view.dom.querySelector<HTMLElement>(`.cm-line-comment-trigger[data-line="${line}"]`);
        }
      }
      if (nextBtn !== hoveredBtn) {
        clearHover();
        if (nextBtn) {
          nextBtn.dataset.hovered = "true";
          hoveredBtn = nextBtn;
        }
      }
      return false;
    },
    mouseleave() {
      clearHover();
      return false;
    },
  });

  return [commentGutter, widgets, hoverTracker];
}
