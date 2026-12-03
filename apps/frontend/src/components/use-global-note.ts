import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { useI18n } from "../i18n";
import { loadGlobalNote, saveGlobalNote, type GlobalNoteDocument } from "../platform/global-note";
import { useUpdateBlocker } from "../platform/update-guard";

const noteQuery = queryOptions({
  queryKey: ["global-note"] as const,
  queryFn: async ({ client, queryKey }) => {
    const fetched = await loadGlobalNote();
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

export function useGlobalNote(enabled: boolean) {
  const client = useQueryClient();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [draft, setDraft] = useState<GlobalNoteDocument>();
  const [conflict, setConflict] = useState<GlobalNoteDocument>();
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [appendFailed, setAppendFailed] = useState(false);
  const [appendCount, setAppendCount] = useState(0);
  const [selection, setSelection] = useState<NoteSelection>();
  const writing = useRef(false);
  const queuedAppend = useRef("");
  const loadingForAppend = useRef(false);
  const { data, isError, refetch } = useQuery({ ...noteQuery, enabled: enabled && open, refetchOnWindowFocus: true });
  useUpdateBlocker(t("globalNote.finishSaving"), Boolean(draft || appendFailed));

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => { void client.invalidateQueries({ queryKey: noteQuery.queryKey }); };
    window.addEventListener("nodalstudio:ops-sync-updated", refresh);
    return () => window.removeEventListener("nodalstudio:ops-sync-updated", refresh);
  }, [client, enabled]);

  const persist = useCallback(async () => {
    if (!draft || conflict || writing.current) return;
    writing.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      const result = await saveGlobalNote(draft.markdown, draft.version);
      client.setQueryData<GlobalNoteDocument>(noteQuery.queryKey, (previous) =>
        previous && previous.version > result.note.version ? previous : result.note);
      if (result.conflict) {
        setConflict(result.note);
      } else {
        setDraft((current) => current && current.markdown !== draft.markdown
          ? { ...current, version: result.note.version }
          : undefined);
      }
    } catch {
      setSaveFailed(true);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }, [client, conflict, draft]);

  function dismiss() {
    setFullscreen(false);
    setOpen(false);
    void persist();
  }

  useEffect(() => {
    if (!draft || saving || saveFailed || conflict) return;
    const timer = window.setTimeout(() => void persist(), 320);
    return () => window.clearTimeout(timer);
  }, [conflict, draft, persist, saveFailed, saving]);

  function change(markdown: string) {
    if (!data) return;
    setSaveFailed(false);
    setDraft((current) => ({ markdown, version: current?.version ?? data.version }));
  }

  async function flushAppend() {
    if (loadingForAppend.current || !queuedAppend.current) return;
    loadingForAppend.current = true;
    setOpen(true);
    setAppendFailed(false);
    try {
      const saved = await client.fetchQuery(noteQuery);
      const text = queuedAppend.current;
      queuedAppend.current = "";
      setSaveFailed(false);
      setDraft((current) => ({
        markdown: appendMarkdown(current?.markdown ?? saved.markdown, text),
        version: current?.version ?? saved.version,
      }));
      setAppendCount((count) => count + 1);
    } catch {
      setAppendFailed(true);
    } finally {
      loadingForAppend.current = false;
    }
  }

  function append(text: string) {
    queuedAppend.current = appendMarkdown(queuedAppend.current, text);
    void flushAppend();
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

  function resolveConflict(keepBoth: boolean) {
    if (!conflict) return;
    setDraft((current) => keepBoth && current ? {
      markdown: current.markdown.trim() && conflict.markdown.trim() && current.markdown !== conflict.markdown
        ? appendMarkdown(appendMarkdown(current.markdown, "---"), conflict.markdown)
        : current.markdown.trim() ? current.markdown : conflict.markdown,
      version: conflict.version,
    } : undefined);
    setConflict(undefined);
  }

  return {
    open, setOpen, fullscreen, setFullscreen, markdown: draft?.markdown ?? data?.markdown, saving, saveFailed, isError, appendFailed, appendCount,
    conflict, selection, setSelection, contextMenu, change, append, dismiss, flushAppend, persist, refetch, resolveConflict,
  };
}
