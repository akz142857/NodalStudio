import type { Translate } from "../../i18n";

const messages = {
  displaced: "docs.displaced",
  access: "docs.access",
  invalid: "docs.invalid",
  conflict: "docs.conflict",
  recover: "docs.recover",
  missing: "docs.missing",
  large: "docs.large",
  encoding: "docs.encoding",
  trash: "docs.trashFailed",
  exists: "docs.exists",
  pending: "docs.pending",
  write: "docs.write",
  media: "docs.media",
  backup: "docs.backup",
  changed: "docs.changed",
  sourceUnavailable: "docs.sourceUnavailable",
  otherProject: "docs.otherProject",
  changedEvidence: "docs.changedEvidence",
  verifyWrite: "docs.verifyWrite",
  queryLimit: "docs.queryLimit",
  searchChanged: "docs.searchChanged",
  selectionChanged: "docs.selectionChanged",
  treeLimit: "docs.treeLimit",
  limit: "docs.limit",
  linkMissing: "docs.linkMissing",
} as const;
export function errorText(t: Translate, error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  return t(Object.hasOwn(messages, code) ? messages[code as keyof typeof messages] : "docs.failed");
}
