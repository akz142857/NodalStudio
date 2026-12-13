import type { Translate } from "../../i18n";
import type { CodeNewEntryKind } from "../../platform/code-review";
import type { SchemaObjectMenuAction } from "../SchemaObjectMenu";

export function createFileActions(
  t: Translate,
  start: (kind: CodeNewEntryKind) => void,
  separate = false,
): SchemaObjectMenuAction[] {
  return [
    { label: t("codeReview.files.newFile"), separatorBefore: separate, run: () => start("file") },
    { label: t("codeReview.files.newFolder"), run: () => start("folder") },
  ];
}

export function filePathActions(
  t: Translate,
  path: string,
  copy: (path: string) => void,
  absolute?: () => void,
): SchemaObjectMenuAction[] {
  const actions: SchemaObjectMenuAction[] = [];
  if (absolute) actions.push({ label: t("codeReview.menu.copyPath"), separatorBefore: true, run: absolute });
  if (path)
    actions.push({ label: t("codeReview.menu.copyRelativePath"), separatorBefore: !absolute, run: () => copy(path) });
  return actions;
}

export function fileEditActions(
  t: Translate,
  path: string,
  folder: boolean,
  options: {
    cut?: () => void;
    source?: string;
    paste?: () => void;
    rename?: () => void;
    remove?: SchemaObjectMenuAction;
  },
): SchemaObjectMenuAction[] {
  const { source, cut, paste, rename, remove } = options;
  const destination = folder ? path : path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const actions: SchemaObjectMenuAction[] = [];
  if (path && cut) actions.push({ label: t("codeReview.files.cutItem"), separatorBefore: true, run: cut });
  if (
    source &&
    paste &&
    source !== path &&
    destination !== source &&
    !destination.startsWith(source + "/") &&
    destination !== source.slice(0, Math.max(0, source.lastIndexOf("/")))
  ) {
    actions.push({ label: t(folder ? "codeReview.files.pasteItem" : "codeReview.files.pasteIntoFolder"), run: paste });
  }
  if (path && rename) actions.push({ label: t("codeReview.files.renameItem"), separatorBefore: true, run: rename });
  if (path && remove) actions.push({ separatorBefore: !rename, ...remove });
  return actions;
}
