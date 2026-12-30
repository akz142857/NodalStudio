import { Channel } from "@tauri-apps/api/core";
import { invoke } from "./desktop-invoke";

export interface FileTableReference {
  schema: string;
  table: string;
  columns: string[];
  candidate: boolean;
}

export interface FileReferences {
  tables: FileTableReference[];
  partial: boolean;
}

export interface VerificationTarget {
  sourceId: string;
  snapshotId: string;
  connectionRevision: string;
  parentRevision?: string;
  schema: string;
  table: string;
  column?: string;
}

export interface VerificationSample {
  queryId: string;
  sampled: number;
  nulls: number | null;
  durationMs: number;
}

export interface CodeDatabasePlatform {
  inspect(input: {
    projectId: string;
    sourceId: string;
    snapshotId: string;
    path: string;
    before?: string;
    after?: string;
  }): Promise<{ before: FileReferences; after: FileReferences }>;
  preview(input: VerificationTarget): Promise<{ sql: string; binding: string }>;
  execute(input: VerificationTarget & { queryId: string; sql: string; binding: string }, registered: () => void): Promise<VerificationSample>;
}

export const codeDatabase: CodeDatabasePlatform = {
  inspect: input => invoke("inspect_code_references", { input }),
  preview: input => invoke("preview_code_verification", { input }),
  execute(input, registered) {
    const onRegistered = new Channel<null>();
    onRegistered.onmessage = registered;
    return invoke("execute_code_verification", { input, onRegistered });
  },
};
