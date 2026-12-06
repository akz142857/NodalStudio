import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { useI18n } from "../i18n";
import {
  createGlobalNote, globalNoteCreateLimit, isAddedGlobalNoteId, legacyGlobalNoteIds, listGlobalNotes,
  listRemovedGlobalNotes, loadGlobalNote, removeGlobalNote, saveGlobalNote, setGlobalNoteAlias, undoGlobalNoteRemoval,
  type GlobalNoteDocument, type GlobalNoteEntry, type GlobalNoteId, type RemovedGlobalNote,
} from "../platform/global-note";
import { useUpdateBlocker } from "../platform/update-guard";

const globalNoteQueryKey = ["global-note"] as const;
const noteListQueryKey = ["global-notes"] as const;
const removedNoteListQueryKey = ["global-notes-removed"] as const;
const selectedNoteKey = "nodalstudio:global-note:selected-page";
const draftKeyPrefix = "nodalstudio-global-note-draft:";
const initialNotes: GlobalNoteEntry[] = [{ id: "first", alias: null }];

const noteQuery = (slot: GlobalNoteId) => queryOptions({
  queryKey: slot === "first" ? globalNoteQueryKey : [...globalNoteQueryKey, slot] as const,
  queryFn: async ({ client, queryKey }) => {
    const fetched = await loadGlobalNote(slot);
    // A read can finish after an edit has committed.
    const current = client.getQueryData<GlobalNoteDocument>(queryKey);
    return current && current.version > fetched.version ? current : fetched;
  },
});

function appendMarkdown(markdown: string, text: string): string {
  if (!markdown) return text;
  const separator = markdown.endsWith("\n\n") ? "" : markdown.endsWith("\n") ? "\n" : "\n\n";
  return markdown + separator + text;
}

interface NoteSelection {
  text: string;
  x: number;
  y: number;
  origin: HTMLElement;
}

interface NotePage {
  draft?: GlobalNoteDocument;
  entry?: GlobalNoteEntry;
  durable?: boolean;
  conflict?: GlobalNoteDocument;
  saveAfter: number;
  saving: boolean;
  saveFailed: boolean;
  appendFailed: boolean;
  appendCount: number;
}

const blankPage: NotePage = { saveAfter: 0, saving: false, saveFailed: false, appendFailed: false, appendCount: 0 };

interface NoteWork {
  writing?: Promise<GlobalNoteDocument | undefined>;
  editRevision: number;
  queuedAppend: string;
  loadingForAppend: boolean;
}

interface RemovedNote {
  id: GlobalNoteId;
  name: string;
  token: string;
}

function readDrafts() {
  const drafts = new Map<GlobalNoteId, NotePage>();
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(draftKeyPrefix)) continue;
      const id = key.slice(draftKeyPrefix.length);
      if (!isAddedGlobalNoteId(id) && !legacyGlobalNoteIds.some((legacy) => id === legacy)) continue;
      try {
        const saved = JSON.parse(localStorage.getItem(key) ?? "null") as {
          draft?: Partial<GlobalNoteDocument>;
          entry?: Partial<GlobalNoteEntry>;
        } | null;
        const draft = saved?.draft;
        if (typeof draft?.markdown === "string" && typeof draft.version === "number" && Number.isSafeInteger(draft.version)) {
          const entry = saved?.entry;
          drafts.set(id as GlobalNoteId, { ...blankPage, draft: { markdown: draft.markdown, version: draft.version },
            entry: entry?.id === id ? { id: entry.id, alias: typeof entry.alias === "string" ? entry.alias : null,
              number: typeof entry.number === "number" ? entry.number : undefined } : undefined, durable: true });
        }
      } catch { /* One unreadable entry should not prevent recovery of other drafts. */ }
    }
  } catch { /* The normal note store is still available if local storage is disabled. */ }
  return drafts;
}

function readSelectedNote(): GlobalNoteId {
  try {
    const saved = localStorage.getItem(selectedNoteKey);
    if (saved && isAddedGlobalNoteId(saved)) return saved;
    return legacyGlobalNoteIds.find((id) => id === saved) ?? "first";
  } catch { return "first"; }
}

