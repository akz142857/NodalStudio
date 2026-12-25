import { invoke } from "./desktop-invoke";

export type CodeGraphTier = "tier1_scip" | "tier0_heuristic";
export type BlastNodeKind = "table" | "column" | "symbol" | "file";
export type BlastTargetKind = "table" | "column" | "symbol" | "git_diff";

export interface GraphFreshness {
  tier: CodeGraphTier;
  baseCommitSha?: string | null;
  headCommitSha?: string | null;
  commitsBehind?: number | null;
  isStale: boolean;
  dirtyFileCount: number;
  overlayApplied: boolean;
  overlayTruncated: boolean;
  indexedAtMs?: number | null;
}

export interface CodeSymbolSummary {
  symbolId: string;
  name: string;
  kind: string;
  relPath: string;
  startLine: number;
  endLine: number;
  language: string;
  fromOverlay: boolean;
}

export interface CodeCallerItem {
  symbol: CodeSymbolSummary;
  edgeKind: string;
  callSitePath: string;
  callSiteLine: number;
  depth: number;
  viaSymbolId: string;
}

export interface CodeCallersResult {
  tier: CodeGraphTier;
  freshness: GraphFreshness;
  matchedSymbols: CodeSymbolSummary[];
  callers: CodeCallerItem[];
  truncated: boolean;
}

export interface BlastRadiusNode {
  id: string;
  kind: BlastNodeKind;
  label: string;
  relPath?: string | null;
  line?: number | null;
  tableKey?: string | null;
  language?: string | null;
  depth: number;
}

export interface BlastRadiusEdge {
  from: string;
  to: string;
  edgeKind: string;
  confidence: string;
  label?: string | null;
}

export interface CrossLayerBlastRadiusResult {
  tier: CodeGraphTier;
  freshness: GraphFreshness;
  targetSummary: string;
  nodes: BlastRadiusNode[];
  edges: BlastRadiusEdge[];
  impactedTables: string[];
  truncated: boolean;
}

export interface LanguageCount {
  language: string;
  files: number;
}

export interface ContextCensusResult {
  tier: CodeGraphTier;
  freshness: GraphFreshness;
  languages: LanguageCount[];
  scannableFiles: number;
  skippedFiles: number;
  scipIndexedFiles: number;
  scipCoveragePercent: number;
  symbolCount: number;
  edgeCount: number;
  linkedTableCount: number;
  tier0LinkedTableCount: number;
  scipLinkedTableCount: number;
  dirtyFileCount: number;
}

export interface ScipImportReceipt {
  snapshotId: string;
  repoKey: string;
  commitSha?: string | null;
  scipSha256: string;
  documentsIndexed: number;
  documentsDropped: number;
  symbolsIndexed: number;
  symbolsDropped: number;
  edgesIndexed: number;
  tableLineageIndexed: number;
  indexedAtMs: number;
}

export interface InspectCodeGraphBlastRadiusInput {
  projectId: string;
  sourceId?: string | null;
  snapshotId?: string | null;
  targetKind: BlastTargetKind;
  tableKey?: string | null;
  column?: string | null;
  symbol?: string | null;
  relPath?: string | null;
  maxDepth?: number;
}

export interface InspectCodeGraphCallersInput {
  projectId: string;
  symbol: string;
  relPath?: string | null;
  depth?: number;
  limit?: number;
}

export interface GetCodeGraphCensusInput {
  projectId: string;
  sourceId?: string | null;
  snapshotId?: string | null;
}

export interface ImportCodeGraphScipInput {
  projectId: string;
  scipPath?: string | null;
  sourceId?: string | null;
  snapshotId?: string | null;
}

export interface CodeGraphLocationTarget {
  projectId: string;
  path: string;
  line?: number | null;
}

export interface CodeGraphPlatform {
  blastRadius(input: InspectCodeGraphBlastRadiusInput): Promise<CrossLayerBlastRadiusResult>;
  callers(input: InspectCodeGraphCallersInput): Promise<CodeCallersResult>;
  census(input: GetCodeGraphCensusInput): Promise<ContextCensusResult>;
  importScip(input: ImportCodeGraphScipInput): Promise<ScipImportReceipt>;
  pickScipFile(): Promise<string | null>;
}

/** Canonical dotted table identifier matching `local_code_graph::canonical_table_key`. */
export function canonicalTableKey(schema: string, name: string): string {
  const quoteIdentifier = (value: string) =>
    value.includes(".") || value.includes('"') || value.trim() !== value
      ? `"${value.replaceAll('"', '""')}"`
      : value;
  return `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`;
}

export function createTauriCodeGraphPlatform(): CodeGraphPlatform {
  return {
    blastRadius: (input) =>
      invoke<CrossLayerBlastRadiusResult>("inspect_code_graph_blast_radius", { input }),
    callers: (input) =>
      invoke<CodeCallersResult>("inspect_code_graph_callers", { input }),
    census: (input) =>
      invoke<ContextCensusResult>("get_code_graph_census", { input }),
    importScip: (input) =>
      invoke<ScipImportReceipt>("import_code_graph_scip", { input }),
    pickScipFile: () => invoke<string | null>("pick_code_graph_scip_file"),
  };
}

export function createWebCodeGraphPlatform(): CodeGraphPlatform | undefined {
  return undefined;
}
