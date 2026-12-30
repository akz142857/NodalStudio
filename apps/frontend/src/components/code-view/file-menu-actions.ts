import type { ReactNode } from "react";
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
    copy?: () => void;
    duplicate?: () => void;
    source?: string;
    pasteLabel?: string;
    pasteMode?: "cut" | "copy";
    paste?: () => void;
    rename?: () => void;
    remove?: SchemaObjectMenuAction;
    trailing?: {
      cut?: ReactNode;
      copy?: ReactNode;
      paste?: ReactNode;
      rename?: ReactNode;
    };
  },
): SchemaObjectMenuAction[] {
  const { source, pasteMode = "cut", cut, copy, duplicate, paste, rename, remove, trailing } = options;
  const destination = folder ? path : path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const actions: SchemaObjectMenuAction[] = [];
  if (path && cut) {
    actions.push({ label: t("codeReview.files.cutItem"), separatorBefore: true, trailing: trailing?.cut, run: cut });
  }
  if (path && copy) {
    actions.push({
      label: t("codeReview.files.copyItem"),
      separatorBefore: actions.length === 0,
      trailing: trailing?.copy,
      run: copy,
    });
  }
  const canPaste = Boolean(
    source &&
      paste &&
      destination !== source &&
      !destination.startsWith(source + "/") &&
      (pasteMode === "copy" ||
        (source !== path && destination !== source.slice(0, Math.max(0, source.lastIndexOf("/"))))),
  );
  if (canPaste && paste) {
    actions.push({
      label: options.pasteLabel ?? t(folder ? "codeReview.files.pasteItem" : "codeReview.files.pasteIntoFolder"),
      separatorBefore: actions.length === 0,
      trailing: trailing?.paste,
      run: paste,
    });
  }
  if (path && duplicate) {
    actions.push({ label: t("docs.duplicate"), run: duplicate });
  }
  if (path && rename) {
    actions.push({
      label: t("codeReview.files.renameItem"),
      separatorBefore: true,
      trailing: trailing?.rename,
      run: rename,
    });
  }
  if (path && remove) actions.push({ separatorBefore: !rename, ...remove });
  return actions;
}
