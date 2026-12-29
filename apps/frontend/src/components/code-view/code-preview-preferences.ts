import { workspaceStorage } from "../../platform/workspace-storage";
import { syncWorkspaceRecordInBackground } from "../../platform/workspace-records";

type PreviewPreference = "markdown" | "yaml";
const preferenceKey = (kind: PreviewPreference) => `nodalstudio.code.${kind}Preview`;

export function readCodePreviewPreference(kind: PreviewPreference): boolean {
  try {
    return workspaceStorage.getItem(preferenceKey(kind)) !== "false";
  } catch {
    return true;
  }
}

export function saveCodePreviewPreference(kind: PreviewPreference, enabled: boolean) {
  const recordKey = preferenceKey(kind);
  const value = String(enabled);
  try {
    workspaceStorage.setItem(recordKey, value);
    syncWorkspaceRecordInBackground({
      entityType: "user_preference",
      scopeKey: "global",
      recordKey,
      payloadJson: JSON.stringify({ value }),
    });
  } catch { /* ignore storage errors */ }
}