export function useGlobalNote(enabled: boolean) {
  const client = useQueryClient();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [previewSlots, setPreviewSlots] = useState<ReadonlySet<GlobalNoteId>>(() => new Set());
  const [selectedSlot, setSlot] = useState(readSelectedNote);
  const [selection, setSelection] = useState<NoteSelection>();
  const [pages, setPages] = useState(readDrafts);
  const currentPages = useRef(pages);
  const work = useRef(new Map<GlobalNoteId, NoteWork>());
  const activityRevision = useRef(0);
  const creating = useRef(false);
  const [addPending, setAddPending] = useState(false);
  const [addFailed, setAddFailed] = useState(false);
  const savingAlias = useRef(false);
  const [aliasPending, setAliasPending] = useState(false);
  const changingRemoval = useRef(false);
  const [removalPending, setRemovalPending] = useState(false);
  const [removalError, setRemovalError] = useState<"remove" | "undo">();
  const [removed, setRemoved] = useState<RemovedNote[]>([]);

  const hasDraft = [...pages.values()].some((page) => Boolean(page.draft));
  const list = useQuery({ queryKey: noteListQueryKey, queryFn: listGlobalNotes, enabled: enabled && (open || hasDraft) });
  const trash = useQuery({ queryKey: removedNoteListQueryKey, queryFn: listRemovedGlobalNotes, enabled: enabled && open, retry: false });
  const notes = list.data ?? initialNotes;
  const slot = list.data?.some((note) => note.id === selectedSlot) === false ? notes[0]?.id ?? "first" : selectedSlot;
  const undo = removed.at(-1);
  const active = pages.get(slot) ?? blankPage;
  const previewing = previewSlots.has(slot);
  const orphanDrafts = [...pages].flatMap(([id, page]) => list.data && page.draft && !notes.some((note) => note.id === id)
    ? [{ id, entry: page.entry ?? trash.data?.find((note) => note.id === id), markdown: page.draft.markdown, durable: page.durable }] : []);
  const troubledSlots = new Set([...pages].flatMap(([id, page]) => page.conflict || page.saveFailed || page.appendFailed ? [id] : []));
  const { data, isError, refetch } = useQuery({
    ...noteQuery(slot), enabled: enabled && open && notes.length > 0 && (!isAddedGlobalNoteId(slot) || !!list.data), refetchOnWindowFocus: true,
  });
  useUpdateBlocker(t("globalNote.finishSaving"), addPending || aliasPending || removalPending
    || [...pages].some(([id, page]) => page.appendFailed || (page.draft
      && (!page.durable || !list.data || notes.some((entry) => entry.id === id)))));

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      void client.invalidateQueries({ queryKey: globalNoteQueryKey });
      void client.invalidateQueries({ queryKey: noteListQueryKey });
      void client.invalidateQueries({ queryKey: removedNoteListQueryKey });
    };
    window.addEventListener("nodalstudio:ops-sync-updated", refresh);
    return () => window.removeEventListener("nodalstudio:ops-sync-updated", refresh);
  }, [client, enabled]);

  const noteWork = useCallback((id: GlobalNoteId) => {
    const current = work.current.get(id);
    if (current) return current;
    const created: NoteWork = { editRevision: 0, queuedAppend: "", loadingForAppend: false };
    work.current.set(id, created);
    return created;
  }, []);

  const updatePage = useCallback((id: GlobalNoteId, update: (page: NotePage) => Partial<NotePage>) => {
    const previous = currentPages.current.get(id) ?? blankPage;
    const page = { ...previous, ...update(previous) };
    if (previous.draft !== page.draft) {
      try {
        const key = `${draftKeyPrefix}${id}`;
        if (page.draft) localStorage.setItem(key, JSON.stringify({ draft: page.draft, entry: page.entry }));
        else localStorage.removeItem(key);
        page.durable = Boolean(page.draft);
      } catch {
        page.durable = false;
      }
    }
    currentPages.current = new Map(currentPages.current).set(id, page);
    setPages(currentPages.current);
  }, []);

  const writeDraft = useCallback((id: GlobalNoteId, draft: GlobalNoteDocument) => {
    const job = noteWork(id);
    if (job.writing) return job.writing;
    updatePage(id, () => ({ saving: true, saveFailed: false }));
    const pending = Promise.resolve().then(() => saveGlobalNote(draft.markdown, draft.version, id))
      .then((result) => {
        client.setQueryData<GlobalNoteDocument>(noteQuery(id).queryKey, (previous) =>
          previous && previous.version > result.note.version ? previous : result.note);
        if (result.conflict) {
          updatePage(id, () => ({ conflict: result.note }));
          return undefined;
        }
        updatePage(id, ({ draft: current }) => ({
          draft: current && current.markdown !== draft.markdown ? { ...current, version: result.note.version } : undefined,
        }));
        return result.note;
      })
      .catch(() => {
        updatePage(id, () => ({ saveFailed: true }));
        return undefined;
      })
      .finally(() => {
        job.writing = undefined;
        updatePage(id, () => ({ saving: false }));
      });
    job.writing = pending;
    return pending;
  }, [client, noteWork, updatePage]);

  function persist() {
    const page = currentPages.current.get(slot);
    return page?.draft && !page.conflict ? writeDraft(slot, page.draft) : Promise.resolve(undefined);
  }

  async function flushPage(id: GlobalNoteId, { draft, conflict }: NotePage) {
    const job = noteWork(id);
    if (conflict || job.queuedAppend || job.loadingForAppend) return false;
    if (!draft) return true;
    const revision = job.editRevision;
    const saved = await writeDraft(id, draft);
    if (!saved || job.editRevision !== revision) return false;
    if (saved.markdown === draft.markdown) return true;
    // An earlier autosave was already in flight. Flush the latest text against its committed version.
    const latest = await writeDraft(id, { markdown: draft.markdown, version: saved.version });
    return latest?.markdown === draft.markdown && job.editRevision === revision;
  }

  useEffect(() => {
    if (!enabled || !list.data) return;
    const pending = [...pages].flatMap(([id, page]) => list.data?.some((note) => note.id === id)
      && page.draft && !page.saving && !page.saveFailed && !page.conflict
      ? [{ id, draft: page.draft, saveAfter: page.saveAfter }] : []);
    if (!pending.length) return;
    const next = Math.min(...pending.map((page) => page.saveAfter));
    const timer = window.setTimeout(() => {
      const now = Math.max(next, Date.now());
      for (const page of pending) {
        if (page.saveAfter <= now) void writeDraft(page.id, page.draft);
      }
    }, Math.max(0, next - Date.now()));
    return () => window.clearTimeout(timer);
  }, [enabled, list.data, pages, writeDraft]);

  function change(markdown: string) {
    if ((!data && !active.draft) || changingRemoval.current) return;
    activityRevision.current += 1;
    noteWork(slot).editRevision += 1;
    const saveAfter = Date.now() + 320;
    updatePage(slot, ({ draft }) => ({ draft: { markdown, version: draft?.version ?? data?.version ?? 0 },
      entry: notes.find((note) => note.id === slot), saveFailed: false, saveAfter }));
  }

  async function flushAppend(id = slot) {
    const job = noteWork(id);
    if (job.loadingForAppend || !job.queuedAppend) return;
    job.loadingForAppend = true;
    updatePage(id, () => ({ appendFailed: false }));
    try {
      const saved = await client.fetchQuery(noteQuery(id));
      const text = job.queuedAppend;
      job.queuedAppend = "";
      const saveAfter = Date.now() + 320;
      updatePage(id, ({ draft, appendCount }) => ({
        draft: { markdown: appendMarkdown(draft?.markdown ?? saved.markdown, text), version: draft?.version ?? saved.version },
        appendCount: appendCount + 1, saveFailed: false, saveAfter,
      }));
    } catch {
      updatePage(id, () => ({ appendFailed: true }));
    } finally {
      job.loadingForAppend = false;
    }
  }

  function append(text: string) {
    activityRevision.current += 1;
    setOpen(true);
    const enqueue = (id: GlobalNoteId) => {
      const job = noteWork(id);
      job.editRevision += 1;
      job.queuedAppend = appendMarkdown(job.queuedAppend, text);
      void flushAppend(id);
    };
    if (list.data?.length) enqueue(slot);
    else {
      void client.fetchQuery({ queryKey: noteListQueryKey, queryFn: listGlobalNotes }).then(async (entries) => {
        const id = entries.find((note) => note.id === selectedSlot)?.id ?? entries[0]?.id ?? await addNote()
          ?? client.getQueryData<GlobalNoteEntry[]>(noteListQueryKey)?.[0]?.id;
        if (id) enqueue(id);
      }).catch(() => { /* The list query exposes its retry control. */ });
    }
  }

  function resolveConflict(keepBoth: boolean) {
    const { conflict } = active;
    if (!conflict) return;
    activityRevision.current += 1;
    noteWork(slot).editRevision += 1;
    const saveAfter = Date.now() + 320;
    updatePage(slot, ({ draft }) => ({
      conflict: undefined, saveAfter,
      draft: keepBoth && draft ? {
        markdown: draft.markdown.trim() && conflict.markdown.trim() && draft.markdown !== conflict.markdown
          ? appendMarkdown(appendMarkdown(draft.markdown, "---"), conflict.markdown)
          : draft.markdown.trim() ? draft.markdown : conflict.markdown,
        version: conflict.version,
      } : undefined,
    }));
  }

  function showNote(next: GlobalNoteId) {
    setSlot(next);
    try { localStorage.setItem(selectedNoteKey, next); } catch { /* Keep the selection for this session. */ }
  }

  function selectSlot(next: GlobalNoteId) {
    if (slot === next) return;
    void persist();
    showNote(next);
  }

  function setPreviewing(next: boolean) {
    setPreviewSlots((current) => {
      const updated = new Set(current);
      if (next) updated.add(slot);
      else updated.delete(slot);
      return updated;
    });
  }

  async function addNote(markdown?: string) {
    if (creating.current || changingRemoval.current || notes.length >= globalNoteCreateLimit) return;
    creating.current = true;
    activityRevision.current += 1;
    setAddPending(true);
    setAddFailed(false);
    if (markdown === undefined) void persist();
    try {
      const result = await createGlobalNote(markdown);
      await client.cancelQueries({ queryKey: noteListQueryKey });
      client.setQueryData(noteListQueryKey, result.notes);
      if (result.createdId) showNote(result.createdId);
      void client.invalidateQueries({ queryKey: noteListQueryKey });
      if (!result.createdId && markdown !== undefined) setAddFailed(true);
      return result.createdId ?? undefined;
    } catch {
      setAddFailed(true);
    } finally {
      setAddPending(false);
      creating.current = false;
    }
  }

  async function recoverDraft(id: GlobalNoteId) {
    await work.current.get(id)?.writing;
    const page = currentPages.current.get(id);
    if (!page?.draft) return;
    const created = await addNote(page.draft.markdown);
    if (created && currentPages.current.get(id)?.draft === page.draft) {
      updatePage(id, () => ({ ...blankPage, draft: undefined, conflict: undefined }));
    }
    return created;
  }

  async function renameNote(id: GlobalNoteId, alias: string) {
    if (savingAlias.current || changingRemoval.current) return false;
    savingAlias.current = true;
    activityRevision.current += 1;
    setAliasPending(true);
    try {
      const saved = await setGlobalNoteAlias(id, alias);
      await client.cancelQueries({ queryKey: noteListQueryKey });
      client.setQueryData<GlobalNoteEntry[]>(noteListQueryKey, (current) =>
        current?.map((note) => note.id === id ? { ...note, alias: saved } : note));
      void client.invalidateQueries({ queryKey: noteListQueryKey });
      return true;
    } catch {
      return false;
    } finally {
      savingAlias.current = false;
      setAliasPending(false);
    }
  }

  async function removeNote(id: GlobalNoteId, name: string) {
    if (changingRemoval.current || creating.current || savingAlias.current) return false;
    changingRemoval.current = true;
    activityRevision.current += 1;
    setRemovalPending(true);
    setRemovalError(undefined);
    try {
      if (!(await flushPage(id, pages.get(id) ?? blankPage))) {
        setRemovalError("remove");
        return false;
      }
      const result = await removeGlobalNote(id);
      await client.cancelQueries({ queryKey: noteListQueryKey });
      client.removeQueries({ queryKey: noteQuery(id).queryKey, exact: true });
      client.setQueryData(noteListQueryKey, result.notes);
      work.current.delete(id);
      updatePage(id, () => ({ ...blankPage, draft: undefined, conflict: undefined }));
      setPreviewSlots((current) => new Set([...current].filter((slotId) => slotId !== id)));
      if (id === slot) {
        const index = notes.findIndex((note) => note.id === id);
        const next = result.notes[index] ?? result.notes.at(-1);
        if (next) showNote(next.id);
      }
      const token = result.undoToken;
      if (token) setRemoved((current) => [...current, { id, name, token }]);
      void client.invalidateQueries({ queryKey: noteListQueryKey });
      void client.invalidateQueries({ queryKey: removedNoteListQueryKey });
      return Boolean(token);
    } catch {
      setRemovalError("remove");
      return false;
    } finally {
      changingRemoval.current = false;
      setRemovalPending(false);
    }
  }

  async function undoRemoval(target: RemovedNote | RemovedGlobalNote | undefined = undo) {
    if (!target || changingRemoval.current || creating.current || savingAlias.current) return false;
    const token = "undoToken" in target ? target.undoToken : target.token;
    changingRemoval.current = true;
    activityRevision.current += 1;
    setRemovalPending(true);
    setRemovalError(undefined);
    void persist();
    try {
      const restored = await undoGlobalNoteRemoval(target.id, token);
      await client.cancelQueries({ queryKey: noteListQueryKey });
      client.removeQueries({ queryKey: noteQuery(target.id).queryKey, exact: true });
      client.setQueryData(noteListQueryKey, restored);
      client.setQueryData<RemovedGlobalNote[]>(removedNoteListQueryKey, (current) => current?.filter((entry) => entry.undoToken !== token));
      setRemoved((current) => current.filter((entry) => entry.token !== token));
      updatePage(target.id, () => ({ saveFailed: false }));
      showNote(target.id);
      void client.invalidateQueries({ queryKey: noteListQueryKey });
      void client.invalidateQueries({ queryKey: removedNoteListQueryKey });
      return true;
    } catch {
      setRemovalError("undo");
      void client.invalidateQueries({ queryKey: removedNoteListQueryKey });
      return false;
    } finally {
      changingRemoval.current = false;
      setRemovalPending(false);
    }
  }

  function dismiss() {
    setFullscreen(false);
    setOpen(false);
    void persist();
  }

  async function prepareToQuit() {
    if (creating.current || savingAlias.current || changingRemoval.current) {
      setOpen(true);
      return false;
    }
    const revision = activityRevision.current;
    const ids = [...new Set([...work.current.keys(), ...currentPages.current.keys()])];
    const blocked = await Promise.all(ids.map(async (id) => {
      const page = currentPages.current.get(id) ?? blankPage;
      if (list.data && !notes.some((entry) => entry.id === id) && page.durable && !work.current.get(id)?.queuedAppend) return undefined;
      return await flushPage(id, page) ? undefined : id;
    }));
    const firstBlocked = blocked.find((id) => id !== undefined);
    if (firstBlocked && notes.some((entry) => entry.id === firstBlocked)) showNote(firstBlocked);
    const ready = !firstBlocked && revision === activityRevision.current;
    if (!ready) setOpen(true);
    return ready;
  }

  function contextMenu(event: MouseEvent<HTMLElement>) {
    if (!enabled || !(event.target instanceof Element)) return;
    const reply = event.target.closest<HTMLElement>("[data-note-source]");
    const selected = window.getSelection();
    if (!reply || !selected || selected.isCollapsed
      || !reply.contains(selected.anchorNode) || !reply.contains(selected.focusNode)) return;
    const text = selected.toString();
    if (!text.trim()) return;
    event.preventDefault();
    event.stopPropagation();
    setSelection({ text, x: event.clientX, y: event.clientY, origin: reply });
  }

  return {
    ...active, draftBackupFailed: Boolean(active.draft && !active.durable),
    markdown: notes.length ? active.draft?.markdown ?? data?.markdown : undefined, isError, refetch,
    open, setOpen, fullscreen, setFullscreen, previewing, setPreviewing,
    notes, addNote, addPending, addFailed, listReady: Boolean(list.data), listFailed: list.isError && !list.data,
    renameNote, aliasPending,
    removeNote, undo, undoRemoval, removalPending, removalError,
    trash: trash.data ?? [], trashPending: trash.isPending && !trash.isError, trashFailed: trash.isError, retryTrash: trash.refetch,
    orphanDrafts, troubledSlots, recoverDraft,
    retryList: list.refetch, slot, selectSlot, selection, setSelection, contextMenu,
    change, resolveConflict, append, flushAppend, persist, dismiss, prepareToQuit,
  };
}
