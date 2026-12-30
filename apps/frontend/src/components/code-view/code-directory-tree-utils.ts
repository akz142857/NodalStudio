import { isKeyboardComposing } from "../keyboard-composition";
import type { KeyboardEvent } from "react";
import type { CodeReviewChange, CodeReviewDirectory } from "../../platform/code-review";

const basename = (path: string) => path.split("/").at(-1) ?? path;
const folderName = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

export type TreeEntry = CodeReviewDirectory["entries"][number] & { kind?: CodeReviewChange["kind"] };
export type ChangedPaths = Map<string, Map<string, TreeEntry>>;

export function treeEntryKey(entry: TreeEntry) {
  return entry.directory ? `${entry.path}/` : entry.path;
}

export function indexChangedPaths(changes: readonly CodeReviewChange[]): ChangedPaths {
  const index: ChangedPaths = new Map();
  function add(path: string, directory: boolean, kind: CodeReviewChange["kind"]) {
    const parent = folderName(path);
    let children = index.get(parent);
    if (!children) {
      children = new Map();
      index.set(parent, children);
    }
    const entry = { path, name: basename(path), directory, kind };
    const key = treeEntryKey(entry);
    const previous = children.get(key);
    if (!previous) {
      children.set(key, entry);
      return true;
    }
    if (!directory || previous.kind === kind || previous.kind === "conflict") return false;
    // Mixed changes use the modified color, and conflicts take precedence.
    const merged = kind === "conflict" ? kind : "modified";
    if (previous.kind === merged) return false;
    previous.kind = merged;
    return true;
  }
  for (const { path, kind } of changes) {
    add(path, false, kind);
    const folderKind = kind === "renamed" ? "modified" : kind;
    for (let parent = folderName(path); parent; parent = folderName(parent)) {
      if (!add(parent, true, folderKind)) break;
    }
  }
  return index;
}

// The DOM tree and paged tree have different row stores but the same keyboard contract.
export function treeNavigation(key: string, expanded: boolean | undefined) {
  switch (key) {
    case "ArrowDown": return "next";
    case "ArrowUp": return "previous";
    case "Home": return "first";
    case "End": return "last";
    case "ArrowRight": return expanded === undefined ? "stay" : expanded ? "child" : "toggle";
    case "ArrowLeft": return expanded ? "toggle" : "parent";
  }
}

export function navigateFiles(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || isKeyboardComposing(event.nativeEvent) || event.altKey || event.metaKey || event.ctrlKey) return;
  if (!(event.target instanceof HTMLButtonElement) || !event.target.hasAttribute("data-code-row")) return;
  const current = event.target;
  const expanded = current.getAttribute("aria-expanded");
  const action = treeNavigation(event.key, expanded === null ? undefined : expanded === "true");
  if (!action) return;
  let target: HTMLButtonElement | undefined | null;
  switch (action) {
    case "next":
    case "previous":
    case "first":
    case "last": {
      // Start at the current button instead of scanning an entire project on
      // every arrow key. Closed details and button contents are not rows.
      const walker = document.createTreeWalker(event.currentTarget, NodeFilter.SHOW_ELEMENT, {
        acceptNode(node) {
          if (node instanceof HTMLButtonElement) return node.hasAttribute("data-code-row") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
          return node instanceof HTMLDetailsElement && !node.open ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        },
      });
      if (action === "next" || action === "previous") walker.currentNode = current;
      const row = action === "last" ? walker.lastChild() : action === "previous" ? walker.previousNode() : walker.nextNode();
      if (row instanceof HTMLButtonElement) target = row;
      break;
    }
    case "toggle": current.click(); break;
    case "child": target = current.parentElement?.querySelector(":scope > ul > li > button[data-code-row]"); break;
    case "parent": target = current.parentElement?.parentElement?.closest("li")?.querySelector(":scope > button[data-code-row]"); break;
  }
  event.preventDefault();
  target?.focus();
  return target;
}
