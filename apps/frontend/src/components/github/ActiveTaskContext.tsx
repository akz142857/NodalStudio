import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { openPlatformExternalUrl, sanitizeExternalHttpUrl } from "../../platform/open-external-url";
import type { PipelineDraftPrProof } from "../../platform/agent-pipeline";
import { checkoutStamp, evidenceTaskBinding, evidenceTaskSession } from "../agents/task-evidence";
import { worktreePathKey } from "../agents/worktree-path-key";
import { taskRefKey } from "../code-view/code-parallel";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  listAgentTasks,
  saveAgentTask,
} from "../code-view/agents/agent-storage";
import type { AgentTaskEvidenceBundle, AgentTaskRecord, TaskSchemaComparison } from "../code-view/agents/agent-types";

const STORAGE_PREFIX = "nodalstudio:github:active-task:";
const DISMISSED_SENTINEL = "__dismissed__";

interface EvidenceWrite {
  kind: "preflight" | "comparison";
  isCurrent: () => boolean;
  validate: () => Promise<void>;
}

export interface ActiveTaskContextValue {
  tasks: AgentTaskRecord[];
  activeTask: AgentTaskRecord | null;
  explicitTaskId?: string | null;
  setActiveTaskId: (id: string | null) => void;
  selectTask: (task: AgentTaskRecord) => void;
  attachModelEvidence: (markdown: string, summaryLabel?: string, comparison?: TaskSchemaComparison, write?: EvidenceWrite) => Promise<void>;
  compareSnapshotSelection: (sourceId: string, before: string, after: string) => Promise<void>;
  updateActiveTask: (patch: Partial<AgentTaskRecord>) => Promise<void>;
  dismissActiveTask: () => void;
  openTaskBrief: (task?: AgentTaskRecord) => void;
  openCodeChanges: () => void;
  openDraftPr: (task?: AgentTaskRecord, proof?: PipelineDraftPrProof) => void;
  openReviewSummary: (task?: AgentTaskRecord) => void;
  cleanWorktree: (task?: AgentTaskRecord) => void;
  canCleanWorktree: boolean;
  openExternalUrl: (url: string) => void;
}

export interface ActiveTaskProviderProps {
  repoKey?: string;
  onOpenTaskBrief?: (task: AgentTaskRecord) => void;
  onOpenCodeChanges?: (task: AgentTaskRecord) => void;
  onOpenDraftPr?: (task: AgentTaskRecord, proof?: PipelineDraftPrProof) => void;
  onOpenReviewSummary?: (task: AgentTaskRecord) => void;
  onCleanWorktree?: (task: AgentTaskRecord) => void;
  onOpenExternalUrl?: (url: string) => void;
  children: ReactNode;
}

const NOOP_CONTEXT: ActiveTaskContextValue = {
  tasks: [],
  activeTask: null,
  setActiveTaskId: () => undefined,
  selectTask: () => undefined,
  attachModelEvidence: () => Promise.resolve(),
  compareSnapshotSelection: () => Promise.resolve(),
  updateActiveTask: () => Promise.resolve(),
  dismissActiveTask: () => undefined,
  openTaskBrief: () => undefined,
  openCodeChanges: () => undefined,
  openDraftPr: () => undefined,
  openReviewSummary: () => undefined,
  cleanWorktree: () => undefined,
  canCleanWorktree: false,
  openExternalUrl: () => undefined,
};

const ActiveTaskContext = createContext<ActiveTaskContextValue>(NOOP_CONTEXT);

function storageKeyForRepo(repoKey: string): string {
  return `${STORAGE_PREFIX}${repoKey}`;
}

function readStoredSelection(repoKey: string | undefined): string | null {
  if (!repoKey) return null;
  try {
    return window.localStorage.getItem(storageKeyForRepo(repoKey));
  } catch {
    return null;
  }
}

