import { hasActiveTerminalComposition } from "./terminal/terminal-input";

const activeComposition = new WeakMap<Document, Element>();
const editorComposition = new WeakMap<HTMLElement, () => boolean>();

// Read the editor's state without loading the editor in the application shell.
export function registerKeyboardComposition(content: HTMLElement, isActive: () => boolean): () => void {
  editorComposition.set(content, isActive);
  return () => { editorComposition.delete(content); };
}

export function observeKeyboardComposition(root: Document): () => void {
  const start = (event: Event) => {
    if (event.target instanceof Element) activeComposition.set(root, event.target);
  };
  const finish = (event: Event) => {
    const active = activeComposition.get(root);
    if (active && event.target instanceof Node && active.contains(event.target)) {
      activeComposition.delete(root);
    }
  };
  root.addEventListener("compositionstart", start, true);
  root.addEventListener("compositionend", finish, true);
  root.addEventListener("focusout", finish, true);
  return () => {
    root.removeEventListener("compositionstart", start, true);
    root.removeEventListener("compositionend", finish, true);
    root.removeEventListener("focusout", finish, true);
    activeComposition.delete(root);
  };
}

export function hasActiveKeyboardComposition(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (activeComposition.get(target.ownerDocument)?.contains(target) || hasActiveTerminalComposition(target)) {
    return true;
  }
  const content = target.closest<HTMLElement>(".cm-content");
  return Boolean(content && editorComposition.get(content)?.());
}

export function isKeyboardComposing(event: KeyboardEvent, target?: EventTarget | null): boolean {
  if (event.isComposing || event.keyCode === 229) return true;
  const origin = target ?? event.target;
  return hasActiveKeyboardComposition(origin instanceof Element ? origin : document.activeElement);
}
