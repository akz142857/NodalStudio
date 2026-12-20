import { closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel, replaceAll, replaceNext, SearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorSelection } from "@codemirror/state";
import { runScopeHandlers, type EditorView, type KeyBinding, type Panel } from "@codemirror/view";
import { formatCommandShortcut, usesAppleKeyboard } from "../command-shortcuts";

const matchLimit = 1000;
const replacePanels = new WeakMap<EditorView, { open: () => void; replaceOne: () => boolean }>();

export const replaceKeys: readonly KeyBinding[] = [
  {
    key: "Ctrl-h", mac: "Mod-Alt-f", scope: "editor search-panel",
    run(view) {
      if (view.state.readOnly) return false;
      if (!replacePanels.has(view)) openSearchPanel(view);
      replacePanels.get(view)?.open();
      return true;
    },
  },
  {
    key: "Mod-Shift-1", scope: "editor search-panel",
    run: (view) => replacePanels.get(view)?.replaceOne() ?? false,
  },
];

export function createCodeFindPanel(view: EditorView): Panel {
  const document = view.dom.ownerDocument;
  const phrase = (key: string, ...values: Array<string | number>) => view.state.phrase(key, ...values);
  const dom = document.createElement("div");
  dom.className = "code-review-find";
  dom.setAttribute("role", "search");
  dom.setAttribute("aria-label", phrase("Find in file"));

  const field = document.createElement("input");
  field.type = "search";
  field.className = "code-review-find-field";
  field.placeholder = phrase("Find in file");
  field.setAttribute("aria-label", phrase("Find in file"));
  field.setAttribute("main-field", "true");
  field.spellcheck = false;

  function button(text: string, label: string, action: () => void) {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = text;
    control.title = phrase(label);
    control.setAttribute("aria-label", control.title);
    control.addEventListener("click", action);
    return control;
  }

  const options = document.createElement("div");
  options.className = "code-review-find-options";
  options.setAttribute("role", "group");
  options.setAttribute("aria-label", phrase("Search options"));
  let query = getSearchQuery(view.state);
  let matches: { from: number; to: number }[] = [];

  // Preview the first match when replacing, but preserve explicit selections
  // for "Replace in selection". Keep typing anchored at the preview's start.
  let preview: EditorSelection | undefined;
  function previewMatch() {
    const { selection } = view.state;
    if (row.hidden || !matches.length || selection.ranges.length !== 1 ||
        (!selection.main.empty && selection !== preview)) return;
    const cursor = query.getCursor(view.state, selection.main.from).next();
    const match = cursor.done ? matches[0] : cursor.value;
    preview = EditorSelection.single(match.from, match.to);
    view.dispatch({ selection: preview, scrollIntoView: true, userEvent: "select.search" });
  }

  function updateQuery(changes: Partial<Pick<SearchQuery, "search" | "caseSensitive" | "wholeWord" | "regexp">>) {
    const next = new SearchQuery({ ...query, ...changes });
    if (next.eq(query)) return;
    view.dispatch({ effects: setSearchQuery.of(next) });
    previewMatch();
  }

  const matchCase = button("Aa", "Match case", () => updateQuery({ caseSensitive: !query.caseSensitive }));
  const wholeWord = button("ab", "Match whole word", () => updateQuery({ wholeWord: !query.wholeWord }));
  wholeWord.className = "code-review-find-word";
  const regexp = button(".*", "Use regular expression", () => updateQuery({ regexp: !query.regexp }));
  options.append(matchCase, wholeWord, regexp);

  const status = document.createElement("span");
  status.className = "code-review-find-status";
  status.setAttribute("role", "status");
  const previous = button("↑", "Previous match", () => findPrevious(view));
  const next = button("↓", "Next match", () => findNext(view));
  const close = button("×", "Close find", () => closeSearchPanel(view));
  function actions(...controls: HTMLElement[]) {
    const group = document.createElement("div");
    group.className = "code-review-find-actions";
    group.append(...controls);
    return group;
  }
  dom.append(field, actions(options, status, previous, next, close));

  function replace(mode: "one" | "all" | "selection") {
    if (view.state.readOnly || !query.valid || !matches.length) return;
    const original = query;
    const ranges = mode === "selection" ? view.state.selection.ranges.filter((range) => !range.empty) : null;
    if (ranges && !ranges.length) return;
    // Scope only this command. Keep the normal search count and navigation
    // across the whole document, including after undo.
    const replacement = new SearchQuery({
      ...original,
      replace: replaceField.value,
      test: ranges
        ? (_, _state, from, to) => ranges.some((range) => range.from <= from && to <= range.to)
        : original.test,
    });
    view.dispatch({ effects: setSearchQuery.of(replacement) });
    try {
      if (mode === "one") replaceNext(view);
      else replaceAll(view);
    } finally {
      view.dispatch({ effects: setSearchQuery.of(original) });
    }
  }

  const row = document.createElement("div");
  row.className = "code-review-replace";
  row.hidden = true;
  const replaceField = document.createElement("input");
  function replaceOne() {
    if (row.hidden || one.disabled) return false;
    replace("one");
    replaceField.focus({ preventScroll: true });
    return true;
  }
  const one = button(phrase("Replace"), "Replace", replaceOne);
  const all = button(phrase("Replace all"), "Replace all", () => replace("all"));
  const scoped = button(phrase("Replace in selection"), "Replace in selection", () => replace("selection"));
  if (!view.state.readOnly) {
    one.title += ` (${formatCommandShortcut("Mod+Shift+1")})`;
    replaceField.className = "code-review-find-field";
    replaceField.placeholder = phrase("Replace with");
    replaceField.setAttribute("aria-label", replaceField.placeholder);
    replaceField.spellcheck = false;
    function setExpanded(expanded: boolean) {
      row.hidden = !expanded;
      toggle.setAttribute("aria-expanded", String(expanded));
      if (expanded) previewMatch();
      (expanded && query.search ? replaceField : field).focus({ preventScroll: true });
    }
    const toggle = button("", "Toggle replace", () => setExpanded(row.hidden));
    toggle.title += ` (${formatCommandShortcut(usesAppleKeyboard() ? "Mod+Alt+F" : "Ctrl+H")})`;
    replacePanels.set(view, { open: () => setExpanded(true), replaceOne });
    toggle.setAttribute("aria-expanded", "false");
    dom.prepend(toggle);
    row.append(replaceField, actions(one, all, scoped));
    dom.append(row);
  }

  function showMatchCount() {
    const invalid = Boolean(query.search && !query.valid);
    const selected = view.state.selection.main;
    const current = matches.findIndex(({ from, to }) => from === selected.from && to === selected.to) + 1;
    const total = matches.length === matchLimit ? `${matchLimit - 1}+` : matches.length;
    const message = invalid ? phrase("Invalid regular expression")
      : !query.search ? ""
      : !total ? phrase("No matches")
      : current ? phrase("Match $1 of $2", current, total)
      : total === 1 ? phrase("1 match") : phrase("$ matches", total);
    if (status.textContent !== message) status.textContent = message;
    field.setAttribute("aria-invalid", String(invalid));
    previous.disabled = next.disabled = one.disabled = all.disabled = !matches.length;
    scoped.disabled = !matches.length || view.state.selection === preview || !view.state.selection.ranges.some((range) => !range.empty);
  }

  function syncQuery() {
    if (field.value !== query.search) field.value = query.search;
    matchCase.setAttribute("aria-pressed", String(query.caseSensitive));
    wholeWord.setAttribute("aria-pressed", String(query.wholeWord));
    regexp.setAttribute("aria-pressed", String(query.regexp));
    matches = [];
    if (query.valid) {
      const cursor = query.getCursor(view.state);
      while (matches.length < matchLimit) {
        const match = cursor.next();
        if (match.done) break;
        matches.push(match.value);
      }
    }
    showMatchCount();
  }

  field.addEventListener("input", () => updateQuery({ search: field.value }));
  dom.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (runScopeHandlers(view, event, "search-panel")) {
      event.preventDefault();
    } else if (event.target === replaceField && event.key === "Enter" &&
        !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      replaceOne();
    } else if (event.target === field && event.key === "Enter") {
      event.preventDefault();
      if (matches.length) (event.shiftKey ? findPrevious : findNext)(view);
    }
  });
  syncQuery();
  return {
    dom,
    top: true,
    destroy: () => { replacePanels.delete(view); },
    mount: () => { field.focus({ preventScroll: true }); field.select(); },
    update: (update) => {
      const latest = getSearchQuery(update.state);
      if (update.docChanged || !latest.eq(query)) {
        query = latest;
        syncQuery();
      } else if (update.selectionSet) {
        showMatchCount();
      }
    },
  };
}
