import { useCallback, useEffect, useState, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { SCOPED_SELECT_ALL_EVENT } from "../editor-selection";
import { isKeyboardComposing } from "../keyboard-composition";
import { matchesCodeShortcut, usesAppleKeyboard } from "../command-shortcuts";
import { navigateFiles } from "./code-directory-tree-utils";

const rowSelector = "button[data-code-entry]";
const isTreeTarget = (target: EventTarget | null, list: HTMLElement | null): target is HTMLElement =>
  target instanceof HTMLElement && (target === list || target.matches(rowSelector));
const pathOf = (row: HTMLElement) => row.dataset.codeEntry!;
const visiblePaths = (list: HTMLElement) => Array.from(list.querySelectorAll<HTMLElement>(rowSelector), pathOf);

interface Selection {
  anchor: string;
  paths: ReadonlySet<string>;
}

// Use exactly the rows that were rendered, including expanded descendants,
// compact folder tails and the current sort/filter order. No extra directory reads.
export function useCodeTreeSelection(
  list: RefObject<HTMLDivElement | null>, enabled: boolean, active: string | undefined, scope: string, reveal?: { path: string },
) {
  const [state, setState] = useState<{ scope: string; active?: string; reveal?: typeof reveal; selection?: Selection }>({ scope });
  if (state.selection && (state.scope !== scope || state.active !== active || state.reveal !== reveal)) {
    setState({ scope, active, reveal });
  }
  const selection = state.selection;
  const selected = selection?.paths;
  const update = useCallback((anchor: string, paths: Iterable<string>) =>
    setState({ scope, active, reveal, selection: { anchor, paths: new Set(paths) } }), [scope, active, reveal]);
  const single = (path: string) => update(path, path ? [path] : []);
  const selectAll = useCallback((container: HTMLElement) => {
    const rows = visiblePaths(container);
    update(rows[0] ?? "", rows);
  }, [update]);

  useEffect(() => {
    const container = list.current;
    if (!enabled || !container) return;
    const onSelectAll = (event: Event) => {
      if (event.defaultPrevented || !isTreeTarget(event.target, container)) return;
      event.preventDefault();
      selectAll(container);
    };
    container.addEventListener(SCOPED_SELECT_ALL_EVENT, onSelectAll);
    return () => container.removeEventListener(SCOPED_SELECT_ALL_EVENT, onSelectAll);
  }, [enabled, list, selectAll]);

  function range(path: string, append: boolean, fallback?: string) {
    if (!list.current) return;
    const rows = visiblePaths(list.current);
    const anchor = selection?.anchor || fallback || active;
    const start = anchor ? rows.indexOf(anchor) : -1;
    const end = rows.indexOf(path);
    if (!anchor || start < 0 || end < 0) return single(path);
    const slice = rows.slice(Math.min(start, end), Math.max(start, end) + 1);
    update(anchor, append && selected ? [...selected, ...slice] : slice);
  }

  function click(event: MouseEvent<HTMLDivElement>) {
    const row = event.target instanceof Element && event.target.closest<HTMLButtonElement>(rowSelector);
    if (!row || event.defaultPrevented) return;
    const path = pathOf(row);
    const toggle = event.metaKey || event.ctrlKey;
    if (!event.shiftKey && !toggle) return single(path);
    event.preventDefault();
    event.stopPropagation();
    row.focus({ preventScroll: true });
    if (event.shiftKey) return range(path, toggle);
    const next = new Set(selected ?? (active ? [active] : []));
    if (next.has(path)) next.delete(path);
    else next.add(path);
    update(path, next);
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
    const current = event.target;
    if (isTreeTarget(current, list.current)) {
      if (matchesCodeShortcut(event.nativeEvent, "Mod+A", usesAppleKeyboard())) {
        event.preventDefault();
        event.stopPropagation();
        selectAll(event.currentTarget);
        return;
      }
      if (event.key === "Escape" && selection) {
        event.preventDefault();
        event.stopPropagation();
        single(current.dataset.codeEntry ?? "");
        return;
      }
    }
    const target = navigateFiles(event);
    if (!target) return;
    const path = pathOf(target);
    if (event.shiftKey && path && current instanceof HTMLElement) range(path, false, pathOf(current));
    else single(path ?? "");
  }

  function selectedPaths(focused?: string) {
    if (!selected) return focused ? [focused] : [];
    if (!selected.size || !list.current) return [];
    return visiblePaths(list.current).filter(item => selected.has(item));
  }

  // A context click or drag outside the selection acts on just that row.
  // Keyboard copy still follows the selection when focus was toggled off.
  function pathsFor(path: string) {
    return selected?.has(path) && selected.size > 1 ? selectedPaths() : [path];
  }

  return { selected, click, navigate, single, pathsFor, selectedPaths };
}
