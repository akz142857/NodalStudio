import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  listAgentTasks,
  saveAgentTask,
} from "../code-view/agents/agent-storage";
import type { AgentTaskEvidenceBundle, AgentTaskRecord } from "../code-view/agents/agent-types";

const STORAGE_PREFIX = "nodalstudio:github:active-task:";
const DISMISSED_SENTINEL = "__dismissed__";

export interface ActiveTaskContextValue {
  tasks: AgentTaskRecord[];
  activeTask: AgentTaskRecord | null;
  setActiveTaskId: (id: string | null) => void;
  selectTask: (task: AgentTaskRecord) => void;
  attachModelEvidence: (markdown: string, summaryLabel?: string) => Promise<void>;
  updateActiveTask: (patch: Partial<AgentTaskRecord>) => Promise<void>;
  dismissActiveTask: () => void;
  openTaskBrief: (task?: AgentTaskRecord) => void;
  openCodeChanges: () => void;
  openDraftPr: (task?: AgentTaskRecord) => void;
  openReviewSummary: (task?: AgentTaskRecord) => void;
  cleanWorktree: (task?: AgentTaskRecord) => void;
  openExternalUrl: (url: string) => void;
}

export interface ActiveTaskProviderProps {
  repoKey?: string;
  onOpenTaskBrief?: (task: AgentTaskRecord) => void;
  onOpenCodeChanges?: () => void;
  onOpenDraftPr?: (task: AgentTaskRecord) => void;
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
  updateActiveTask: () => Promise.resolve(),
  dismissActiveTask: () => undefined,
  openTaskBrief: () => undefined,
  openCodeChanges: () => undefined,
  openDraftPr: () => undefined,
  openReviewSummary: () => undefined,
  cleanWorktree: () => undefined,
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
  return openLinked[0] ?? null;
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

  useEffect(() => {
    if (!repoKey) {
      return;
    }
    let active = true;
    const load = async () => {
      try {
        const list = await listAgentTasks(repoKey);
        if (active) setLoadedTasks({ repoKey, items: list });
      } catch {
        if (active) setLoadedTasks({ repoKey, items: [] });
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
      if (matched) return matched;
    }
    return findAutoSelectedTask(tasks);
  }, [storedSelection, tasks]);

  const setActiveTaskId = useCallback(
    (id: string | null) => {
      const next = id === null ? DISMISSED_SENTINEL : id;
      setSelectionOverride({ repoKey, value: next });
      writeStoredSelection(repoKey, id);
    },
    [repoKey],
  );

  const selectTask = useCallback(
    (task: AgentTaskRecord) => {
      const effectiveRepoKey = repoKey ?? task.repoKey;
      setSelectionOverride({ repoKey, value: task.id });
      writeStoredSelection(effectiveRepoKey, task.id);
      if (effectiveRepoKey) {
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
    setSelectionOverride({ repoKey, value: DISMISSED_SENTINEL });
    writeStoredSelection(repoKey, null);
  }, [repoKey]);

  const updateActiveTask = useCallback(
    async (patch: Partial<AgentTaskRecord>) => {
      if (!activeTask) return;
      const updated: AgentTaskRecord = {
        ...activeTask,
        ...patch,
        id: activeTask.id,
        repoKey: activeTask.repoKey,
        updatedAt: new Date().toISOString(),
      };
      await saveAgentTask(updated);
      setLoadedTasks((prev) => {
        if (prev.repoKey !== updated.repoKey) return prev;
        return {
          repoKey: prev.repoKey,
          items: prev.items.map((item) => (item.id === updated.id ? updated : item)),
        };
      });
    },
    [activeTask],
  );

  const attachModelEvidence = useCallback(
    async (markdown: string, summaryLabel?: string) => {
      if (!activeTask) return;
      const nextEvidence: AgentTaskEvidenceBundle = {
        ...activeTask.attachedEvidence,
        modelMigrationMarkdown: markdown,
        modelSummaryLabel: summaryLabel ?? activeTask.attachedEvidence?.modelSummaryLabel ?? null,
        modelAttachedAt: new Date().toISOString(),
      };
      await updateActiveTask({ attachedEvidence: nextEvidence });
    },
    [activeTask, updateActiveTask],
  );

  const openTaskBrief = useCallback(
    (task?: AgentTaskRecord) => {
      const target = task ?? activeTask;
      if (target) onOpenTaskBrief?.(target);
    },
    [activeTask, onOpenTaskBrief],
  );

  const openCodeChanges = useCallback(() => {
    onOpenCodeChanges?.();
  }, [onOpenCodeChanges]);

  const openDraftPr = useCallback(
    (task?: AgentTaskRecord) => {
      const target = task ?? activeTask;
      if (target) onOpenDraftPr?.(target);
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
      if (onOpenExternalUrl) {
        onOpenExternalUrl(url);
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
    [onOpenExternalUrl],
  );

  const value = useMemo<ActiveTaskContextValue>(
    () => ({
      tasks,
      activeTask,
      setActiveTaskId,
      selectTask,
      attachModelEvidence,
      updateActiveTask,
      dismissActiveTask,
      openTaskBrief,
      openCodeChanges,
      openDraftPr,
      openReviewSummary,
      cleanWorktree,
      openExternalUrl,
    }),
    [
      tasks,
      activeTask,
      setActiveTaskId,
      selectTask,
      attachModelEvidence,
      updateActiveTask,
      dismissActiveTask,
      openTaskBrief,
      openCodeChanges,
      openDraftPr,
      openReviewSummary,
      cleanWorktree,
      openExternalUrl,
    ],
  );

  return <ActiveTaskContext.Provider value={value}>{children}</ActiveTaskContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useActiveTask(): ActiveTaskContextValue {
  return useContext(ActiveTaskContext);
}
