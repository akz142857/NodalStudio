import type { Translate } from "../../i18n";

const messages = {
  codeEditPending: "codeReview.edit.pending",
  displaced: "docs.displaced",
  access: "docs.access",
  invalid: "docs.invalid",
  conflict: "docs.conflict",
  recover: "docs.recover",
  missing: "docs.missing",
  codeReviewClipboardEmpty: "codeReview.files.clipboardEmpty",
  codeReviewClipboardChanged: "codeReview.files.clipboardChanged",
  codeReviewClipboardLimit: "codeReview.files.clipboardLimit",
  codeReviewClipboardImageLarge: "codeReview.files.clipboardImageLarge",
  codeReviewClipboardImageInvalid: "codeReview.files.clipboardImageInvalid",
  codeReviewFileActionUnavailable: "codeReview.files.actionFailed",
  pasteFailed: "codeReview.files.pasteFailed",
  dropFailed: "codeReview.files.dropFailed",
  imageInvalid: "docs.imageInvalid",
  imageLarge: "docs.imageLarge",
  imageBusy: "docs.imageBusy",
  imageCancelled: "docs.imageCancelled",
  imageFolder: "docs.imageFolder",
  imageSavedOnly: "docs.imageSavedOnly",
  readFailed: "docs.readFailed",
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
  // The Store purchase gate runs before Docs IPC and returns a shared message.
  if (code.startsWith("This operation requires a verified Mac App Store purchase.")) {
    return t("docs.verifyPurchase");
  }
  return t(Object.hasOwn(messages, code) ? messages[code as keyof typeof messages] : "docs.failed");
}
