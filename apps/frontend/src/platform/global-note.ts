import { invoke } from "./desktop-invoke";
import { workspaceGeneration } from "./workspace-storage";

function writeNote<T>(command: string, input: Record<string, unknown>) {
  const workspaceResetGeneration = workspaceGeneration();
  if (workspaceResetGeneration === undefined) return Promise.reject<T>(new Error("Workspace reset status unavailable."));
  return invoke<T>(command, { ...input, workspaceResetGeneration });
}

export const legacyGlobalNoteIds = ["first", "second", "third"] as const;
export const globalNoteCreateLimit = 3;
export type GlobalNoteId = typeof legacyGlobalNoteIds[number] | `note-${string}`;

export interface GlobalNoteEntry {
  id: GlobalNoteId;
  alias: string | null;
  number?: number;
}

export interface RemovedGlobalNote extends GlobalNoteEntry {
  undoToken: string;
  removedAt: string;
}

const noteEntityPrefix = "code_review_note|personal|nodalstudio:personal-note|";

export function isAddedGlobalNoteId(id: string): id is `note-${string}` {
  return /^note-\d{13}-[0-9a-f]{32}$/.test(id);
}

export function idForGlobalNoteEntity(entityId: string): GlobalNoteId | undefined {
  if (!entityId.startsWith(noteEntityPrefix)) return undefined;
  const key = entityId.slice(noteEntityPrefix.length);
  if (key === "markdown") return "first";
  if (key === "markdown-2") return "second";
  if (key === "markdown-3") return "third";
  return isAddedGlobalNoteId(key) ? key : undefined;
}

export function isGlobalNoteAliasEntity(entityId: string): boolean {
  const prefix = `${noteEntityPrefix}alias-`;
  return entityId.startsWith(prefix) && idForGlobalNoteEntity(`${noteEntityPrefix}${entityId.slice(prefix.length)}`) !== undefined;
}

export interface GlobalNoteDocument {
  markdown: string;
  version: number;
}

export function listGlobalNotes(): Promise<GlobalNoteEntry[]> {
  return invoke("list_global_notes");
}

export function createGlobalNote(markdown?: string): Promise<{ notes: GlobalNoteEntry[]; createdId: GlobalNoteId | null }> {
  return writeNote("create_global_note", { markdown });
}

export function listRemovedGlobalNotes(): Promise<RemovedGlobalNote[]> {
  return invoke("list_removed_global_notes");
}

export function setGlobalNoteAlias(id: GlobalNoteId, alias: string): Promise<string | null> {
  return writeNote("set_global_note_alias", { id, alias });
}

export function removeGlobalNote(id: GlobalNoteId): Promise<{ notes: GlobalNoteEntry[]; undoToken: string | null }> {
  return writeNote("remove_global_note", { id });
}

export function undoGlobalNoteRemoval(id: GlobalNoteId, undoToken: string): Promise<GlobalNoteEntry[]> {
  return writeNote("undo_global_note_removal", { id, undoToken });
}

export function loadGlobalNote(slot: GlobalNoteId): Promise<GlobalNoteDocument> {
  return invoke("get_global_note", { slot });
}

export function saveGlobalNote(markdown: string, expectedVersion: number, slot: GlobalNoteId): Promise<{
  note: GlobalNoteDocument;
  conflict: boolean;
}> {
  return writeNote("save_global_note", { markdown, expectedVersion, slot });
}
