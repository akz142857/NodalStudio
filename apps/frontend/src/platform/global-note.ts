import { invoke } from "./desktop-invoke";

export const globalNoteSyncEntityId = "code_review_note|personal|nodalstudio:personal-note|markdown";

export interface GlobalNoteDocument {
  markdown: string;
  version: number;
}

export function loadGlobalNote(): Promise<GlobalNoteDocument> {
  return invoke("get_global_note");
}

export function saveGlobalNote(markdown: string, expectedVersion: number): Promise<{
  note: GlobalNoteDocument;
  conflict: boolean;
}> {
  return invoke("save_global_note", { markdown, expectedVersion });
}
