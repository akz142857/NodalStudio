import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { CompareWithDisk, type CompareCopy } from "./CodeDiskComparison";
import { useI18n } from "../../i18n";
import type { CodeReviewPlatform } from "../../platform/code-review";
import { protectClose } from "../../platform/docs";
import { useUpdateBlocker } from "../../platform/update-guard";
import { workspaceGeneration } from "../../platform/workspace-storage";
import type { WorkspaceNotificationMessage } from "../WorkspaceNotification";
import { CodeRecoveryCopy, flushCodeRecovery, pendingDraft, recoveryFailed, subscribeRecovery, type Draft } from "./code-recovery";
import { useCodeWorkGuard } from "./code-project-change";
import type { CodeEditStore } from "./code-edit-store";

export function useCodeProtection({ api, scope, projectId, drafts, store, failed, notice, closeSaved, pendingConflict }: {
  api: CodeReviewPlatform;
  scope: string;
  projectId?: string;
  drafts: ReadonlyMap<string, Draft>;
  store?: CodeEditStore;
  pendingConflict?: boolean;
  failed: boolean;
  notice: (message: WorkspaceNotificationMessage) => void;
  closeSaved: (path: string) => void;
}) {
  const { t } = useI18n();
  const [generation] = useState(workspaceGeneration);
  const [comparing, setComparing] = useState<CompareCopy>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useRef(false);
  const hasDrafts = Array.from(drafts.values()).some(pendingDraft);
  const pending = hasDrafts || Boolean(store?.pending) || saving || Boolean(pendingConflict);
  const warn = useEffectEvent(() => notice({ text: t("codeReview.edit.pending"), tone: "warning" }));
  const storageFailure = useSyncExternalStore(subscribeRecovery, recoveryFailed);
  const copies = useRef(new Map<string, CodeRecoveryCopy>());
  const previous = useRef(drafts);
  const latestClose = useRef(closeSaved);
  useLayoutEffect(() => {
    latestClose.current = closeSaved;
    if (generation !== workspaceGeneration()) return;
    for (const [key, draft] of previous.current) {
      if (draft.file || drafts.has(key)) continue;
      const copy = copies.current.get(key) ?? new CodeRecoveryCopy(scope, draft.recoveryId);
      copy.clear();
      copies.current.delete(key);
    }
    for (const [key, draft] of drafts) {
      if (draft.file || previous.current.get(key) === draft) continue;
      const copy = copies.current.get(key) ?? new CodeRecoveryCopy(scope, draft.recoveryId);
      copies.current.set(key, copy);
      if (pendingDraft(draft)) copy.schedule(() => ({ text: draft.text, source: draft.source }));
      else copy.clear();
    }
    previous.current = drafts;
  }, [closeSaved, drafts, generation, scope]);
  useCodeWorkGuard(pending);
  useUpdateBlocker(t("codeReview.edit.pending"), pending);
  useLayoutEffect(() => {
    mounted.current = true;
    window.addEventListener("pagehide", flushCodeRecovery);
    document.addEventListener("visibilitychange", flushCodeRecovery);
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", flushCodeRecovery);
      document.removeEventListener("visibilitychange", flushCodeRecovery);
      flushCodeRecovery();
    };
  }, []);
  useEffect(() => {
    if (!pending) return;
    const stop = protectClose(() => {
      flushCodeRecovery();
      window.dispatchEvent(new Event("nodalstudio:code-pending"));
      warn();
    });
    const guard = (event: BeforeUnloadEvent) => {
      flushCodeRecovery();
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", guard);
    return () => {
      stop?.();
      window.removeEventListener("beforeunload", guard);
    };
  }, [pending]);

  const saveAs = async (key: string) => {
    const draft = drafts.get(key);
    const source = store?.snapshot().get(key);
    if (draft?.file || !api.saveAs || savingRef.current || source?.saving || (!draft && !source)) return;
    const path = draft?.source?.path ?? (draft ? undefined : key);
    const name = path?.split(/[\\/]/).at(-1) || t("codeReview.draftTitle", { number: draft?.number ?? 1 }) + ".txt";
    const doc = source?.state.doc;
    const text = draft?.text ?? doc?.toString();
    if (text === undefined) return;
    const release = source && store?.beginSaveCopy(key);
    if (source && !release) return;
    savingRef.current = true;
    setSaving(true);
    flushCodeRecovery();
    try {
      const saved = await api.saveAs(name, text);
      if (!saved || !mounted.current || generation !== workspaceGeneration()) return;
      const same = draft ? previous.current.get(key) === draft : store?.snapshot().get(key)?.state.doc === doc;
      if (same) latestClose.current(key);
      notice({ text: t("codeReview.edit.copied", { path: saved }), tone: "success" });
    } catch (error) {
      if (!mounted.current || generation !== workspaceGeneration()) return;
      const reason = error instanceof Error ? error.message : String(error);
      notice({ text: t(reason === "exists" ? "codeReview.edit.exists"
        : reason === "large" ? "codeReview.edit.copyLarge" : "codeReview.edit.copyFailed"), tone: "error" });
    } finally {
      release?.();
      savingRef.current = false;
      if (mounted.current && generation === workspaceGeneration()) setSaving(false);
    }
  };
  const compare = (path: string, text: string) => {
    if (projectId) setComparing({ projectId, path, text });
  };
  return {
    saving, compare, saveAs: api.saveAs ? saveAs : undefined,
    status: (failed || storageFailure) && <div className="code-review-status" role="alert">{t("codeReview.edit.recoveryFailed")}</div>,
    dialog: comparing && <CompareWithDisk api={api} item={comparing} close={() => setComparing(undefined)} />,
  };
}
