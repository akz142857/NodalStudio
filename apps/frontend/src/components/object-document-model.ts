import type { Translate } from "../i18n";
import type { DatabaseSnapshot, ObjectKey, ProgramDefinition, ViewDefinition, EnumDefinition } from "../platform/types";
export type DocumentObject = ProgramDefinition | ViewDefinition | EnumDefinition;
export function findDocumentObject(snapshot: DatabaseSnapshot | undefined, key: ObjectKey): DocumentObject | undefined {
  const schema = snapshot?.schemas.find((item) => item.name === key.schema);
  if (key.kind === "view") return schema?.views.find((item) => item.key.name === key.name);
  if (key.kind === "enum") return schema?.enums.find((item) => item.key.name === key.name);
  return schema?.programs?.find((item) => item.key.kind === key.kind && item.key.name === key.name);
}

export function formatProgramStatus(
  enabled: string | null | undefined,
  t: Translate,
): string | null {
  if (!enabled) return null;
  switch (enabled) {
    case "O":
      return t("objects.enabledO");
    case "D":
      return t("objects.enabledD");
    case "R":
      return t("objects.enabledR");
    case "A":
    case "enabled":
      return t("objects.enabledA");
    case "ENABLED":
      return t("objects.eventStatusEnabled");
    case "DISABLED":
      return t("objects.eventStatusDisabled");
    case "SLAVESIDE_DISABLED":
      return t("objects.eventStatusSlavesideDisabled");
    default:
      return enabled;
  }
}
