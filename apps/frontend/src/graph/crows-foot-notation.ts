import type { LogicalRelationship } from "../platform/types";

export type CrowsFootSymbol = "one" | "zeroOne" | "many" | "zeroMany";
export type CrowsFootTone =
  | "physical"
  | "logical"
  | "inferred"
  | "muted"
  | "added"
  | "deleted"
  | "modified"
  | "accessibleOrange"
  | "accessibleBlue";

export const CROWS_FOOT_TONE_COLORS: Record<CrowsFootTone, string> = {
  physical: "var(--ds-relation-physical)",
  logical: "var(--ds-relation-logical)",
  inferred: "var(--ds-relation-inferred)",
  muted: "var(--ds-relation-muted)",
  added: "var(--ds-relation-added)",
  deleted: "var(--ds-relation-deleted)",
  modified: "var(--ds-relation-modified)",
  accessibleOrange: "var(--ds-relation-accessible-orange)",
  accessibleBlue: "var(--ds-relation-accessible-blue)",
};

export const CROWS_FOOT_SYMBOLS: readonly CrowsFootSymbol[] = ["one", "zeroOne", "many", "zeroMany"];
export const CROWS_FOOT_TONES: readonly CrowsFootTone[] = [
  "physical",
  "logical",
  "inferred",
  "muted",
  "added",
  "deleted",
  "modified",
  "accessibleOrange",
  "accessibleBlue",
];

export function crowsFootMarkerId(tone: CrowsFootTone, symbol: CrowsFootSymbol, prefix = "nodal-cf"): string {
  return `${prefix}-${tone}-${symbol}`;
}

export function muteCrowsFootMarkerId(markerId: string): string {
  return markerId.replace(
    /-(physical|logical|inferred|muted|added|deleted|modified|accessibleOrange|accessibleBlue)-(one|zeroOne|many|zeroMany)$/,
    "-muted-$2",
  );
}

export function resolveCrowsFootTone(color: string): CrowsFootTone {
  switch (color) {
    case "var(--ds-relation-logical)": return "logical";
    case "var(--ds-relation-inferred)": return "inferred";
    case "var(--ds-relation-muted)": return "muted";
    case "var(--ds-relation-added)": return "added";
    case "var(--ds-relation-deleted)": return "deleted";
    case "var(--ds-relation-modified)": return "modified";
    case "var(--ds-relation-accessible-orange)": return "accessibleOrange";
    case "var(--ds-relation-accessible-blue)": return "accessibleBlue";
    default: return "physical";
  }
}

export function resolvePhysicalCrowsFoot(options: {
  sourceNullable: boolean;
  sourceUnique: boolean;
}): { start: CrowsFootSymbol; end: CrowsFootSymbol } {
  return {
    start: options.sourceUnique ? "zeroOne" : "zeroMany",
    end: options.sourceNullable ? "zeroOne" : "one",
  };
}

export function resolveLogicalCrowsFoot(
  cardinality: LogicalRelationship["cardinality"],
): { start: CrowsFootSymbol; end: CrowsFootSymbol } | undefined {
  switch (cardinality) {
    case "oneToOne": return { start: "one", end: "one" };
    case "oneToMany": return { start: "one", end: "many" };
    case "manyToMany": return { start: "many", end: "many" };
    case "manyToOne": return { start: "many", end: "one" };
    case "unspecified":
    default:
      return undefined;
  }
}