function writeStoredSelection(repoKey: string | undefined, value: string | null): void {
  if (!repoKey) return;
  try {
    const key = storageKeyForRepo(repoKey);
    if (value === null) {
      window.localStorage.setItem(key, DISMISSED_SENTINEL);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function findAutoSelectedTask(tasks: readonly AgentTaskRecord[]): AgentTaskRecord | null {
  const openLinked = tasks
    .filter((task) => Boolean(task.externalRef) && task.stage !== "done")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const latest = openLinked[0];
  if (!latest?.externalRef) return null;
  const key = taskRefKey(latest.externalRef);
  const path = worktreePathKey(latest.deviceWorktreePath ?? "");
  const ambiguous = tasks.some(other => other !== latest && other.stage !== "done" && other.repoKey === latest.repoKey
    && ((path && path === worktreePathKey(other.deviceWorktreePath ?? ""))
      || (other.externalRef && taskRefKey(other.externalRef) === key)));
  return ambiguous ? null : latest;
}

export function ActiveTaskProvider({
  repoKey,
  onOpenTaskBrief,
  onOpenCodeChanges,
  onOpenDraftPr,
  onOpenReviewSummary,
  onCleanWorktree,
  onOpenExternalUrl,
  children,
}: ActiveTaskProviderProps) {
  const [loadedTasks, setLoadedTasks] = useState<{ repoKey: string; items: AgentTaskRecord[] }>({
    repoKey: "",
    items: [],
  });
  const [selectionOverride, setSelectionOverride] = useState<{
    repoKey: string | undefined;
    value: string | null;
  } | null>(null);
  const loadSeqRef = useRef(0);
  const linkedSelection = useRef<{ project: string; taskScope: string; id: string } | null>(null);
  const taskQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());

  useEffect(() => {
    if (!repoKey) {
      return;
    }
    let active = true;
    const load = async () => {
      const seq = ++loadSeqRef.current;
      try {
        const list = await listAgentTasks(repoKey);
        const linked = linkedSelection.current;
        if (linked?.project === repoKey && !list.some(task => task.id === linked.id)) {
          const task = (await listAgentTasks(linked.taskScope)).find(item => item.id === linked.id);
          if (task) list.push(task);
        }
        if (active && seq === loadSeqRef.current) setLoadedTasks({ repoKey, items: list });
      } catch {
        if (active && seq === loadSeqRef.current) setLoadedTasks({ repoKey, items: [] });
      }
    };
    void load();
    const onRecordsChanged = () => {
      void load();
    };
    window.addEventListener(AGENT_RECORDS_CHANGED_EVENT, onRecordsChanged);
    return () => {
      active = false;
      window.removeEventListener(AGENT_RECORDS_CHANGED_EVENT, onRecordsChanged);
    };
  }, [repoKey]);

  const tasks = useMemo(
    () => (repoKey && loadedTasks.repoKey === repoKey ? loadedTasks.items : []),
    [loadedTasks, repoKey],
  );

  const storedSelection = selectionOverride && selectionOverride.repoKey === repoKey
    ? selectionOverride.value
    : readStoredSelection(repoKey);

  const activeTask = useMemo<AgentTaskRecord | null>(() => {
    if (storedSelection === DISMISSED_SENTINEL) return null;
    if (storedSelection) {
      const matched = tasks.find((task) => task.id === storedSelection);
      if (matched && matched.stage !== "done") return matched;
      if (!matched && selectionOverride?.repoKey === repoKey) return null;
    }
    return findAutoSelectedTask(tasks);
  }, [repoKey, selectionOverride, storedSelection, tasks]);

  const setActiveTaskId = useCallback(
    (id: string | null) => {
      if (linkedSelection.current?.id !== id || linkedSelection.current?.project !== repoKey) linkedSelection.current = null;
      const next = id === null ? DISMISSED_SENTINEL : id;
      setSelectionOverride({ repoKey, value: next });
      writeStoredSelection(repoKey, id);
    },
    [repoKey],
  );

  const selectTask = useCallback(
    (task: AgentTaskRecord) => {
      const effectiveRepoKey = repoKey ?? task.repoKey;
      linkedSelection.current = effectiveRepoKey !== task.repoKey
        ? { project: effectiveRepoKey, taskScope: task.repoKey, id: task.id } : null;
      setSelectionOverride({ repoKey: effectiveRepoKey, value: task.id });
      writeStoredSelection(effectiveRepoKey, task.id);
      if (effectiveRepoKey) {
        loadSeqRef.current += 1;
        setLoadedTasks((prev) => {
          const baseItems = prev.repoKey === effectiveRepoKey ? prev.items : [];
          const exists = baseItems.some((item) => item.id === task.id);
          const nextItems = exists
            ? baseItems.map((item) => (item.id === task.id ? task : item))
            : [task, ...baseItems];
          return { repoKey: effectiveRepoKey, items: nextItems };
        });
      }
    },
    [repoKey],
  );

  const dismissActiveTask = useCallback(() => {
    linkedSelection.current = null;
    setSelectionOverride({ repoKey, value: DISMISSED_SENTINEL });
    writeStoredSelection(repoKey, null);
  }, [repoKey]);

  const enqueueTaskMutation = useCallback(
    (
      seedTask: AgentTaskRecord,
      buildNext: (latest: AgentTaskRecord) => AgentTaskRecord,
      evidence?: EvidenceWrite,
    ): Promise<void> => {
      const targetRepoKey = seedTask.repoKey;
      const queueKey = JSON.stringify([targetRepoKey, seedTask.id]);
      const previous = taskQueueRef.current.get(queueKey) ?? Promise.resolve();
      const nextPromise = previous
        .catch(() => undefined)
        .then(async () => {
          // Validation belongs after the queue wait, not at button-click time.
          if (evidence) {
            if (!evidence.isCurrent()) throw new Error("Task changed");
            await evidence.validate();
          }
          const latestList = await listAgentTasks(targetRepoKey);
          const matches = latestList.filter((item) => item.id === seedTask.id && item.repoKey === targetRepoKey);
          const [latest] = matches;
          if (matches.length !== 1 || !latest) {
            if (evidence) throw new Error("The active task no longer exists.");
            return;
          }
          const next = buildNext(latest);
          if (next === latest) return;
          const updated: AgentTaskRecord = {
            ...next,
            id: latest.id,
            repoKey: latest.repoKey,
            updatedAt: new Date().toISOString(),
          };
          loadSeqRef.current += 1;
          await saveAgentTask(updated);
          setLoadedTasks((prev) => {
            const linked = linkedSelection.current;
            if (prev.repoKey !== updated.repoKey && !(linked?.project === prev.repoKey && linked.id === updated.id && linked.taskScope === updated.repoKey)) return prev;
            const exists = prev.items.some((item) => item.id === updated.id);
            return {
              repoKey: prev.repoKey,
              items: exists
                ? prev.items.map((item) => (item.id === updated.id ? updated : item))
                : [updated, ...prev.items],
            };
          });
        });

      const tracked = nextPromise.then(
        () => {
          if (taskQueueRef.current.get(queueKey) === tracked) {
            taskQueueRef.current.delete(queueKey);
          }
        },
        () => {
          if (taskQueueRef.current.get(queueKey) === tracked) {
            taskQueueRef.current.delete(queueKey);
          }
        },
      );
      taskQueueRef.current.set(queueKey, tracked);
      return nextPromise;
    },
    [],
  );

  const updateActiveTask = useCallback(
    async (patch: Partial<AgentTaskRecord>) => {
      if (!activeTask) return;
      await enqueueTaskMutation(activeTask, (latest) => ({
        ...latest,
        ...patch,
      }));
    },
    [activeTask, enqueueTaskMutation],
  );

  const attachModelEvidence = useCallback(
    async (markdown: string, summaryLabel?: string, comparison?: TaskSchemaComparison, write?: EvidenceWrite) => {
      if (!activeTask) throw new Error("No active task");
      const stamp = comparison && await checkoutStamp(activeTask);
      await enqueueTaskMutation(activeTask, (latest) => {
        const binding = evidenceTaskBinding(latest);
        if (write && (!write.isCurrent() || latest.stage === "done" || evidenceTaskSession(latest) !== evidenceTaskSession(activeTask))) throw new Error("Task changed");
        const previous = latest.attachedEvidence;
        const preflight = write?.kind === "preflight";
        if (!preflight && !comparison && (write || previous?.schemaComparison)) throw new Error("Missing comparison");
        const nextEvidence: AgentTaskEvidenceBundle = preflight ? {
          ...previous,
          modelPreflightMarkdown: markdown,
          modelPreflightBinding: binding,
        } : {
          ...previous,
          schemaComparison: comparison && { ...comparison, taskBinding: binding, checkoutStamp: stamp },
          modelMigrationMarkdown: markdown,
          modelSummaryLabel: summaryLabel ?? null,
          modelAttachedAt: new Date().toISOString(),
        };
        return {
          ...latest,
          attachedEvidence: nextEvidence,
        };
      }, write);
    },
    [activeTask, enqueueTaskMutation],
  );

  const compareSnapshotSelection = useCallback(async (sourceId: string, before: string, after: string) => {
    if (!activeTask) return;
    const recorded = activeTask.attachedEvidence?.schemaComparison;
    if (!recorded || recorded.sourceId !== sourceId || recorded.selectionChanged
      || (recorded.beforeId === before && recorded.afterId === after)) return;
    await enqueueTaskMutation(activeTask, (latest) => {
      const comparison = latest.attachedEvidence?.schemaComparison;
      if (!comparison || comparison.taskBinding !== recorded.taskBinding
        || latest.attachedEvidence?.modelAttachedAt !== activeTask.attachedEvidence?.modelAttachedAt
        || comparison.beforeId !== recorded.beforeId || comparison.afterId !== recorded.afterId
        || comparison.sourceId !== sourceId
        || (comparison.beforeId === before && comparison.afterId === after)) return latest;
      return { ...latest, attachedEvidence: {
        ...latest.attachedEvidence, schemaComparison: { ...comparison, selectionChanged: true },
      } };
    });
  }, [activeTask, enqueueTaskMutation]);

  const openTaskBrief = useCallback(
    (task?: AgentTaskRecord) => {
      const target = task ?? activeTask;
      if (target) onOpenTaskBrief?.(target);
    },
    [activeTask, onOpenTaskBrief],
  );

  const openCodeChanges = useCallback(() => {
    if (activeTask) onOpenCodeChanges?.(activeTask);
  }, [activeTask, onOpenCodeChanges]);

  const openDraftPr = useCallback(
    (task?: AgentTaskRecord, proof?: PipelineDraftPrProof) => {
      const target = task ?? activeTask;
      if (target) onOpenDraftPr?.(target, proof);
    },
    [activeTask, onOpenDraftPr],
  );

  const openReviewSummary = useCallback(
    (task?: AgentTaskRecord) => {
      const target = task ?? activeTask;
      if (target) onOpenReviewSummary?.(target);
    },
    [activeTask, onOpenReviewSummary],
  );

  const cleanWorktree = useCallback(
    (task?: AgentTaskRecord) => {
      const target = task ?? activeTask;
      if (target) onCleanWorktree?.(target);
    },
    [activeTask, onCleanWorktree],
  );

  const openExternalUrl = useCallback(
    (url: string) => {
      const safeUrl = sanitizeExternalHttpUrl(url);
      if (!safeUrl) return;
      if (onOpenExternalUrl) {
        onOpenExternalUrl(safeUrl);
      } else {
        openPlatformExternalUrl(safeUrl);
      }
    },
    [onOpenExternalUrl],
  );

  const canCleanWorktree = Boolean(onCleanWorktree);

  const explicitTaskId = activeTask?.id === storedSelection ? storedSelection : null;
  const value = useMemo<ActiveTaskContextValue>(
    () => ({
      tasks,
      activeTask,
      explicitTaskId,
      setActiveTaskId,
      selectTask,
      attachModelEvidence,
      compareSnapshotSelection,
      updateActiveTask,
      dismissActiveTask,
      openTaskBrief,
      openCodeChanges,
      openDraftPr,
      openReviewSummary,
      cleanWorktree,
      canCleanWorktree,
      openExternalUrl,
    }),
    [
      tasks,
      activeTask,
      explicitTaskId,
      setActiveTaskId,
      selectTask,
      attachModelEvidence,
      compareSnapshotSelection,
      updateActiveTask,
      dismissActiveTask,
      openTaskBrief,
      openCodeChanges,
      openDraftPr,
      openReviewSummary,
      cleanWorktree,
      canCleanWorktree,
      openExternalUrl,
    ],
  );

  return <ActiveTaskContext.Provider value={value}>{children}</ActiveTaskContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useActiveTask(): ActiveTaskContextValue {
  return useContext(ActiveTaskContext);
}
