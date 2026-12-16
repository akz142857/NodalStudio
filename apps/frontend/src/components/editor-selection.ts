import { selectAll } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";

export const SCOPED_SELECT_ALL_EVENT = "nodalstudio:select-all";

const SELECTABLE_INPUT_TYPES = new Set([
  "",
  "email",
  "number",
  "password",
  "search",
  "tel",
  "text",
  "url",
]);

function isSelectableTextInput(element: Element | null): element is HTMLInputElement | HTMLTextAreaElement {
  if (element instanceof HTMLTextAreaElement) return !element.disabled;
  if (element instanceof HTMLInputElement) {
    return !element.disabled && SELECTABLE_INPUT_TYPES.has((element.type || "text").toLowerCase());
  }
  return false;
}

function isElementVisible(element: Element): boolean {
  if (!element.isConnected || element.closest("[hidden]")) return false;
  let current: Element | null = element;
  while (current && current !== document.documentElement) {
    if (current instanceof HTMLElement) {
      if (current.hidden || current.getAttribute("aria-hidden") === "true") return false;
      const inlineDisplay = current.style.display;
      if (inlineDisplay === "none") return false;
      if (current.style.visibility === "hidden") return false;
      if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        const computed = window.getComputedStyle(current);
        if (computed.display === "none" || computed.visibility === "hidden") return false;
      }
    }
    current = current.parentElement;
  }
  return true;
}

export function selectAllInCodeMirror(view: EditorView): boolean {
  const scrollTop = view.scrollDOM.scrollTop;
  const scrollLeft = view.scrollDOM.scrollLeft;
  selectAll(view);
  if (!view.hasFocus) {
    view.contentDOM.focus({ preventScroll: true });
  }
  // Keep viewport anchored in place (matching VS Code Cmd+A behavior).
  if (view.scrollDOM.scrollTop !== scrollTop) view.scrollDOM.scrollTop = scrollTop;
  if (view.scrollDOM.scrollLeft !== scrollLeft) view.scrollDOM.scrollLeft = scrollLeft;
  return true;
}

export function selectAllInElement(element: Element): boolean {
  const selection = window.getSelection();
  if (!selection) return false;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

function selectWithinContainer(container: ParentNode): boolean {
  const editors = container.querySelectorAll<HTMLElement>(".cm-editor");
  for (const host of editors) {
    if (!isElementVisible(host)) continue;
    const view = EditorView.findFromDOM(host);
    if (view) return selectAllInCodeMirror(view);
  }
  const scopes = container.querySelectorAll<HTMLElement>("[data-select-all-scope]");
  for (const scope of scopes) {
    if (!isElementVisible(scope)) continue;
    return selectAllInElement(scope);
  }
  return false;
}

export interface ScopedSelectAllOptions {
  activeElement?: Element | null;
  /** When true (browser keydown), let native <input>/<textarea> handle Cmd+A natively. */
  allowNativeInput?: boolean;
}

export function performScopedSelectAll(options: ScopedSelectAllOptions = {}): boolean {
  const active = options.activeElement ?? document.activeElement;

  // 1. Custom widgets (e.g. xterm.js terminal panes) handle select-all before generic <textarea>.
  if (active instanceof Element) {
    const customEvent = new CustomEvent(SCOPED_SELECT_ALL_EVENT, { bubbles: true, cancelable: true });
    active.dispatchEvent(customEvent);
    if (customEvent.defaultPrevented) return true;
  }

  // 2. Native text inputs & textareas.
  if (isSelectableTextInput(active)) {
    if (options.allowNativeInput) return false;
    active.select();
    return true;
  }

  // 3. Focused CodeMirror editor (editable or read-only, including virtualized long documents).
  if (active instanceof Element) {
    const view = active instanceof HTMLElement ? EditorView.findFromDOM(active) : null;
    if (view) return selectAllInCodeMirror(view);

    // 4. Other contenteditable surfaces.
    const editableHost = active.closest<HTMLElement>("[contenteditable='true']");
    if (editableHost) return selectAllInElement(editableHost);

    // 5. Explicitly scoped preview / reader container (e.g. Docs Preview, Markdown/YAML Preview).
    const scope = active.closest<HTMLElement>("[data-select-all-scope]");
    if (scope && isElementVisible(scope)) return selectAllInElement(scope);
  }

  // 6. Respect open modal dialogs — never leak selection behind a modal.
  const modal = (active instanceof Element ? active.closest("dialog[open], [aria-modal='true']") : null)
    ?? document.querySelector("dialog[open], [aria-modal='true']");
  if (modal) {
    return selectWithinContainer(modal);
  }

  // 7. Active workspace document pane (e.g. focus is on tab bar, toolbar, breadcrumb, status bar, or file tree).
  const activeWorkspace = active instanceof Element
    ? active.closest<HTMLElement>(".code-review, .docs-workspace")
    : null;
  if (activeWorkspace && isElementVisible(activeWorkspace)) {
    const detail = activeWorkspace.querySelector<HTMLElement>(".code-review-detail, .docs-main") ?? activeWorkspace;
    if (isElementVisible(detail) && selectWithinContainer(detail)) return true;
  }

  if (!active || active === document.body || active === document.documentElement) {
    const panes = document.querySelectorAll<HTMLElement>(".code-review-detail, .docs-main");
    for (const pane of panes) {
      if (isElementVisible(pane) && selectWithinContainer(pane)) return true;
    }
  }

  return false;
}
