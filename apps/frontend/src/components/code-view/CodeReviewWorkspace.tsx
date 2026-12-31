import { useCodeTreeSelection } from "./use-code-tree-selection";
import { topLevelPaths } from "./tree-paths";
import { useContentSearchShortcut } from "./file-search-shortcuts";
import { canMoveInto, useTreeMove } from "./use-tree-move";
import { createFileActions, fileEditActions, filePathActions } from "./file-menu-actions";
import { FileToolbarActions } from "./FileActions";
import { LocalAdaptationEnabled, recordAdaptation } from "../../platform/local-adaptation";
import type { CodeTableLink } from "../../platform/code-table-links";
import { recordWorkingFile, useWorkingSetFiles } from "../../platform/working-set";
import { useCallback, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { isCancelledError, useIsFetching, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { EmptyState } from "../../design-system/EmptyState";
import { ModalSurface } from "../../design-system/ModalSurface";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { useI18n, type Translate } from "../../i18n";
import { useNativeTreeDrop, useSystemFileTab, type SystemFileProps } from "./use-system-files";
import {
  resolveCodeProjectRepoKey,
  type CodeChangeComparison, type CodeDefinitionRequest, type CodeDefinitionTarget, type CodeExtension, type CodeExtensionPlatform, type CodeIndexChange,
  type SystemFile, type CodeFileOpenRequest, type CodeFinderAction, type CodeFinderTarget, type CodeLanguageStatus, type CodeNewEntryKind, type CodePasteResult, type CodeReviewChange, type CodeReviewChanges,
  type CodeRestoreChanges, type CodeReviewDocument, type CodeReviewPlatform, type CodeReviewProject, type CodeSavedProject, type CodeSearchMatch, type CodeWorkspaceChangeEvent,
} from "../../platform/code-review";
import type { CodeGraphPlatform } from "../../platform/code-graph";
import type { RuntimeInfo } from "../../platform/types";
import { CodeRangeImpact } from "../code-graph/CodeRangeImpact";
import { cleanRangeCheckout } from "../code-graph/code-database-session";
import { usePrRange } from "./use-pr-range";
import { CodeReviewCrossLayerImpact } from "../code-graph/CodeReviewCrossLayerImpact";
import { onWorkspaceStorageReset } from "../../platform/workspace-storage";
import { changeCodeProject, isCodeWorkBlocked, pendingCodeWork, useCodeProjectChanging, useProtectedProject } from "./code-project-change";
import { useCodeProtection } from "./CodeRecovery";
import { newRecoveryId, pendingDraft, readRecovery, recoveryScope, scratchScope, type Draft } from "./code-recovery";
import { hasPendingCodeEdits, maxCodeEditBytes, projectEdits } from "./code-edit-store";
import { forgetRemovedProject, projectMutationScope, useStartupProject } from "./use-startup-project";
import { ActionIcon, type ActionIconName } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { SidebarRail } from "../SidebarRail";
import { Segmented } from "../Segmented";
import { WorkspaceNotification, type WorkspaceNotificationMessage } from "../WorkspaceNotification";
import { useNavigationReorder } from "../use-navigation-reorder";
import { isKeyboardComposing } from "../keyboard-composition";
import { CODE_SHORTCUTS, codeShortcutEvent, commandBracketDirection, formatCommandShortcut, matchesCodeShortcut, usesAppleKeyboard, type CodeShortcut } from "../command-shortcuts";
import { CodeFileIcon, CodeReviewDraft, CodeReviewReader, type CodeReaderHandle, type DefinitionArrival, type ReadingPosition } from "./CodeReviewReader";
import { readCodePreviewPreference, saveCodePreviewPreference } from "./code-preview-preferences";
import { CodeProjectsPanel, CodeProjectSwitcher, type ProjectAction } from "./CodeProjectsPanel";
import { CodeReviewChecks } from "./CodeReviewChecks";
import { PythonDebugPanel } from "./PythonDebugPanel";
import { usePythonDebug } from "./use-python-debug";
import { CodeReviewLanguageServices } from "./CodeReviewLanguageServices";
import { CodeReviewExtensions, type ExtensionActivity } from "./CodeReviewExtensions";
import { CodeDeliveryCheck } from "./CodeDeliveryCheck";
import { CodeConflictResolver } from "./CodeConflictResolver";
import { useDeliverySamples, SampleProvider } from "./delivery-samples";
import { CodeRoundAccess } from "./CodeRoundAccess";
import { readRounds } from "./code-round-store";
import { CodeReviewCommentsPanel } from "./CodeReviewCommentsPanel";
import { branchScopeKey, prReviewKey } from "./code-review-scope";
import type { CodeReviewAgentHandoffPayload } from "../agents/agent-draft-attachments";
import {
  archiveCommittedLineComments,
  isLineCommentOpen,
  LINE_COMMENTS_CHANGED_EVENT,
  listProjectLineComments,
} from "./code-review-line-comments";
import {
  archiveCommittedReviewNotes,
  isReviewNoteOpen,
  listProjectReviewNotes,
  REVIEW_NOTES_CHANGED_EVENT,
} from "./code-review-notes";
import { DirectoryTree, FileViewOptions, type InlineEntryEdit } from "./CodeDirectoryTree";
import { useFinderPaste } from "./use-finder-paste";
import { indexChangedPaths, navigateFiles } from "./code-directory-tree-utils";
import { CodeDocumentBreadcrumb } from "./FileReaderToolbar";
import { FileReview, type NoteStatus, type RenderDock, type RenderStatus } from "./CodeFileReview";
import { normalizeReviewText, type CheckFinding, type EslintAvailability, type ReadingMode } from "./code-review-checks";
import { useCodeReviewChecks, type CheckedFile } from "./use-code-review-checks";
import { CodeContentSearch, CodeQuickOpen } from "./CodeQuickOpen";
import { CodeDefinitionPicker } from "./CodeDefinitionPicker";
import { CodePanelDivider } from "./CodePanelDivider";
import { CodeRenameEntryDialog } from "./CodeNewEntryDialog";
import { CodeChangesGitFooter, CodeChangesNavigation, CodeFilesGitFooter, CodeWorktreeSwitcher, type CodeChangesView, type CodeGitSyncAction } from "./CodeChangesNavigation";
import { CodeGitReviewControls, type GitReviewFilter, type GitReviewScope } from "./CodeGitReviewControls";
import { CodeStageHunks } from "./CodeStageHunks";
import { changesInScope, rememberReviewedComparisons, reviewStatus } from "./code-git-review";
import { compareRelativePaths } from "./file-sort";
import { codeReviewKeys } from "./code-review-query-keys";
import { codeReviewSidebarMaxWidth, codeReviewSidebarMinWidth, createCodeReviewStore, useCodeReviewLayout, readFileViewPreference, writeFileViewPreference, type CodeReviewStore, type ReviewDock } from "./code-review-store";
import { isCodeContextMenuKey, useCodeContextMenu } from "./use-code-context-menu";
import { CodeTabBar } from "./CodeTabBar";
import { useFileTabs } from "./use-file-tabs";
import {
  closeFileTabs,
  closeTabsInState,
  createInitialTabState,
  controlTabDirection,
  loadPreviewModePreference,
  openTabInState,
  promotePreviewTab,
  renameFileTabs,
  visualTabOrder,
  type CodeTabState,
  type TabReviewStatusInfo,
} from "./code-review-tabs";
import {
  codeReviewCreateManagedWorktree,
  codeReviewGitFetchRef,
  codeReviewInspectWorktreeSafety,
  codeReviewListGitRemotes,
  codeReviewPrDiffFileContent,
  codeReviewPrDiffFiles,
  codeReviewRemoveManagedWorktree,
  GITHUB_ACCOUNTS_CHANGED_EVENT,
  githubDeleteManagedWorktreeRecord,
  githubGetRepoBinding,
  githubGetTaskDetail,
  githubListAccounts,
  githubListManagedWorktrees,
  githubRecordManagedWorktree,
  parseGitHubError,
  type GitHubAccountSummary,
  type GitHubManagedWorktreeRecord,
  type GitHubRepoBinding,
  type GitHubTaskDetail,
  type GitHubTaskItem,
  type GitRemoteInfo,
  type PrDiffFileEntry,
} from "../../platform/github";
import { PipelineDocumentHost } from "../agents/pipeline-document-host";
import { sameTaskBinding } from "../agents/task-execution";
import { worktreePathKey } from "../agents/worktree-path-key";
import { scopedTask, taskForExternalRef, taskRefKey, taskWorktree } from "./code-parallel";
import { CodeParallelTasks } from "./CodeParallelTasks";
import { CodeTaskAcceptance } from "./CodeTaskAcceptance";
import { inCheckout, type FailedCheck } from "../agents/task-acceptance";
import { useActiveTask } from "../github/ActiveTaskContext";
import {
  buildTaskBriefPrompt,
  defaultSelectedCommentKeys,
} from "../github/github-evidence";
import { githubExternalKey, parseGitHubUrl, type ParsedGitHubUrl } from "../github/github-url";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  generateAgentRecordId,
  listAgentTasks,
  saveAgentTask,
} from "./agents/agent-storage";
import type { AgentTaskRecord, GitHubExternalRef } from "./agents/agent-types";
import type { PipelineDraftPrProof } from "../../platform/agent-pipeline";
import { CodeAgentDispatchModal } from "./github/CodeAgentDispatchModal";
import { CodeDraftPrModal } from "./github/CodeDraftPrModal";
import { collectPrSummaryInput } from "./github/pr-summary-input";
import { CodeReviewSummaryModal } from "./github/CodeReviewSummaryModal";
import { CodeStartWorkModal } from "./github/CodeStartWorkModal";
import { CodePrCloseout } from "./github/CodePrCloseout";
import { CodePrFix } from "./github/CodePrFix";
import type { FixRequest } from "./github/pr-fix-round";
import { matchesDevelopmentTask } from "./github/pr-fix-evidence";
import { CodeTaskDetail } from "./github/CodeTaskDetail";
import { ReviewDraftBoundary } from "./github/PrReviewPanel";
import { CodeTasksPanel, type CodeTasksLiveStatus } from "./github/CodeTasksPanel";
import "./github/code-tasks.css";
import "./code-review.css";

const compactFoldersKey = "nodalstudio:code-review:compact-folders";
const hideGitIgnoredKey = "nodalstudio:code-review:hide-git-ignored";
const basename = (path: string) => path.split("/").at(-1) ?? path;
const folderName = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const noChanges: readonly CodeReviewChange[] = [];
const gitRevisionInterval = 2_000;
const AUTO_FETCH_COOLDOWN_MS = 5 * 60 * 1000;
const lastAutoFetchByProject = new Map<string, number>();
const changeMarks = { added: "A", untracked: "U", modified: "M", deleted: "D", renamed: "R", conflict: "!" } as const;
const reviewMarks = { reviewed: "check", needsChanges: "error", recheck: "refresh" } as const;

function useFileViewPreference(recordKey: string, defaultValue: boolean) {
  const [enabled, setEnabled] = useState(() => readFileViewPreference(recordKey, defaultValue));
  const toggle = () => {
    setEnabled(!enabled);
    writeFileViewPreference(recordKey, !enabled);
  };
  return [enabled, toggle] as const;
}

type CodeSidebarProps = { sidebarId: string; sidebarOpen: boolean; setSidebarOpen: (open: boolean) => void };
type CodeOutlineProps = { outlineId: string; outlineOpen: boolean };
type CodeSearchProps = { searchAnchor?: RefObject<HTMLButtonElement | null> };
type ProjectView = "tasks" | "changes" | "files" | "search" | "comments" | "extensions";
type NavigatorView = "projects" | ProjectView;
type FinderMenu = (target: CodeFinderTarget, intoParent?: boolean, paste?: () => void) => SchemaObjectMenuAction[];
type RevealInFinder = (target: CodeFinderTarget) => void;
function draftTitle(t: Translate, draft: Draft) {
  return draft.file ? draft.file.path : draft.source ? t("codeReview.edit.recoveredFile", { path: draft.source.path })
    : t("codeReview.draftTitle", { number: draft.number });
}

function SessionReader({ draft, onCopy, onEdit, footer, protection, draftKey, ...reader }: {
  protection: ReturnType<typeof useCodeProtection>;
  draftKey: string;
  draft: Draft;
  onCopy: (text: string) => void;
  onEdit: (draft: Draft) => void;
  readerRef: RefObject<CodeReaderHandle | null>;
  outline: React.ReactNode;
  wrap: boolean;
  dock?: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const { t } = useI18n();
  if (draft.file) {
    const { path, text } = draft.file;
    return <CodeReviewReader {...reader} path={path} text={text} lineCommentsEnabled={false} onCopy={onCopy}
      heading={<div className="code-review-document-heading"><CodeDocumentBreadcrumb displayPath={path} /></div>}
      comparison={t("codeReview.singleFileReadOnly")} />;
  }
  const source = draft.source;
  return <CodeReviewDraft {...reader} dock={reader.dock} footer={footer} title={draftTitle(t, draft)} recovered={draft.recovered}
    actions={<>
      {source && <Button size="small" onClick={() => protection.compare(source.path, draft.text)}>{t("codeReview.edit.compare")}</Button>}
      {protection.saveAs && <Button size="small" busy={protection.saving} onClick={() => void protection.saveAs?.(draftKey)}>{t("codeReview.edit.saveAs")}</Button>}
    </>}
    text={draft.text} onEdit={(text) => onEdit({ ...draft, text })} />;
}

function openSingleFile(file: SystemFile, t: Translate,
  setDrafts: React.Dispatch<React.SetStateAction<ReadonlyMap<string, Draft>>>,
  open: (key: string) => void, notify: (message: WorkspaceNotificationMessage) => void) {
  if (file.text == null) {
    const message = t(file.error === "large" ? "codeReview.file.tooLarge"
      : file.error === "encoding" ? "codeReview.file.encoding"
      : file.error === "limit" ? "codeReview.systemFileLimit" : "codeReview.systemFileFailed");
    notify({ text: file.path ? basename(file.path) + " — " + message : message, tone: "error" });
    return;
  }
  // Session-only tabs never enter recent project files, Git or indexing.
  // WebView2 only gives a basename, so distinct drops can have identical names.
  const key = "\0file:" + (/[\\/]/.test(file.path) ? file.path : newRecoveryId());
  const preview = { path: file.path, text: file.text };
  setDrafts((current) => new Map(current).set(key, { file: preview }));
  open(key);
}

type ReviewContext = {
  tabs: string[] | undefined;
  tabState?: CodeTabState;
  selected: string | undefined;
  drafts: ReadonlyMap<string, Draft>;
  draftCount: number;
  view: ProjectView;
  expanded: ReadonlySet<string>;
  modes: ReadonlyMap<string, ReadingMode>;
  markdownViews?: ReadonlyMap<string, "preview" | "source">;
  comparisonChoices: ReadonlyMap<string, CodeChangeComparison | null>;
  positions: Map<string, ReadingPosition>;
  recent: string[];
  contentQuery: string;
  changesFilter: string;
  statusFilters: ReadonlyMap<string, GitReviewFilter>;
  showHidden: boolean;
  showNote: boolean;
};

type ScratchContext = {
  tabState: CodeTabState;
  selected: string | undefined;
  drafts: ReadonlyMap<string, Draft>;
  draftCount: number;
};

type RequestedChangesView = CodeChangesView | { autoPath: string };

type WorkspaceViewMemory = {
  showProjects: boolean;
  projectFilter: string;
  projectScrollTop: number;
  changesView: RequestedChangesView;
};

let reviewContexts = new WeakMap<CodeReviewPlatform, Map<string, ReviewContext>>();
let scratchContexts = new WeakMap<CodeReviewPlatform, ScratchContext>();
let workspaceViewMemories = new WeakMap<CodeReviewPlatform, WorkspaceViewMemory>();
onWorkspaceStorageReset(() => {
  reviewContexts = new WeakMap();
  scratchContexts = new WeakMap();
  workspaceViewMemories = new WeakMap();
});

function activeLanguageWorkspace(status: CodeLanguageStatus | undefined) {
  const workspaces = status?.state === "workspaces" ? status.workspaces : [];
  return workspaces.find((workspace) => workspace.progress)
    ?? workspaces.find((workspace) => workspace.state === "starting" || workspace.state === "queued");
}

function CodeOutlinePane({ layoutStore, outlineId, outlineOpen, children }: {
  layoutStore: CodeReviewStore;
  outlineId: string;
  outlineOpen: boolean;
  children?: React.ReactNode;
}) {
  const { t } = useI18n();
  const outlineWidth = useCodeReviewLayout(layoutStore, (state) => state.outlineWidth);
  const setOutlineWidth = useCodeReviewLayout(layoutStore, (state) => state.setOutlineWidth);
  if (!outlineOpen) return null;
  return <>
    <CodePanelDivider orientation="vertical" panelId={outlineId} label={t("codeReview.outline")}
      size={outlineWidth} min={132} max={480} ratio={0.48} onResize={setOutlineWidth} />
    <aside id={outlineId} className="code-outline" aria-label={t("codeReview.outline")} style={{ width: outlineWidth }}>
      <header><h3>{t("codeReview.outline")}</h3></header>
      <div className="code-outline-scroll">{children ?? <p>{t("codeReview.outlineSelectFile")}</p>}</div>
    </aside>
  </>;
}

function CodeWorkspaceFrame({ layoutStore, sidebarOpen, setSidebarOpen, children, onKeyDownCapture }: {
  onKeyDownCapture?: (event: KeyboardEvent<HTMLDivElement>) => void;
  layoutStore: CodeReviewStore;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  children: (rail: React.ReactNode) => React.ReactNode;
}) {
  const sidebarWidth = useCodeReviewLayout(layoutStore, (state) => state.sidebarWidth);
  const setSidebarWidth = useCodeReviewLayout(layoutStore, (state) => state.setSidebarWidth);
  return <div className="code-review-workspace" onKeyDownCapture={onKeyDownCapture} data-sidebar={sidebarOpen ? "open" : "closed"}
    style={{ "--code-sidebar-width": `${sidebarWidth}px`, "--code-sidebar-min-width": `${codeReviewSidebarMinWidth}px` } as React.CSSProperties}>
    {children(sidebarOpen ? <SidebarRail side="left" expanded width={sidebarWidth} minWidth={codeReviewSidebarMinWidth} maxWidth={codeReviewSidebarMaxWidth}
      onResize={setSidebarWidth} onToggle={() => setSidebarOpen(false)} /> : null)}
  </div>;
}

interface CodeFileOpenProps extends SystemFileProps {
  fileOpenRequest?: CodeFileOpenRequest;
  onConsumeFileOpenRequest?: (request: CodeFileOpenRequest) => void;
}

interface CodeGitHubTasksProps {
  onReviewFailure?: (check: FailedCheck) => void;
  offlineMode?: boolean;
  gitNetworkCliAvailable?: boolean;
  pendingTaskUrl?: ParsedGitHubUrl | null;
  onConsumePendingTaskUrl?: () => void;
  onOpenGitHubSettings?: () => void;
  onSendGitHubTaskToAgent?: (payload: {
    prompt: string;
    notice?: string;
    taskId?: string;
    taskRevision?: number;
    interactionMode?: "develop" | "review";
    externalRef?: GitHubExternalRef | null;
    sessionLabel?: string;
    worktreePath?: string | null;
    autoStart?: boolean;
    background?: boolean;
    switchToWorkspace?: boolean;
  }) => boolean | void;
  externalModalRequest?: {
    kind: "brief" | "changes" | "draftPr" | "reviewSummary" | "cleanWorktree" | "worktreeChanges";
    worktree?: { repoKey: string; path: string; view: "local" | "branch" | "auto" };
    task?: AgentTaskRecord;
    pipelineProof?: PipelineDraftPrProof;
    nonce: number;
  } | null;
  onConsumeExternalModalRequest?: () => void;
  onOpenExternalUrl?: (url: string) => void;
}

type ActivePrDiff = {
  host: string;
  owner: string;
  repo: string;
  number: number;
  baseSha: string;
  headSha: string;
  title: string;
};

function matchesRepoCoordinates(
  host: string | null | undefined,
  owner: string | null | undefined,
  repo: string | null | undefined,
  target: { host: string; owner: string; repo: string },
): boolean {
  return Boolean(
    host &&
      owner &&
      repo &&
      host.toLowerCase() === target.host.toLowerCase() &&
      owner.toLowerCase() === target.owner.toLowerCase() &&
      repo.toLowerCase() === target.repo.toLowerCase(),
  );
}

function mapPrDiffStatus(status: string): CodeReviewChange["kind"] {
  const lower = status.trim().toLowerCase();
  if (lower === "a" || lower === "added") return "added";
  if (lower === "d" || lower === "deleted") return "deleted";
  if (lower.startsWith("r") || lower === "renamed") return "renamed";
  return "modified";
}

function prChanges(entries: PrDiffFileEntry[], evidence?: string): CodeReviewChange[] {
  return entries.map((entry) => ({
    path: entry.path,
    previousPath: entry.previousPath,
    kind: mapPrDiffStatus(entry.status),
    staged: false,
    indexOnly: false,
    evidence: evidence ?? null,
  })).sort((left, right) => compareRelativePaths(left.path, right.path));
}

export function CodeReviewWorkspace({ docsReview, api, layoutStore: suppliedLayoutStore, allowDefinitions = true, extensionsMode, allowFinder = false, allowFinderReveal = allowFinder, extensionsOffline = false,
  eslintAvailability = "eslintUnavailable", activeDatabaseSourceId, activeDatabaseSnapshotId, codeGraphSourceId, codeGraphSnapshotId, codeGraph, codeTableLinks, onOpenInTerminal, onSendToAgent, onSendAttachmentToAgent, fileOpenRequest, onConsumeFileOpenRequest, treeDrop, systemFile, onConsumeSystemFile,
  onReviewFailure, offlineMode = false, gitNetworkCliAvailable = true, pendingTaskUrl = null, onConsumePendingTaskUrl, onOpenGitHubSettings, onSendGitHubTaskToAgent,
  externalModalRequest = null, onConsumeExternalModalRequest, onOpenExternalUrl, outlineId, outlineOpen, searchAnchor, sidebarId, sidebarOpen, setSidebarOpen }: {
  docsReview?: { projectId: string };
  api: CodeReviewPlatform;
  layoutStore?: CodeReviewStore;
  allowDefinitions?: boolean;
  extensionsMode?: RuntimeInfo["codeExtensions"];
  allowFinder?: boolean;
  allowFinderReveal?: boolean;
  extensionsOffline?: boolean;
  eslintAvailability?: EslintAvailability;
  activeDatabaseSourceId?: string;
  activeDatabaseSnapshotId?: string;
  codeGraphSourceId?: string;
  codeGraphSnapshotId?: string;
  codeGraph?: CodeGraphPlatform;
  codeTableLinks?: readonly CodeTableLink[];
  onOpenInTerminal?: (target: { cwd?: string; relativePath?: string }) => void;
  onSendToAgent?: (prompt: string, notice?: string) => void;
  onSendAttachmentToAgent?: (payload: CodeReviewAgentHandoffPayload) => void;
} & CodeSidebarProps & CodeOutlineProps & CodeSearchProps & CodeFileOpenProps & CodeGitHubTasksProps) {
  const { t, locale } = useI18n();
  const visible = useContext(WorkspaceVisibleContext);
  const client = useQueryClient();
  const [layoutStore] = useState(() => suppliedLayoutStore ?? createCodeReviewStore());
  const workspace = useRef<HTMLElement>(null);
  const [rememberedWorkspace] = useState(() => workspaceViewMemories.get(api));
  const [projectFilter, setProjectFilter] = useState(rememberedWorkspace?.projectFilter ?? "");
  const projectScrollTopRef = useRef(rememberedWorkspace?.projectScrollTop ?? 0);
  const activeQuery = useQuery({ queryKey: codeReviewKeys.current, queryFn: () => api.current(), retry: false, staleTime: Infinity });
  const { data, deferred } = useProtectedProject(activeQuery.data);
  const project = { data, isPending: !deferred && activeQuery.isPending };
  const currentProjectId = project.data?.id;
  const changing = useCodeProjectChanging();
  const [notification, setNotification] = useState<(WorkspaceNotificationMessage & { projectId?: string; editor?: boolean }) | null>(null);
  const setProjectNotice = useCallback((message: WorkspaceNotificationMessage | null, editor = false) => {
    if (client.getQueryData<CodeReviewProject | null>(codeReviewKeys.current)?.id !== currentProjectId) return;
    setNotification((current) => {
      if (message) return { ...message, projectId: currentProjectId, editor };
      return current?.projectId === currentProjectId && current?.editor === editor ? null : current;
    });
  }, [client, currentProjectId]);
  const library = api.projects;
  const extensionsApi = useMemo(() => {
    if (extensionsMode === "syntax" && api.extensions) return { ...api.extensions, openVsx: undefined };
    return extensionsMode === "full" ? api.extensions : undefined;
  }, [api.extensions, extensionsMode]);
  const finder = allowFinder ? api.finder : undefined;
  const finderReveal = allowFinderReveal ? api.finder : undefined;
  const projects = useQuery({ queryKey: codeReviewKeys.projects, queryFn: () => library?.list() ?? Promise.resolve({ projects: [], groups: [] }),
    enabled: Boolean(library), retry: false, staleTime: Infinity });
  const [showProjects, setShowProjects] = useState(
    rememberedWorkspace?.showProjects ?? false,
  );
  const [explorerTransition, setExplorerTransition] = useState<"to-projects" | "to-files">();
  const [returnToFilesNonce, setReturnToFilesNonce] = useState(0);
  const updateShowProjects = useCallback((next: boolean) => {
    setExplorerTransition(undefined);
    setShowProjects(next);
  }, []);
  const [changesView, setChangesView] = useState<RequestedChangesView>(rememberedWorkspace?.changesView ?? "local");
  useLayoutEffect(() => {
    workspaceViewMemories.set(api, {
      showProjects,
      projectFilter,
      projectScrollTop: projectScrollTopRef.current,
      changesView,
    });
  }, [api, changesView, projectFilter, showProjects]);
  const [prevFileOpenRequest, setPrevFileOpenRequest] = useState(fileOpenRequest);
  if (fileOpenRequest !== prevFileOpenRequest) {
    setPrevFileOpenRequest(fileOpenRequest);
    if (fileOpenRequest) setShowProjects(false);
  }
  const [prevPendingTaskUrl, setPrevPendingTaskUrl] = useState(pendingTaskUrl);
  if (pendingTaskUrl !== prevPendingTaskUrl) {
    setPrevPendingTaskUrl(pendingTaskUrl);
    if (pendingTaskUrl) setShowProjects(false);
  }
  const [prevExternalModalRequest, setPrevExternalModalRequest] = useState(externalModalRequest);
  if (externalModalRequest !== prevExternalModalRequest) {
    setPrevExternalModalRequest(externalModalRequest);
    if (externalModalRequest) setShowProjects(false);
  }
  const [worktreeFocus, setWorktreeFocus] = useState<string>();
  const [priorDocsReview, setPriorDocsReview] = useState<typeof docsReview>();
  if (priorDocsReview !== docsReview) {
    setPriorDocsReview(docsReview);
    if (docsReview) {
      setShowProjects(false);
      setWorktreeFocus(docsReview.projectId);
      setChangesView("local");
    }
  }
  const worktreeSwitch = useMutation({
    networkMode: "always",
    scope: projectMutationScope,
    mutationFn: ({ id, path }: { id: string; path: string; revealTask?: boolean }) => {
      return changeCodeProject(() => api.switchWorktree!(id, path));
    },
    onSuccess: (next, { revealTask }) => {
      // Invalidate the old PR before publishing a new checkout to its query observers.
      setActivePrDiff(null);
      if (revealTask) setChangesView("local");
      setWorktreeFocus(next.id);
      setNotification((current) => current?.projectId && current.projectId !== next.id ? null : current);
      client.setQueryData(codeReviewKeys.current, next);
    },
    onError: (error) => setNotification({ text: t(error.message === "codeEditPending" ? "codeReview.edit.pending" : "codeReview.worktrees.failed"), tone: "error" }),
  });
  const resetWorktreeSwitch = worktreeSwitch.reset;
  const [searchAfterPick, setSearchAfterPick] = useState<string>();
  const [filesAfterSwitch, setFilesAfterSwitch] = useState<string>();
  const [activePrDiff, setActivePrDiff] = useState<ActivePrDiff | null>(null);
  const [unmatchedTaskUrl, setUnmatchedTaskUrl] = useState<ParsedGitHubUrl | null>(null);
  const [routedPendingTaskUrl, setRoutedPendingTaskUrl] = useState<ParsedGitHubUrl | null>(null);
  const pendingUrlRouteSeqRef = useRef(0);
  const lastHandledPendingUrlRef = useRef<string | null>(null);
  const openExternalLink = useCallback((url: string) => {
    if (onOpenExternalUrl) onOpenExternalUrl(url);
    else if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
  }, [onOpenExternalUrl]);
  const finderPaste = useFinderPaste(visible ? project.data?.id ?? "projects" : undefined);
  const describePaste = (result: CodePasteResult, addProjects = false): WorkspaceNotificationMessage => ({
    text: result.added === 0 ? t(addProjects ? "codeReview.projects.clipboardFoldersOnly" : "codeReview.files.pasteFailed")
      : t(addProjects ? "codeReview.projects.pastedFolders" : "codeReview.files.pastedItems", result),
    tone: result.added === 0 ? "error" : "success",
  });
  const finderError = (error: unknown): WorkspaceNotificationMessage => ({
    text: t(String(error) === "codeReviewClipboardEmpty" ? "codeReview.files.clipboardEmpty"
      : String(error) === "codeReviewClipboardImageLarge" ? "codeReview.files.clipboardImageLarge"
      : String(error) === "codeReviewClipboardImageInvalid" ? "codeReview.files.clipboardImageInvalid"
      : String(error) === "codeReviewClipboardLimit" ? "codeReview.files.clipboardLimit"
        : String(error) === "codeReviewClipboardChanged" ? "codeReview.files.clipboardChanged"
        : "codeReview.files.actionFailed"),
    tone: "error",
  });
  const { mutate: manage, mutateAsync: manageAsync, isPending: managing, error: actionError, variables: action } = useMutation({
    networkMode: "always",
    scope: projectMutationScope,
    mutationFn: async (input: ProjectAction) => {
      setNotification(null);
      if (input.kind === "add") return changeCodeProject(() => api.choose());
      if (input.kind === "open") return changeCodeProject(() => library?.open(input.id));
      if (input.kind === "relocate") return changeCodeProject(() => library?.relocate(input.id));
      if (input.kind === "remove") {
        const activeProject = client.getQueryData<CodeReviewProject | null>(codeReviewKeys.current);
        const removed = await changeCodeProject(() => library?.remove(input.id));
        if (activeProject?.savedProjectId === input.id) {
          reviewContexts.get(api)?.delete(activeProject.key);
        }
        return removed;
      }
      if (input.kind === "pin") await library?.pin(input.id, input.pinned);
      if (input.kind === "group") await library?.editGroups(input.input);
      if (input.kind === "pasteProjects" && finder) {
        try {
          setNotification(describePaste(await finder.addProjects(), true));
        } catch (error) {
          setNotification(String(error) === "codeReviewClipboardEmpty"
            ? { text: t("codeReview.projects.clipboardFoldersOnly"), tone: "error" }
            : finderError(error));
        }
      }
    },
    onError: (error) => {
      const code = String(error);
      const text = t(error instanceof Error && error.message === "codeEditPending" ? "codeReview.edit.pending"
        : code === "codeReviewSavedProjectUnavailable" ? "codeReview.projects.unavailable"
        : code === "codeReviewProjectAlreadyAdded" ? "codeReview.projects.alreadyAdded"
        : code === "codeReviewDuplicateGroupName" ? "codeReview.projects.duplicateGroup"
        : code === "codeReviewInvalidGroupName" ? "codeReview.projects.invalidGroup"
        : library ? "codeReview.projects.actionFailed" : "codeReview.openFailed");
      setNotification({ text, tone: "error" });
    },
    onSuccess: async (result, input) => {
      if (input.kind === "remove") forgetRemovedProject(input.id);
      if (result || input.kind === "remove") {
        const quick = input.kind === "add" && input.quickOpen;
        const enterFiles = (input.kind === "open" || input.kind === "add") && !quick;
        setSearchAfterPick(quick ? result?.id : undefined);
        setFilesAfterSwitch(enterFiles ? result?.id : undefined);
        setChangesView("local");
        setActivePrDiff(null);
        setUnmatchedTaskUrl(null);
        setWorktreeFocus(undefined);
        resetWorktreeSwitch();
        if (library && (enterFiles || quick)) {
          setExplorerTransition(enterFiles && showProjects ? "to-files" : undefined);
          setShowProjects(false);
        }
        client.setQueryData(codeReviewKeys.current, result ?? null);
      }
      if (library) await client.invalidateQueries({ queryKey: codeReviewKeys.projects });
    },
  });
  const refreshActiveRef = useRef<(() => void) | undefined>(undefined);
  const runFinder = async (target: CodeFinderTarget, action: CodeFinderAction, intoParent = false) => {
    const native = action === "reveal" ? finderReveal : finder;
    if (!native) return;
    setNotification(null);
    try {
      let result: CodePasteResult | undefined;
      if (action === "paste") {
        const relative = target.kind === "entry" ? (intoParent ? folderName(target.path) : target.path) : "";
        const root = target.kind === "project" ? projects.data?.projects.find((saved) => saved.id === target.id)?.name : project.data?.name;
        const destination = [root, relative].filter(Boolean).join("/");
        result = await finderPaste.paste(destination, () => native.previewPaste(), count =>
          count === undefined ? native.act(target, action) : native.act(target, action, count));
        if (!result) return;
      } else {
        result = await native.act(target, action);
      }
      if (action === "copy") setNotification({ text: t("codeReview.copied"), tone: "success" });
      if (action === "paste" || typeof action === "object") {
        const notice: WorkspaceNotificationMessage = action === "paste" ? describePaste(result) : {
          text: result.added ? t("codeReview.files.droppedItems", result) : t("codeReview.files.dropFailed"),
          tone: result.added ? "success" : "error",
        };
        const reason = result.reason && t(`codeReview.files.paste.${result.reason}`);
        setNotification(reason ? {
          text: result.added ? `${notice.text} · ${reason}` : reason,
          tone: result.added ? "warning" : "error",
        } : notice);
        const active = client.getQueryData<CodeReviewProject | null>(codeReviewKeys.current);
        const sameProject = target.kind === "entry" ? active?.id === target.projectId : target.kind === "project" && active?.savedProjectId === target.id;
        if (result.added && sameProject) refreshActiveRef.current?.();
      }
      return result;
    } catch (error) {
      setNotification(typeof action === "object" ? { text: t("codeReview.files.dropFailed"), tone: "error" } : finderError(error));
    }
  };
  const revealInFinder: RevealInFinder | undefined = finderReveal ? (target) => { void runFinder(target, "reveal"); } : undefined;
  const catalogEntries = projects.data?.projects;
  const canOpenTargetInTerminal = (target: CodeFinderTarget) => {
    if (!onOpenInTerminal) return false;
    if (target.kind === "project") return Boolean(catalogEntries?.some((entry) => entry.id === target.id));
    return target.kind === "entry" || target.kind === "worktree";
  };
  const openTargetInTerminal = (target: CodeFinderTarget) => {
    if (!onOpenInTerminal) return;
    if (target.kind === "project") {
      const saved = catalogEntries?.find((entry) => entry.id === target.id);
      if (saved) onOpenInTerminal({ cwd: saved.path });
      return;
    }
    if (target.kind === "entry") {
      onOpenInTerminal({ relativePath: target.path });
      return;
    }
    if (target.kind === "worktree") {
      onOpenInTerminal({ cwd: target.path });
    }
  };
  const hasFinderMenu = Boolean(finder || finderReveal || onOpenInTerminal);
  const finderMenu: FinderMenu = (target, intoParent, paste) => {
    const showTerminal = canOpenTargetInTerminal(target);
    return [
      ...(finderReveal ? [{ label: t("codeReview.files.revealFinder"), separatorBefore: true, run: () => void runFinder(target, "reveal") }] : []),
      ...(showTerminal ? [{ label: t("codeReview.files.openInTerminal"), separatorBefore: !finderReveal, run: () => openTargetInTerminal(target) }] : []),
      ...(finder ? [
        { label: t("codeReview.files.copyItem"), run: () => void runFinder(target, "copy") },
        { label: t(intoParent ? "codeReview.files.pasteIntoFolder" : "codeReview.files.pasteItem"), run: paste ?? (() => void runFinder(target, "paste", intoParent)) },
      ] : []),
    ];
  };
  const { savedProjects, awaitingStartupRestore: startup } = useStartupProject(library, activeQuery, projects, locale, () => {
    setChangesView("local");
    setActivePrDiff(null);
    setUnmatchedTaskUrl(null);
    setWorktreeFocus(undefined);
    resetWorktreeSwitch();
  });
  const awaitingStartupRestore = startup && !deferred;
  const projectBusy = managing || worktreeSwitch.isPending || awaitingStartupRestore;
  const focusProjectsFrameRef = useRef(0);
  const focusProjectsFilter = useCallback(() => {
    setSidebarOpen(true);
    cancelAnimationFrame(focusProjectsFrameRef.current);
    focusProjectsFrameRef.current = requestAnimationFrame(() => workspace.current?.querySelector<HTMLInputElement>("[data-code-project-filter]")?.focus());
  }, [setSidebarOpen]);
  const openProjectList = useCallback(() => {
    setExplorerTransition(project.data ? "to-projects" : undefined);
    setShowProjects(true);
    setSidebarOpen(true);
    cancelAnimationFrame(focusProjectsFrameRef.current);
    focusProjectsFrameRef.current = requestAnimationFrame(() => {
      const target = workspace.current?.querySelector<HTMLElement>("[data-code-project-filter], .code-projects-panel button");
      target?.focus({ preventScroll: true });
    });
  }, [project.data, setSidebarOpen]);
  const closeProjectList = useCallback(() => {
    setExplorerTransition("to-files");
    setReturnToFilesNonce((n) => n + 1);
    setShowProjects(false);
    setSidebarOpen(true);
    cancelAnimationFrame(focusProjectsFrameRef.current);
    focusProjectsFrameRef.current = requestAnimationFrame(() => {
      workspace.current?.querySelector<HTMLButtonElement>("[data-code-project-switcher]")?.focus({ preventScroll: true });
    });
  }, [setSidebarOpen]);
  useEffect(() => () => cancelAnimationFrame(focusProjectsFrameRef.current), []);
  useEffect(() => {
    if (!visible || project.isPending || project.data || projectBusy) return;
    const open = () => {
      if (savedProjects?.length) focusProjectsFilter();
      else manage({ kind: "add", quickOpen: true });
    };
    window.addEventListener("nodalstudio:code-quick-open", open);
    return () => {
      window.removeEventListener("nodalstudio:code-quick-open", open);
    };
  }, [visible, project.isPending, project.data, projectBusy, manage, savedProjects, focusProjectsFilter]);
  const consumePendingTaskUrl = useEffectEvent(() => onConsumePendingTaskUrl?.());
  useEffect(() => {
    if (!pendingTaskUrl) {
      lastHandledPendingUrlRef.current = null;
      return;
    }
    if (deferred || project.isPending || awaitingStartupRestore || (library && projects.isPending)) return;
    const parsed = parseGitHubUrl(pendingTaskUrl.url) ?? pendingTaskUrl;
    if (lastHandledPendingUrlRef.current === parsed.url) return;
    const seq = ++pendingUrlRouteSeqRef.current;
    let active = true;

    void (async () => {
      const currentProject = project.data;
      if (currentProject) {
        const [remotes, binding] = await Promise.all([
          codeReviewListGitRemotes(currentProject.id).catch(() => [] as GitRemoteInfo[]),
          githubGetRepoBinding(currentProject.key).catch(() => null),
        ]);
        if (!active || seq !== pendingUrlRouteSeqRef.current) return;
        const activeMatches =
          remotes.some((r) => matchesRepoCoordinates(r.host, r.owner, r.repo, parsed)) ||
          Boolean(binding && matchesRepoCoordinates(binding.host, binding.owner, binding.repo, parsed));
        if (activeMatches) {
          setUnmatchedTaskUrl(null);
          setShowProjects(false);
          setRoutedPendingTaskUrl(parsed);
          lastHandledPendingUrlRef.current = parsed.url;
          consumePendingTaskUrl();
          return;
        }
      }

      if (library && savedProjects?.length) {
        const candidates = savedProjects.filter((entry) => entry.id !== currentProject?.savedProjectId);
        const bindings = await Promise.all(
          candidates.map(async (entry) => {
            const lookupKeys = Array.from(
              new Set([entry.reviewKey, entry.path, entry.id].filter((key): key is string => Boolean(key))),
            );
            const foundBindings = await Promise.all(
              lookupKeys.map((key) => githubGetRepoBinding(key).catch(() => null)),
            );
            const matched = foundBindings.some(
              (binding) => Boolean(binding && matchesRepoCoordinates(binding.host, binding.owner, binding.repo, parsed)),
            );
            return matched ? entry : null;
          }),
        );
        if (!active || seq !== pendingUrlRouteSeqRef.current) return;
        const matchedSaved = bindings.find((entry): entry is CodeSavedProject => Boolean(entry));
        if (matchedSaved) {
          try {
            const opened = await changeCodeProject(() => library.open(matchedSaved.id));
            // Opening has already switched the native project. Only the link
            // routing can be superseded while the picker is in flight.
            client.setQueryData(codeReviewKeys.current, opened);
            if (!active || seq !== pendingUrlRouteSeqRef.current) return;
            setActivePrDiff(null);
            setUnmatchedTaskUrl(null);
            setShowProjects(false);
            setRoutedPendingTaskUrl(parsed);
            lastHandledPendingUrlRef.current = parsed.url;
            consumePendingTaskUrl();
            return;
          } catch (error) {
            if (isCodeWorkBlocked(error)) {
              setNotification({ text: t("codeReview.edit.pending"), tone: "warning" });
              consumePendingTaskUrl();
              return;
            }
            // Fall through to read-only no-local-match banner if saved project cannot be opened.
          }
        }
      }

      if (!active || seq !== pendingUrlRouteSeqRef.current) return;
      lastHandledPendingUrlRef.current = parsed.url;
      consumePendingTaskUrl();
      setUnmatchedTaskUrl(parsed);
    })();

    return () => {
      active = false;
    };
  }, [
    awaitingStartupRestore,
    client,
    deferred,
    library,
    pendingTaskUrl,
    project.data,
    project.isPending,
    projects.isPending,
    savedProjects,
    t,
  ]);

  const choose = project.data
    ? <IconButton icon="folderOpen" className="code-review-tool" label={t(library ? "codeReview.projects.manage" : "codeReview.switchProject")} disabled={projectBusy}
        onClick={library ? openProjectList : () => manage({ kind: "add" })} />
    : <Button variant="primary" busy={projectBusy} onClick={() => manage({ kind: "add" })}><ActionIcon name="folder" />{t("codeReview.openFolder")}</Button>;
  const missingProject = String(actionError) === "codeReviewSavedProjectUnavailable";
  const panel = library ? <CodeProjectsPanel projects={savedProjects} groups={projects.data?.groups ?? []} currentId={project.data?.savedProjectId}
    filter={projectFilter} onFilterChange={setProjectFilter} scrollTopRef={projectScrollTopRef}
    onBack={project.data ? closeProjectList : undefined} backLabel={t("codeReview.tasks.backToFiles")}
    animateIn={explorerTransition === "to-projects"}
    finderActions={hasFinderMenu ? (id) => finderMenu({ kind: "project", id }) : undefined}
    allowPasteProjects={Boolean(finder)}
    failedId={missingProject && action?.kind === "open" ? action.id : undefined} busy={projectBusy}
    loading={projects.isPending} loadFailed={projects.isError} onRetry={() => { void projects.refetch(); }}
    onAction={manage} onActionAsync={manageAsync} /> : undefined;
  const switcher = library && project.data ? <CodeProjectSwitcher name={project.data.name} currentId={project.data.savedProjectId}
    projects={savedProjects} groups={projects.data?.groups ?? []} busy={projectBusy}
    showBack onAction={manage} onManage={openProjectList} /> : undefined;
  const renderOutline = useCallback((outline?: React.ReactNode) => (
    <CodeOutlinePane layoutStore={layoutStore} outlineId={outlineId} outlineOpen={outlineOpen}>{outline}</CodeOutlinePane>
  ), [layoutStore, outlineId, outlineOpen]);

  return <section ref={workspace} className="code-review ds-surface" aria-label={t("codeReview.title")} inert={changing} aria-busy={changing || undefined}>
    {deferred && <div className="code-review-status" role="status">{t("codeReview.edit.deferred")}</div>}
    {unmatchedTaskUrl && (
      <div className="code-tasks-banner code-unmatched-task-banner" data-tone="warning" role="status">
        <ActionIcon name="warning" />
        <div className="code-tasks-banner-body">
          <strong>
            {t("codeReview.tasks.noLocalMatchTitle", {
              owner: unmatchedTaskUrl.owner,
              repo: unmatchedTaskUrl.repo,
            })}
          </strong>
          <span>{t("codeReview.tasks.noLocalMatchBody")}</span>
          <div className="code-tasks-banner-actions">
            <Button size="small" variant="primary" onClick={() => openExternalLink(unmatchedTaskUrl.url)}>
              <ActionIcon name="externalLink" />
              <span>{t("codeReview.tasks.openOnGitHub")}</span>
            </Button>
            <Button size="small" onClick={() => manage({ kind: "add" })}>
              <ActionIcon name="folderOpen" />
              <span>{t("codeReview.tasks.openFolderAction")}</span>
            </Button>
          </div>
        </div>
        <button
          type="button"
          className="code-tasks-icon-btn"
          aria-label={t("codeReview.cancel")}
          onClick={() => setUnmatchedTaskUrl(null)}
        >
          <ActionIcon name="close" />
        </button>
      </div>
    )}
    {finderPaste.dialog}
    <PipelineDocumentHost.Provider value={visible ? workspace : null}>
    {project.isPending || awaitingStartupRestore ? <p className="code-review-status" role="status">{t("navigation.loadingWorkspace")}</p>
      : project.data ? <ProjectReview key={project.data.id} api={api} project={project.data} choose={choose}
        layoutStore={layoutStore} refreshRef={refreshActiveRef}
        quickOpenInitially={project.data.id === searchAfterPick}
        filesInitially={project.data.id === filesAfterSwitch} projectSwitcher={switcher}
        changesView={changesView} onChangesView={setChangesView} worktreeBusy={projectBusy}
        focusWorktree={project.data.id === worktreeFocus}
        activePrDiff={activePrDiff}
        onSetActivePrDiff={setActivePrDiff}
        onGlobalNotice={setNotification}
        onProjectNotice={setProjectNotice}
        onOpenFolder={() => manage({ kind: "add" })}
        onSwitchWorktree={api.switchWorktree ? (path) => worktreeSwitch.mutate({ id: project.data!.id, path }) : undefined}
        onSwitchWorktreeAsync={api.switchWorktree ? (path, revealTask) => worktreeSwitch.mutateAsync({ id: project.data!.id, path, revealTask }) : undefined}
        finderMenu={hasFinderMenu ? finderMenu : undefined} revealInFinder={revealInFinder}
        treeDrop={treeDrop}
        copyFinderFiles={finder ? (paths) => void runFinder(paths.length === 1
          ? { kind: "entry", projectId: project.data!.id, path: paths[0] }
          : { kind: "entries", projectId: project.data!.id, paths }, "copy") : undefined}
        pasteFinderFiles={finder ? (projectId, path, token) => runFinder({ kind: "entry", projectId, path }, token === undefined ? "paste" : { drop: { token } }) : undefined}
        finderPastePreference={finder ? finderPaste.preference : undefined}
        projectsPanel={panel} showProjects={showProjects} setShowProjects={updateShowProjects}
        animateFilesIn={explorerTransition === "to-files"} returnToFilesNonce={returnToFilesNonce}
        extensionsApi={extensionsApi} extensionsOffline={extensionsOffline} syntaxExtensionsOnly={extensionsMode === "syntax"}
        allowDefinitions={allowDefinitions} eslintAvailability={eslintAvailability} outlineOpen={outlineOpen}
        activeDatabaseSourceId={activeDatabaseSourceId} activeDatabaseSnapshotId={activeDatabaseSnapshotId} codeGraphSourceId={codeGraphSourceId} codeGraphSnapshotId={codeGraphSnapshotId} codeGraph={codeGraph} codeTableLinks={codeTableLinks}
        systemFile={systemFile} onConsumeSystemFile={onConsumeSystemFile}
        fileOpenRequest={deferred ? undefined : fileOpenRequest} onConsumeFileOpenRequest={onConsumeFileOpenRequest}
        onOpenInTerminal={deferred ? undefined : onOpenInTerminal}
        onSendToAgent={deferred ? undefined : onSendToAgent}
        onSendAttachmentToAgent={deferred ? undefined : onSendAttachmentToAgent}
        offlineMode={offlineMode}
        gitNetworkCliAvailable={gitNetworkCliAvailable}
        pendingTaskUrl={routedPendingTaskUrl}
        onConsumePendingTaskUrl={() => setRoutedPendingTaskUrl(null)}
        onOpenGitHubSettings={onOpenGitHubSettings}
        onReviewFailure={onReviewFailure}
        savedProjectPath={savedProjects.find(item => item.id === project.data?.savedProjectId)?.path}
        onSendGitHubTaskToAgent={deferred ? undefined : onSendGitHubTaskToAgent}
        externalModalRequest={deferred ? null : externalModalRequest}
        onConsumeExternalModalRequest={onConsumeExternalModalRequest}
        onOpenExternalUrl={onOpenExternalUrl}
        renderOutline={renderOutline} searchAnchor={searchAnchor} sidebarId={sidebarId} sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      : <ScratchReview systemFile={systemFile} onConsumeSystemFile={onConsumeSystemFile} onGlobalNotice={setNotification}
        api={api} panel={panel} choose={choose} hasSavedProjects={Boolean(savedProjects?.length)}
        openProjectList={openProjectList} focusProjectsFilter={focusProjectsFilter}
        layoutStore={layoutStore} renderOutline={renderOutline}
        sidebarId={sidebarId} sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />}
    </PipelineDocumentHost.Provider>
    <WorkspaceNotification message={notification?.projectId && notification.projectId !== currentProjectId ? null : notification}
      onDismiss={() => setNotification(null)} />
  </section>;
}

function useFileTabBrackets(enabled: boolean, selectRelativeTab: (offset: number) => boolean) {
  const selectTab = useEffectEvent(selectRelativeTab);
  useEffect(() => {
    if (!enabled || !usesAppleKeyboard()) return;
    // Capture before CodeMirror handles Command+[ and Command+] as indentation.
    const cycle = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.shiftKey) return;
      const direction = commandBracketDirection(event, true);
      if (!direction || isKeyboardComposing(event)) return;
      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (target && target !== document.body && !target.closest(".code-review")) return;
      if (target?.closest("input, textarea, select, [role=menu]") || document.querySelector("dialog[open], [aria-modal=true]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) selectTab(direction);
    };
    window.addEventListener("keydown", cycle, true);
    return () => window.removeEventListener("keydown", cycle, true);
  }, [enabled]);
}

function ScratchReview({ systemFile, onConsumeSystemFile, onGlobalNotice, api, panel, choose, hasSavedProjects, openProjectList, focusProjectsFilter, layoutStore, renderOutline, sidebarId, sidebarOpen, setSidebarOpen }: {
  api: CodeReviewPlatform;
  panel?: React.ReactNode;
  choose: React.ReactNode;
  hasSavedProjects: boolean;
  openProjectList: () => void;
  focusProjectsFilter: () => void;
  layoutStore: CodeReviewStore;
  renderOutline: (outline?: React.ReactNode) => React.ReactNode;
} & CodeSidebarProps & SystemFileProps & { onGlobalNotice: (message: WorkspaceNotificationMessage) => void }) {
  const { t } = useI18n();
  const visible = useContext(WorkspaceVisibleContext);
  const [remembered] = useState(() => scratchContexts.get(api));
  const [recovery] = useState(() => remembered ? { drafts: remembered.drafts, failed: false } : readRecovery(scratchScope));
  const [tabState, setTabState] = useState<CodeTabState>(() => (
    remembered?.tabState ?? createInitialTabState([...recovery.drafts.keys()], loadPreviewModePreference())
  ));
  const [selected, setSelected] = useState<string | undefined>(remembered?.selected);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(recovery.drafts);
  const draftCount = useRef(remembered?.draftCount ?? drafts.size);
  const [discardTabs, setDiscardTabs] = useState<readonly string[]>();
  const wordWrap = useCodeReviewLayout(layoutStore, (state) => state.wordWrap);
  const toggleWordWrap = useCodeReviewLayout(layoutStore, (state) => state.toggleWordWrap);
  const contextMenu = useCodeContextMenu();
  const detail = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLElement>(null);
  const readerRef = useRef<CodeReaderHandle>(null);
  const pendingFocus = useRef<"tab" | undefined>(undefined);

  const openTabs = useMemo(() => visualTabOrder(tabState), [tabState]);
  const active = selected && openTabs.includes(selected) ? selected : openTabs[0];
  const activeDraft = active ? drafts.get(active) : undefined;

  const protection = useCodeProtection({
    api, scope: scratchScope, drafts, failed: recovery.failed, notice: onGlobalNotice,
    closeSaved: (key) => closeTabs([key], true, { includePinned: true }),
  });

  useLayoutEffect(() => {
    scratchContexts.set(api, {
      tabState,
      selected: active,
      drafts,
      draftCount: draftCount.current,
    });
  }, [active, api, drafts, tabState]);

  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    const target = detail.current?.querySelector<HTMLElement>(".code-review-tabs [aria-current]");
    if (!target) return;
    pendingFocus.current = undefined;
    target.focus();
  }, [active, openTabs.length]);

  const open = (path: string, options?: { preview?: boolean }) => {
    setTabState((prev) => openTabInState(prev, path, options));
    setSelected(path);
  };

  const newDraft = () => {
    const number = ++draftCount.current;
    const key = `\0draft:${number}`;
    const recoveryId = newRecoveryId();
    setDrafts((current) => new Map(current).set(key, { number, text: "", recoveryId }));
    open(key);
  };

  useSystemFileTab({ systemFile, onConsumeSystemFile }, (file) => {
    openSingleFile(file, t, setDrafts, open, onGlobalNotice);
  });

  const closeTabs = (paths: readonly string[], discard = false, options?: { includePinned?: boolean }) => {
    const { closedPaths, next, finalState } = closeFileTabs(tabState, active, paths, options);
    if (!closedPaths.length) return;
    if (!discard && closedPaths.some((path) => pendingDraft(drafts.get(path)))) {
      setDiscardTabs(closedPaths);
      return;
    }
    if (closedPaths.some((path) => drafts.has(path))) {
      setDrafts(new Map(Array.from(drafts).filter(([path]) => !closedPaths.includes(path))));
    }
    pendingFocus.current = next ? "tab" : undefined;
    if (!next) toolbar.current?.focus();
    setTabState(finalState);
    setSelected(next);
  };

  const selectRelativeTab = (offset: number) => {
    if (!active || openTabs.length < 2) return false;
    const next = openTabs[(openTabs.indexOf(active) + offset + openTabs.length) % openTabs.length];
    pendingFocus.current = "tab";
    open(next);
    return true;
  };

  useFileTabBrackets(visible && openTabs.length > 1, selectRelativeTab);

  useEffect(() => {
    if (!visible) return;
    const cycle = (event: globalThis.KeyboardEvent) => {
      const direction = controlTabDirection(event, openTabs.length);
      if (!direction) return;
      if (document.querySelector("dialog[open], [aria-modal=true]")) return;
      event.preventDefault();
      const current = active ? openTabs.indexOf(active) : 0;
      const path = openTabs[(current + direction + openTabs.length) % openTabs.length];
      pendingFocus.current = "tab";
      setTabState((prev) => openTabInState(prev, path));
      setSelected(path);
    };
    window.addEventListener("keydown", cycle);
    return () => window.removeEventListener("keydown", cycle);
  }, [active, openTabs, visible]);

  useEffect(() => {
    if (!visible) return;
    const find = () => {
      if (readerRef.current) {
        readerRef.current.openFind();
        return;
      }
      if (hasSavedProjects) focusProjectsFilter();
    };
    window.addEventListener("nodalstudio:code-find", find);
    return () => window.removeEventListener("nodalstudio:code-find", find);
  }, [focusProjectsFilter, hasSavedProjects, visible]);

  const selectTabByIndexRef = useRef<(index: number, selectLastIfFewer?: boolean) => boolean>(() => false);
  const shortcutActions = useRef<Partial<Record<CodeShortcut, () => void | boolean>>>({});
  useLayoutEffect(() => {
    selectTabByIndexRef.current = (index: number, selectLastIfFewer = false) => {
      if (!openTabs.length) return false;
      const target = selectLastIfFewer && openTabs.length < 9
        ? openTabs[openTabs.length - 1]
        : openTabs[index];
      if (!target) return false;
      pendingFocus.current = "tab";
      open(target);
      return true;
    };
    shortcutActions.current = {
      "new-draft": newDraft,
      "close-tab": () => { if (!active) return false; closeTabs([active]); return true; },
      "close-all-tabs": () => { if (!openTabs.length) return false; closeTabs(openTabs); return true; },
      "next-tab": () => selectRelativeTab(1),
      "previous-tab": () => selectRelativeTab(-1),
      "word-wrap": toggleWordWrap,
      "go-to-line": () => {
        if (readerRef.current) {
          readerRef.current.openGoToLine();
          return true;
        }
        return false;
      },
    };
  });
  useEffect(() => {
    if (!visible) return;
    const shortcuts = Object.keys(CODE_SHORTCUTS) as CodeShortcut[];
    const listeners = shortcuts.map((shortcut) => {
      const name = codeShortcutEvent(shortcut);
      const run = (event: Event) => {
        const action = shortcutActions.current[shortcut];
        if (action && action() !== false) event.preventDefault();
      };
      window.addEventListener(name, run);
      return { name, run };
    });
    const onSelectTab = (event: Event) => {
      const eventDetail = (event as CustomEvent<{ index: number; last?: boolean }>).detail;
      if (eventDetail && selectTabByIndexRef.current(eventDetail.index, eventDetail.last)) event.preventDefault();
    };
    window.addEventListener("nodalstudio:code-select-tab", onSelectTab);
    return () => {
      window.removeEventListener("nodalstudio:code-select-tab", onSelectTab);
      listeners.forEach(({ name, run }) => window.removeEventListener(name, run));
    };
  }, [visible]);

  const displayPathFor = (key: string) => {
    const draft = drafts.get(key);
    return draft ? draftTitle(t, draft) : key;
  };

  const fileTabs = useFileTabs(tabState, setTabState, (keys, options) => closeTabs(keys, false, options), contextMenu);
  const tabMenu = (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, key: string) => {
    const path = displayPathFor(key);
    const trigger = event.currentTarget.querySelector("button") ?? event.currentTarget;
    contextMenu.show(event, path, fileTabs.actions(key), trigger);
  };

  const detailContent = <div className="code-review-detail" ref={detail} onKeyDownCapture={(event) => {
    if (!active || !activeDraft || activeDraft.file || !protection.saveAs || isKeyboardComposing(event.nativeEvent)) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      event.stopPropagation();
      void protection.saveAs(active);
    }
  }}>
    {protection.status}
    {protection.dialog}
    <header className="code-review-editor-bar" ref={toolbar} tabIndex={-1}>
      <CodeTabBar
        tabState={tabState}
        active={active}
        displayPathFor={displayPathFor}
        statusFor={() => undefined}
        dirtyFor={(key) => pendingDraft(drafts.get(key))}
        onSelectTab={(key) => open(key)}
        {...fileTabs.bar}
        onTabContextMenu={tabMenu}
      />
      <IconButton icon="add" className="code-review-tool" label={t("codeReview.newDraft")}
        description={formatCommandShortcut(CODE_SHORTCUTS["new-draft"])}
        aria-keyshortcuts={usesAppleKeyboard() ? "Meta+N" : "Control+N"} onClick={newDraft} />
    </header>
    {active && activeDraft ? <SessionReader key={active} draft={activeDraft} draftKey={active} protection={protection} wrap={wordWrap}
      onEdit={(draft) => setDrafts((current) => new Map(current).set(active, draft))}
      outline={renderOutline()} readerRef={readerRef} onCopy={(text) => void navigator.clipboard.writeText(text).catch(() => onGlobalNotice({ text: t("codeReview.copyFailed"), tone: "error" }))} />
      : <div className="code-review-reader-body">
        <EmptyState className="code-review-placeholder" icon={<ActionIcon name="codeDocument" />}
          title={t("codeReview.title")} description={t(panel ? "codeReview.projects.select" : "codeReview.intro")}
          actions={panel ? (hasSavedProjects ? !sidebarOpen && <Button onClick={openProjectList}>{t("codeReview.projects.title")}</Button> : choose) : choose} />
        {renderOutline()}
      </div>}
  </div>;

  return <>
    {panel ? <CodeWorkspaceFrame layoutStore={layoutStore} sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}>
      {(rail) => <>
        <nav className="code-review-activity" aria-label={t("codeReview.navigatorMode")}>
          <IconButton className="code-review-tool code-review-activity-button" icon="folder" iconFilled={sidebarOpen}
            label={t("codeReview.projects.title")} aria-pressed={sidebarOpen} aria-controls={sidebarId}
            onClick={() => setSidebarOpen(!sidebarOpen)} />
        </nav>
        <aside id={sidebarId} className="code-review-sidebar" hidden={!sidebarOpen}
          aria-label={t("codeReview.projects.title")}>{panel}</aside>
        {rail}
        {detailContent}
      </>}
    </CodeWorkspaceFrame> : detailContent}
    {contextMenu.surface}
    {discardTabs && <ModalSurface label={t("codeReview.discardDraft")} onDismiss={() => setDiscardTabs(undefined)}>
      <div className="code-definition-dialog ds-surface">
        <h2>{t("codeReview.discardDraft")}</h2>
        <p>{t("codeReview.discardDraftDetail")}</p>
        <div className="code-review-note-actions">
          <Button data-modal-focus onClick={() => setDiscardTabs(undefined)}>{t("codeReview.cancel")}</Button>
          <Button variant="danger" onClick={() => { closeTabs(discardTabs, true); setDiscardTabs(undefined); }}>{t("codeReview.discardDraftConfirm")}</Button>
        </div>
      </div>
    </ModalSurface>}
  </>;
}

type ProjectProps = { savedProjectPath?: string; api: CodeReviewPlatform; project: CodeReviewProject };
type ReturnPoint = { key: string; mode: ReadingMode; viewport: ReadingPosition };
type DefinitionDialog = { point: ReturnPoint; targets: CodeDefinitionTarget[] };

function CodeDockFrame({ layoutStore, dock, dockId, dockLabel, onEscape, children }: {
  layoutStore: CodeReviewStore;
  dock: ReviewDock;
  dockId: string;
  dockLabel: string;
  onEscape: () => void;
  children: React.ReactNode;
}) {
  const height = useCodeReviewLayout(layoutStore, (state) => state.dockSizes[dock]);
  const setDockSize = useCodeReviewLayout(layoutStore, (state) => state.setDockSize);
  return <>
    <CodePanelDivider orientation="horizontal" panelId={dockId} label={dockLabel} size={height}
      min={144} max={700} ratio={0.65} onResize={(next) => setDockSize(dock, next)} />
    <aside id={dockId} className="code-review-dock" style={{ height }} aria-label={dockLabel}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onEscape(); } }}>
      {children}
    </aside>
  </>;
}

function ProjectReview({ api, project, savedProjectPath, choose, layoutStore, refreshRef, quickOpenInitially, filesInitially, projectSwitcher, finderMenu, revealInFinder, copyFinderFiles, pasteFinderFiles, finderPastePreference, allowDefinitions, eslintAvailability, activeDatabaseSourceId, activeDatabaseSnapshotId, codeGraphSourceId, codeGraphSnapshotId, codeGraph, codeTableLinks, sidebarId, sidebarOpen, setSidebarOpen,
  outlineOpen, renderOutline, searchAnchor, extensionsApi, extensionsOffline, syntaxExtensionsOnly, projectsPanel, showProjects, setShowProjects, animateFilesIn, returnToFilesNonce,
  changesView: requestedView, onChangesView, worktreeBusy, focusWorktree, onSwitchWorktree, onSwitchWorktreeAsync, activePrDiff, onSetActivePrDiff, onGlobalNotice, onProjectNotice, onOpenFolder, fileOpenRequest, onConsumeFileOpenRequest, treeDrop, systemFile, onConsumeSystemFile, onOpenInTerminal, onSendToAgent, onSendAttachmentToAgent,
  onReviewFailure, offlineMode = false, gitNetworkCliAvailable = true, pendingTaskUrl = null, onConsumePendingTaskUrl, onOpenGitHubSettings, onSendGitHubTaskToAgent,
  externalModalRequest = null, onConsumeExternalModalRequest, onOpenExternalUrl }: ProjectProps & CodeSidebarProps & CodeSearchProps & CodeFileOpenProps & CodeGitHubTasksProps & {
  choose: React.ReactNode;
  layoutStore: CodeReviewStore;
  refreshRef: RefObject<(() => void) | undefined>;
  outlineOpen: boolean;
  renderOutline: (outline?: React.ReactNode) => React.ReactNode;
  quickOpenInitially: boolean;
  filesInitially: boolean;
  changesView: RequestedChangesView;
  onChangesView: (view: RequestedChangesView) => void;
  worktreeBusy: boolean;
  focusWorktree: boolean;
  onSwitchWorktree?: (path: string) => void;
  onSwitchWorktreeAsync?: (path: string, revealTask?: boolean) => Promise<CodeReviewProject>;
  activePrDiff: ActivePrDiff | null;
  onSetActivePrDiff: (next: ActivePrDiff | null) => void;
  onGlobalNotice: (message: WorkspaceNotificationMessage) => void;
  onProjectNotice: (message: WorkspaceNotificationMessage | null, editor?: boolean) => void;
  onOpenFolder?: () => void;
  onOpenInTerminal?: (target: { cwd?: string; relativePath?: string }) => void;
  onSendToAgent?: (prompt: string, notice?: string) => void;
  onSendAttachmentToAgent?: (payload: CodeReviewAgentHandoffPayload) => void;
  projectSwitcher?: React.ReactNode;
  finderMenu?: FinderMenu;
  revealInFinder?: RevealInFinder;
  copyFinderFiles?: (paths: string[]) => void;
  pasteFinderFiles?: (projectId: string, path: string, token?: string) => Promise<CodePasteResult | undefined>;
  finderPastePreference?: { checked: boolean; toggle: () => void };
  allowDefinitions: boolean;
  eslintAvailability: EslintAvailability;
  activeDatabaseSourceId?: string;
  activeDatabaseSnapshotId?: string;
  codeGraphSourceId?: string;
  codeGraphSnapshotId?: string;
  codeGraph?: CodeGraphPlatform;
  codeTableLinks?: readonly CodeTableLink[];
  extensionsApi?: CodeExtensionPlatform;
  extensionsOffline: boolean;
  syntaxExtensionsOnly: boolean;
  projectsPanel?: React.ReactNode;
  showProjects: boolean;
  setShowProjects: (open: boolean) => void;
  animateFilesIn?: boolean;
  returnToFilesNonce?: number;
}) {
  const { t, formatNumber } = useI18n();
  const visible = useContext(WorkspaceVisibleContext);
  const adaptFiles = useContext(LocalAdaptationEnabled);
  function learnFileAccess(path: string) {
    if (adaptFiles && !path.startsWith("\0")) recordAdaptation({ type: "repository", repoKey: project.key }, "file", path);
  }
  const client = useQueryClient();
  const canCompare = project.git === "ready" || project.git === "noBaseline";
  const [remembered] = useState(() => reviewContexts.get(api)?.get(project.key));
  const [editStore] = useState(() => projectEdits(api, project.key));
  const edits = useSyncExternalStore(editStore.subscribe, editStore.snapshot);
  const editPending = editStore.pending;
  const [discardEdit, setDiscardEdit] = useState<string>();
  const [conflictPath, setConflictPath] = useState<string>();
  const [pendingConflict, setPendingConflict] = useState(false);
  useEffect(() => () => editStore.releaseClean(), [editStore]);
  const [recovery] = useState(() => remembered ? { drafts: remembered.drafts, failed: false } : readRecovery(recoveryScope(project.key)));
  const extensionsKey = codeReviewKeys.extensions(project.id);
  const extensionList = useQuery({
    queryKey: extensionsKey, enabled: Boolean(extensionsApi), retry: false, staleTime: Infinity, networkMode: "always",
    queryFn: () => extensionsApi?.list(project.id) ?? Promise.resolve([]),
  });
  const extensions = extensionsApi ? extensionList.data ?? [] : [];
  const pythonApi = extensionsApi && !syntaxExtensionsOnly ? api.pythonDebug : undefined;
  const pythonReady = extensions.some((extension) => extension.capability === "pythonDebugger" && extension.enabled);
  const python = usePythonDebug(pythonApi, project.id);
  const [syntaxActivity, setSyntaxActivity] = useState<{ path: string; activity: ExtensionActivity }>();
  const onSyntaxActivity = useCallback((path: string, activity: ExtensionActivity) => {
    setSyntaxActivity({ path, activity });
  }, []);
  const [dock, setDock] = useState<ReviewDock | undefined>(remembered?.showNote ? "note" : undefined);
  const dockId = useId();
  const languageApi = allowDefinitions ? api.languageServices : undefined;
  const canSearchContent = api.searchContent !== undefined || api.streamSearchContent !== undefined;
  const languageQuery = useQuery({
    queryKey: codeReviewKeys.languages(project.id),
    enabled: Boolean(languageApi),
    queryFn: () => languageApi?.status(project.id) ?? Promise.resolve({ state: "disabled" as const }),
    refetchInterval: ({ state: { data } }) => {
      if (!data || data.state === "disabled" || data.state === "failed" || data.state === "offline") return false;
      if (data.state === "discovering" || activeLanguageWorkspace(data)) return 350;
      return dock === "languages" && (typeof document === "undefined" || document.hasFocus()) ? 1500 : false;
    },
    retry: false,
  });
  const { mutate: enableLanguages, isPending: enablingLanguages, isError: enableLanguagesFailed } = useMutation({
    mutationFn: () => languageApi?.enable(project.id) ?? Promise.resolve(),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: codeReviewKeys.languages(project.id) });
      void client.invalidateQueries({ queryKey: codeReviewKeys.outlines(project.id) });
    },
  });
  const activeLanguage = activeLanguageWorkspace(languageQuery.data);
  const languageBusy = languageQuery.data?.state === "discovering" || Boolean(activeLanguage);
  const languagePercent = activeLanguage?.progress?.percentage;
  const [findingsFilter, setFindingsFilter] = useState("");
  const [severityFilter, setSeverityFilter] = useState<"all" | CheckFinding["severity"]>("all");
  const [collapsedChecks, setCollapsedChecks] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedFinding, setSelectedFinding] = useState<CheckFinding>();
  const checksScroll = useRef<{ runId: number | undefined; top: number }>({ runId: undefined, top: 0 });
  const isComposingNote = () => document.activeElement instanceof Element
    && Boolean(document.activeElement.closest(".code-review-note-composer, .cm-line-comment-composer"));
  const [watcherFailed, setWatcherFailed] = useState(false);
  const subscribeWorkspaceChanges = api.subscribeWorkspaceChanges;
  const hasNativeWatcher = Boolean(subscribeWorkspaceChanges) && !watcherFailed;
  const changes = useQuery({
    queryKey: codeReviewKeys.changes(project.id),
    queryFn: async () => {
      const snapshot = await api.changes(project.id);
      rememberReviewedComparisons(project.key, snapshot);
      return snapshot;
    },
    refetchOnMount: "always",
    refetchOnWindowFocus: (query) => (query.state.data?.git && !hasNativeWatcher && !isComposingNote() ? "always" : false),
    networkMode: "always",
    retry: false,
  });
  const [refreshingChanges, setRefreshingChanges] = useState(false);
  const [manualRefreshFailed, setManualRefreshFailed] = useState(false);
  const changesBusy = changes.isPending || refreshingChanges;
  const changesFailed = changes.isError && (!changes.data || manualRefreshFailed);
  const checks = useCodeReviewChecks(api, { ...project, baseline: changes.data?.git ? changes.data.git.head ?? changes.data.git.baseline : project.baseline }, eslintAvailability);
  const { run: checkRun, verify: verifyCheck, verifyAll: verifyAllChecks } = checks;
  const filesRefreshing = useIsFetching({ queryKey: codeReviewKeys.directories(project.id) }) > 0;
  const [selectedView, setSelectedView] = useState<ProjectView>(
    focusWorktree ? "changes"
      : filesInitially ? "files"
      : remembered?.view ?? (projectsPanel || !canCompare ? "files" : "changes"),
  );
  const [prevReturnToFilesNonce, setPrevReturnToFilesNonce] = useState(returnToFilesNonce);
  if (returnToFilesNonce !== prevReturnToFilesNonce) {
    setPrevReturnToFilesNonce(returnToFilesNonce);
    if (selectedView !== "files") setSelectedView("files");
  }
  const projectView = (selectedView === "extensions" && !extensionsApi) || (selectedView === "changes" && !canCompare)
    || (selectedView === "search" && !canSearchContent) ? "files" : selectedView;
  const view = projectsPanel && showProjects ? "projects" : projectView;
  const [restoreSelection, setRestoreSelection] = useState<{ paths: readonly string[]; anchor: string }>();
  const indexRowAction = useRef<HTMLButtonElement>(null);
  const [prFix, setPrFix] = useState<FixRequest>();
  const [selectedGitHubTask, setSelectedGitHubTask] = useState<{
    item: GitHubTaskItem;
    binding: GitHubRepoBinding | null;
  } | null>(null);
  const setView = useCallback((next: NavigatorView) => {
    setRestoreSelection(undefined);
    setShowProjects(next === "projects");
    if (next !== "projects") setSelectedView(next);
    if (next !== "tasks") setSelectedGitHubTask(null);
  }, [setShowProjects]);
  const [tabState, setTabState] = useState<CodeTabState | undefined>(() => {
    if (remembered?.tabState) return remembered.tabState;
    if (remembered?.tabs) return createInitialTabState(remembered.tabs, loadPreviewModePreference());
    if (recovery.drafts.size) return createInitialTabState([...recovery.drafts.keys()], loadPreviewModePreference());
    return undefined;
  });
  const closedTabs = useRef<string[]>([]);
  const wordWrap = useCodeReviewLayout(layoutStore, (state) => state.wordWrap);
  const toggleWordWrap = useCodeReviewLayout(layoutStore, (state) => state.toggleWordWrap);
  const [markdownPreviewEnabled, setMarkdownPreviewEnabled] = useState(() => readCodePreviewPreference("markdown"));
  const toggleMarkdownPreview = useCallback(() => {
    setMarkdownPreviewEnabled((current) => {
      const next = !current;
      saveCodePreviewPreference("markdown", next);
      return next;
    });
  }, []);
  const [yamlPreviewEnabled, setYamlPreviewEnabled] = useState(() => readCodePreviewPreference("yaml"));
  const toggleYamlPreview = useCallback(() => {
    setYamlPreviewEnabled((current) => {
      const next = !current;
      saveCodePreviewPreference("yaml", next);
      return next;
    });
  }, []);
  const [selected, setSelected] = useState(remembered?.selected);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(recovery.drafts);
  const draftCount = useRef(remembered?.draftCount ?? drafts.size);
  const [inlineEntry, setInlineEntry] = useState<{ id: number; directory: string; kind: CodeNewEntryKind; renamePath?: string }>();
  const inlineEntryIdRef = useRef(0);
  const inlineEntryReturnFocus = useRef<HTMLElement | null>(null);
  const clearInlineEntry = useCallback(() => {
    inlineEntryIdRef.current += 1;
    inlineEntryReturnFocus.current = null;
    setInlineEntry(undefined);
  }, []);
  const [cutEntry, setCutEntry] = useState<string>();
  const [renameEntry, setRenameEntry] = useState<string>();
  const [deleteEntry, setDeleteEntry] = useState<string>();
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState(false);
  const [discardTabs, setDiscardTabs] = useState<readonly string[]>();
  const [restoreRequest, setRestoreRequest] = useState<{
    indexRevision: string;
    files: (CodeRestoreChanges["files"][number] & { remove: boolean })[];
  }>();
  const restoreIncludesNewFiles = restoreRequest?.files.some(({ remove }) => remove);
  const [filter, setFilter] = useState(remembered?.changesFilter ?? "");
  const [gitScope, setGitScope] = useState<GitReviewScope>("all");
  const [previousReview, setPreviousReview] = useState(false);
  const [statusFilters, setStatusFilters] = useState<ReadonlyMap<string, GitReviewFilter>>(() => remembered?.statusFilters ?? new Map());
  const [comparisonChoices, setComparisonChoices] = useState<ReadonlyMap<string, CodeChangeComparison | null>>(() => remembered?.comparisonChoices ?? new Map());
  const [contentQuery, setContentQuery] = useState(remembered?.contentQuery ?? "");
  const [searchVersion, setSearchVersion] = useState(0);
  const setEditorNotice = useCallback((text: string, tone: WorkspaceNotificationMessage["tone"] = "warning") => {
    onProjectNotice(text ? { text, tone } : null, true);
  }, [onProjectNotice]);
  const quickOpenRequestId = useRef(1);
  const [quickOpen, setQuickOpen] = useState<{ findInFile: boolean; mode: "files" | "content"; requestId: number } | undefined>(
    quickOpenInitially ? { findInFile: false, mode: "files", requestId: 1 } : undefined,
  );
  const workingSetFiles = useWorkingSetFiles(
    project.id,
    activeDatabaseSourceId,
    codeTableLinks,
    adaptFiles && Boolean(quickOpen),
  );
  const [recentFiles, setRecentFiles] = useState(remembered?.recent ?? []);
  const [reveal, setReveal] = useState<{ path: string }>();
  const contextMenu = useCodeContextMenu();
  const [modes, setModes] = useState<ReadonlyMap<string, ReadingMode>>(() => remembered?.modes ?? new Map());
  const [markdownViews, setMarkdownViews] = useState<ReadonlyMap<string, "preview" | "source">>(() => remembered?.markdownViews ?? new Map());
  const [lineCommentRevision, setLineCommentRevision] = useState(0);
  useEffect(() => {
    const sync = () => setLineCommentRevision((current) => current + 1);
    window.addEventListener(LINE_COMMENTS_CHANGED_EVENT, sync);
    return () => window.removeEventListener(LINE_COMMENTS_CHANGED_EVENT, sync);
  }, []);
  const [externalFiles, setExternalFiles] = useState<ReadonlyMap<string, CodeDefinitionTarget>>(() => new Map());
  const [returnPoints, setReturnPoints] = useState<ReturnPoint[]>([]);
  const [arrival, setArrival] = useState<{ key: string; destination: DefinitionArrival }>();
  const [definitionDialog, setDefinitionDialog] = useState<DefinitionDialog>();
  const definitionVersion = useRef(0);
  const positions = useRef(remembered?.positions ?? new Map<string, ReadingPosition>());
  const readPosition = useCallback((key: string) => positions.current.get(key), []);
  const savePosition = useCallback((key: string, position: ReadingPosition) => { positions.current.set(key, position); }, []);
  const [showHidden, setShowHidden] = useState(remembered?.showHidden ?? false);
  const [compactFolders, toggleCompactFolders] = useFileViewPreference(compactFoldersKey, true);
  const [autoSave, toggleAutoSave] = useFileViewPreference("nodalstudio:code-review:auto-save", true);
  const [hideGitIgnored, toggleHideGitIgnored] = useFileViewPreference(hideGitIgnoredKey, false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => remembered?.expanded ?? new Set());
  const [noteRevision, setNoteRevision] = useState(0);
  useEffect(() => {
    const sync = () => setNoteRevision((current) => current + 1);
    window.addEventListener(REVIEW_NOTES_CHANGED_EVENT, sync);
    return () => window.removeEventListener(REVIEW_NOTES_CHANGED_EVENT, sync);
  }, []);
  const activityBar = useRef<HTMLElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLElement>(null);
  const readerRef = useRef<CodeReaderHandle>(null);
  const refreshVerifyAbort = useRef<AbortController | null>(null);
  const pendingFocus = useRef<"list" | "filter" | "search" | "tab" | "checks" | "note" | undefined>(undefined);
  const changed = changes.data?.files ?? noChanges;
  const git = changes.data?.git;
  const indexRevision = git?.indexRevision;
  const lastIndexRevision = useRef(indexRevision);
  useEffect(() => {
    if (lastIndexRevision.current && indexRevision && lastIndexRevision.current !== indexRevision) {
      void client.invalidateQueries({ queryKey: codeReviewKeys.directories(project.id) });
      void client.invalidateQueries({
        queryKey: codeReviewKeys.files(project.id),
        predicate: ({ queryKey }) => queryKey[4] === false,
      });
    }
    lastIndexRevision.current = indexRevision;
  }, [client, indexRevision, project.id]);
  const worktrees = git?.worktrees;
  const modernChanges = Boolean(worktrees);
  const branch = api.branchFile ? changes.data?.branchChanges : undefined;
  // Resolve once, against the destination checkout. Manual tab choices must survive later Git refreshes.
  const autoPath = typeof requestedView === "string" ? null : requestedView.autoPath;
  const autoReady = autoPath && worktrees?.some(item => item.current && item.path === autoPath);
  const changesView = typeof requestedView === "string" ? requestedView
    : autoReady && !changesInScope(changes.data, "all").length && branch?.files.length ? "branch" : "local";
  useEffect(() => {
    if (autoReady && !changes.isFetching) onChangesView(changesView);
  }, [autoReady, changes.isFetching, changesView, onChangesView]);
  const reviewing = view === "changes" || view === "comments";
  const branchView = reviewing && !activePrDiff && changesView === "branch" ? branch : undefined;
  const previousAvailable = Boolean(changes.data?.previousFiles && changes.data.previousStaged);
  const historical = reviewing && !activePrDiff && previousReview && previousAvailable && !branchView;
  const branchReviewKey = branchView ? branchScopeKey(project.key, branchView.target, git?.branch, branchView.head) : undefined;
  // Retain only explicit status filters in this project session. Never carry
  // them over to a different checkout, branch, PR or previous review.
  const filterScope = JSON.stringify([worktrees?.find(w => w.current)?.path, git?.branch,
    branchView ? ["branch", branchView.target] : historical ? "previous" : gitScope]);
  const reviewFilter = activePrDiff ? "all" : statusFilters.get(filterScope) ?? "all";
  function setReviewFilter(next: GitReviewFilter) {
    setStatusFilters(current => {
      const updated = new Map(current);
      updated.delete(filterScope);
      if (next !== "all") updated.set(filterScope, next);
      if (updated.size > 12) updated.delete(updated.keys().next().value!);
      return updated;
    });
  }
  const localChanges = useMemo(() => changesInScope(changes.data, gitScope), [changes.data, gitScope]);
  const previousChanges = useMemo(() => changes.data?.previousStaged
    ? changesInScope({ ...changes.data, staged: changes.data.previousStaged }, "all") : noChanges, [changes.data]);
  const scoped = branchView?.files ?? (historical ? previousChanges : localChanges);
  const allScoped = useMemo(() => changesInScope(changes.data, "all"), [changes.data]);
  const impactRevision = useMemo(() => {
    const entries = changes.data?.unstaged ?? changes.data?.files ?? [];
    return JSON.stringify([entries.map(({ path, kind, evidence }) => [path, kind, evidence]),
      entries.some((entry) => !entry.evidence) || changes.data?.limited ? searchVersion : null]);
  }, [changes.data, searchVersion]);
  const checkChanges = branchView || historical || activePrDiff || editPending ? undefined
    : gitScope === "all" ? changes.data : changes.data && { ...changes.data, files: localChanges };
  const byScope = useMemo(() => ({
    staged: new Map((historical ? changes.data?.previousStaged : changes.data?.staged)?.map((entry) => [entry.path, entry] as const)),
    unstaged: new Map(changes.data?.unstaged?.map((entry) => [entry.path, entry] as const)),
  }), [changes.data, historical]);
  const changedPaths = useMemo(() => indexChangedPaths(modernChanges ? allScoped : changed), [allScoped, changed, modernChanges]);
  const firstChange = (branchView?.files ?? (historical ? previousChanges : allScoped))[0]?.path;
  if (tabState === undefined && firstChange) setTabState(createInitialTabState([firstChange], loadPreviewModePreference()));
  const currentTabState = useMemo(
    () => tabState ?? createInitialTabState([], loadPreviewModePreference()),
    [tabState],
  );
  const openTabs = useMemo(() => visualTabOrder(currentTabState), [currentTabState]);
  const active = selected && openTabs.includes(selected) ? selected : openTabs[0];
  const activeDraft = active ? drafts.get(active) : undefined;
  const selectedComparison = active ? comparisonChoices.get(active) : undefined;
  const stagedVersion = active ? byScope.staged.get(active) : undefined;
  const unstagedVersion = active ? byScope.unstaged.get(active) : undefined;
  const combinedChange = (historical ? changes.data?.previousFiles : changed)?.find((entry) => entry.path === active);
  const change = branchView ? branchView.files.find((entry) => entry.path === active)
    : selectedComparison === null ? combinedChange
      : (selectedComparison === "staged" ? stagedVersion ?? unstagedVersion : unstagedVersion ?? stagedVersion) ?? combinedChange;
  const readingMode = (active && modes.get(active)) || (change ? "diff" : "source");
  const dependency = active ? externalFiles.get(active) : undefined;
  const localSource = api.saveEdit && readingMode === "source" && !dependency && !branchView && !historical && !activePrDiff && !activeDraft;
  const revealEntry = revealInFinder ? (path: string) => revealInFinder({ kind: "entry", projectId: project.id, path }) : undefined;
  const revealFileInFinder = (path: string, external?: CodeDefinitionTarget) => {
    if (!external) return revealEntry ? () => revealEntry(path) : undefined;
    if (revealInFinder && external.sourceId && external.path.startsWith("/")) {
      const sourceId = external.sourceId;
      return () => revealInFinder({ kind: "dependency", projectId: project.id, sourceId });
    }
  };
  const pythonFile = !dependency && !activeDraft && active?.endsWith(".py") ? active : undefined;
  const pausedFrame = python.paused?.frames.find((frame) => frame.id === python.paused?.selected);
  const pythonLines = pythonFile ? python.breakpoints[pythonFile] : undefined;
  const pythonVerified = pythonFile ? python.verified[pythonFile] : undefined;
  const pythonPausedLine = pythonFile && pausedFrame?.path === pythonFile ? pausedFrame.line : undefined;
  const pythonToggle = python.toggle;
  const debugSource = useMemo(() => (pythonApi && pythonReady && !extensionsOffline && pythonFile ? {
    lines: pythonLines ?? [],
    verified: pythonVerified ?? [],
    paused: pythonPausedLine,
    toggle: (line: number) => pythonToggle(pythonFile, line),
  } : undefined), [extensionsOffline, pythonApi, pythonFile, pythonLines, pythonPausedLine, pythonReady, pythonToggle, pythonVerified]);
  const openPausedFrame = useRef<(frame: { path: string; line: number }) => void>(() => {});
  useEffect(() => {
    const frame = python.paused?.frames.find((item) => item.id === python.paused?.selected);
    if (frame?.path && frame.line >= 1) openPausedFrame.current({ path: frame.path, line: frame.line });
  }, [python.paused]);

  const protection = useCodeProtection({
    api, scope: recoveryScope(project.key), projectId: project.id, drafts, store: editStore, failed: recovery.failed, notice: onGlobalNotice,
    pendingConflict: Boolean(conflictPath && pendingConflict),
    closeSaved: (key) => closeTabs([key], true, { includePinned: true }),
  });

  useLayoutEffect(() => {
    if (filesInitially) sidebar.current?.querySelector<HTMLButtonElement>("[data-code-project-switcher]")?.focus({ preventScroll: true });
  }, [filesInitially]);

  useLayoutEffect(() => {
    if (focusWorktree && modernChanges) sidebar.current?.querySelector<HTMLElement>(".code-worktree-switcher > summary")?.focus({ preventScroll: true });
  }, [focusWorktree, modernChanges]);

  useLayoutEffect(() => {
    let contexts = reviewContexts.get(api);
    if (!contexts) {
      contexts = new Map();
      reviewContexts.set(api, contexts);
    }
    const localTabs = tabState?.tabs.filter((path) => !path.startsWith("\0") || drafts.has(path));
    const savedTabState = tabState && localTabs
      ? closeTabsInState(tabState, tabState.tabs.filter((p) => !localTabs.includes(p)), { includePinned: true }).nextState
      : firstChange ? createInitialTabState([firstChange], loadPreviewModePreference()) : undefined;
    contexts.set(project.key, {
      tabs: localTabs ?? (firstChange ? [firstChange] : undefined),
      tabState: savedTabState,
      selected: active && (!active.startsWith("\0") || drafts.has(active)) ? active : undefined,
      drafts,
      draftCount: draftCount.current,
      view: projectView,
      expanded,
      modes,
      markdownViews,
      comparisonChoices,
      positions: positions.current,
      recent: recentFiles,
      contentQuery,
      changesFilter: filter,
      statusFilters,
      showHidden,
      showNote: dock === "note" && Boolean(active),
    });
  }, [active, api, comparisonChoices, contentQuery, dock, drafts, expanded, filter, firstChange, markdownViews, modes, project.key, projectView, recentFiles, showHidden, statusFilters, tabState]);

  useEffect(() => {
    const file = checkRun?.files.find((item) => item.target.path === active && item.status === "checked");
    if (file && checkRun?.status === "finished") void verifyCheck(file, checkRun);
  }, [active, dock, readingMode, checkRun, verifyCheck]);

  useLayoutEffect(() => () => { definitionVersion.current += 1; }, [active, readingMode]);

  const setReadingMode = (path: string, mode: ReadingMode) => setModes((current) => {
    if (current.get(path) === mode) return current;
    return new Map(current).set(path, mode);
  });

  const openContentQuickOpen = () => {
    if (!api.paths && !canSearchContent) return;
    const modals = document.querySelectorAll("dialog[open], [aria-modal='true']");
    if (modals.length > 0) {
      if (!quickOpen) return;
      if (Array.from(modals).some((el) => !el.querySelector("[data-code-quick-open-modal]"))) return;
    }
    const nextRequestId = quickOpenRequestId.current + 1;
    quickOpenRequestId.current = nextRequestId;
    setQuickOpen({
      findInFile: Boolean(readerRef.current || detail.current?.querySelector("[data-code-find]")),
      mode: canSearchContent ? "content" : "files",
      requestId: nextRequestId,
    });
  };

  useContentSearchShortcut(visible, openContentQuickOpen);

  useEffect(() => {
    if (!visible) return;
    let frame = 0;
    const showQuickOpen = () => {
      if (api.paths) {
        const nextRequestId = quickOpenRequestId.current + 1;
        quickOpenRequestId.current = nextRequestId;
        setQuickOpen({
          findInFile: Boolean(readerRef.current || detail.current?.querySelector("[data-code-find]")),
          mode: "files",
          requestId: nextRequestId,
        });
      } else if (view === "projects") {
        setSidebarOpen(true);
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => sidebar.current?.querySelector<HTMLInputElement>("[data-code-project-filter]")?.focus());
      }
    };
    const cycle = (event: globalThis.KeyboardEvent) => {
      const direction = controlTabDirection(event, openTabs.length);
      if (quickOpen || !direction) return;
      if (document.querySelector("dialog[open], [aria-modal=true]")) return;
      event.preventDefault();
      const current = active ? openTabs.indexOf(active) : 0;
      const path = openTabs[(current + direction + openTabs.length) % openTabs.length];
      definitionVersion.current += 1;
      setDefinitionDialog(undefined);
      pendingFocus.current = "tab";
      setTabState((prev) => openTabInState(prev ?? currentTabState, path));
      setSelected(path);
      setEditorNotice("");
    };
    window.addEventListener("nodalstudio:code-quick-open", showQuickOpen);
    window.addEventListener("keydown", cycle);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("nodalstudio:code-quick-open", showQuickOpen);
      window.removeEventListener("keydown", cycle);
    };
  }, [active, api, currentTabState, openTabs, quickOpen, setEditorNotice, setSidebarOpen, view, visible]);

  useLayoutEffect(() => {
    if (!visible || !pendingFocus.current) return;
    const focus = pendingFocus.current;
    const target = focus === "tab" ? detail.current?.querySelector<HTMLElement>(".code-review-tabs [aria-current]")
      : focus === "checks" ? detail.current?.querySelector<HTMLElement>(".code-checks-filters input")
      : focus === "note" ? detail.current?.querySelector<HTMLTextAreaElement>(".code-review-note-composer textarea")
      : focus === "filter" ? sidebar.current?.querySelector<HTMLElement>("input[type=search]")
      : focus === "search" ? sidebar.current?.querySelector<HTMLElement>("[data-code-content-field]")
      : list.current?.querySelector<HTMLElement>("[data-code-row]") ?? activityBar.current?.querySelector<HTMLElement>("button[aria-pressed=true]");
    if (!target) return;
    pendingFocus.current = undefined;
    target.focus();
  }, [active, dock, sidebarOpen, view, openTabs.length, changed.length, visible]);

  const focusProjectSearch = useCallback(() => {
    if (!canSearchContent) return false;
    const input = sidebarOpen && sidebar.current?.querySelector<HTMLInputElement>("[data-code-content-field]");
    if (input) input.focus();
    else {
      pendingFocus.current = "search";
      setSidebarOpen(true);
      setView("search");
    }
    return true;
  }, [canSearchContent, setSidebarOpen, setView, sidebarOpen]);

  useEffect(() => {
    if (!visible) return;
    function find() {
      if (readerRef.current) {
        readerRef.current.openFind();
        return;
      }
      const action = detail.current?.querySelector<HTMLButtonElement>("[data-code-find]");
      if (action) {
        action.click();
        return;
      }
      if (focusProjectSearch()) return;
      if (!canCompare || changed.length === 0) {
        const row = view === "files" && sidebarOpen && list.current?.querySelector<HTMLButtonElement>("[data-code-row]");
        if (row) row.focus();
        else { pendingFocus.current = "list"; setSidebarOpen(true); setView("files"); }
        return;
      }
      const filterField = sidebar.current?.querySelector<HTMLInputElement>("input[type=search]");
      if (sidebarOpen && filterField) filterField.focus();
      else {
        pendingFocus.current = "filter";
        setSidebarOpen(true);
        setView("changes");
      }
    }
    window.addEventListener("nodalstudio:code-find", find);
    return () => window.removeEventListener("nodalstudio:code-find", find);
  }, [canCompare, changed.length, focusProjectSearch, setSidebarOpen, setView, sidebarOpen, view, visible]);

  const { refetch } = changes;
  const projectId = project.id;
  function selectComparison(path: string, comparison: CodeChangeComparison | null) {
    setComparisonChoices((current) => new Map(current).set(path, comparison));
  }
  const baselineMutation = useMutation({
    networkMode: "always",
    onMutate: () => client.cancelQueries({ queryKey: codeReviewKeys.changes(projectId) }),
    mutationFn: () => api.updateBaseline!(projectId),
    onSuccess: (result) => {
      rememberReviewedComparisons(project.key, result);
      setPreviousReview(false);
      client.setQueryData(codeReviewKeys.changes(projectId), result);
      void client.invalidateQueries({ queryKey: codeReviewKeys.files(projectId) });
    },
    onError: () => onProjectNotice({ text: t("codeReview.gitReview.baselineUnavailable"), tone: "error" }),
  });
  const indexMutation = useMutation({
    networkMode: "always",
    onMutate: () => onProjectNotice(null),
    mutationFn: (input: (CodeIndexChange & { hunkIds?: string[] }) | { all: true; comparison: CodeChangeComparison; indexRevision: string }) => {
      if ("all" in input) return api.changeAllIndex!(projectId, input.comparison, input.indexRevision);
      const { hunkIds, ...entry } = input;
      return hunkIds ? api.stageHunks!(projectId, entry, hunkIds) : api.changeIndex!(projectId, entry);
    },
    onSuccess: (_, input) => {
      if (!("path" in input)) {
        setComparisonChoices(new Map());
        setRestoreSelection(undefined);
        onProjectNotice({
          text: t(input.comparison === "staged" ? "codeReview.gitReview.unstagedAllNotice" : "codeReview.gitReview.stagedAllNotice"),
          tone: "success",
        });
        return;
      }
      selectComparison(input.path, input.hunkIds || input.comparison === "staged" ? "unstaged" : "staged");
      setRestoreSelection((current) => {
        if (!current || (current.anchor !== input.path && !current.paths.includes(input.path))) return current;
        const paths = current.paths.filter((path) => path !== input.path);
        return paths.length ? { paths, anchor: current.anchor === input.path ? paths[0] : current.anchor } : undefined;
      });
      onProjectNotice({
        text: t(input.hunkIds ? "codeReview.gitReview.hunksStaged"
          : input.comparison === "staged" ? "codeReview.gitReview.unstagedNotice" : "codeReview.gitReview.stagedNotice"),
        tone: "success",
      });
    },
    onError: (error) => {
      const code = error instanceof Error ? error.message : String(error);
      const messages = new Map<string, "stale" | "locked" | "unsupported" | "conflict">([
        ["codeReviewStale", "stale"], ["codeReviewIndexLocked", "locked"],
        ["codeReviewIndexUnsupported", "unsupported"], ["codeReviewIndexConflict", "conflict"],
      ]);
      onProjectNotice({ text: t(`codeReview.gitReview.${messages.get(code) ?? "unavailable"}`), tone: "error" });
    },
    onSettled: async () => {
      await refetch();
      void client.invalidateQueries({ queryKey: codeReviewKeys.files(projectId) });
    },
  });
  const { isPending: indexPending, isSuccess: indexSucceeded, variables: indexInput } = indexMutation;
  useLayoutEffect(() => {
    const action = indexRowAction.current;
    if (!action || indexPending || !indexInput || !("path" in indexInput)) return;
    indexRowAction.current = null;
    if (view !== "changes" || historical || branchView) return;
    const focused = document.activeElement;
    if (focused && focused !== action && focused !== document.body) return;

    const other = indexInput.comparison === "staged" ? "unstaged" : "staged";
    const matching = [...(list.current?.querySelectorAll<HTMLButtonElement>("button[data-change-path]") ?? [])]
      .filter((row) => row.dataset.changePath === indexInput.path);
    const row = matching.find((item) => item.dataset.changeComparison === (indexSucceeded ? other : indexInput.comparison))
      ?? matching[0];
    const target = row?.closest("details:not([open])")?.querySelector<HTMLElement>(":scope > summary")
      ?? row ?? sidebar.current?.querySelector<HTMLElement>("input[type=search]")
      ?? activityBar.current?.querySelector<HTMLElement>('button[aria-pressed="true"]');
    target?.focus();
  }, [branchView, historical, indexInput, indexPending, indexSucceeded, view]);
  const restoreMutation = useMutation({
    networkMode: "always",
    onMutate: () => onProjectNotice(null),
    mutationFn: (input: CodeRestoreChanges) => api.restoreFiles!(projectId, input),
    onSuccess: ({ restored }, { files }) => {
      setRestoreSelection(undefined);
      const complete = restored === files.length;
      onProjectNotice({
        text: t(complete ? "codeReview.gitReview.restoreDone" : "codeReview.gitReview.restorePartial", { restored, total: files.length }),
        tone: complete ? "success" : "warning",
      });
    },
    onError: (error) => {
      const code = error instanceof Error ? error.message : String(error);
      onProjectNotice({
        text: t(code === "codeReviewStale" ? "codeReview.gitReview.stale"
          : code === "codeReviewIndexLocked" ? "codeReview.gitReview.locked"
            : code === "codeReviewIndexUnsupported" ? "codeReview.gitReview.restoreUnsupported" : "codeReview.gitReview.restoreFailed"),
        tone: "error",
      });
    },
    onSettled: async () => {
      await refetch();
      void client.invalidateQueries({ queryKey: codeReviewKeys.files(projectId) });
      void client.invalidateQueries({ queryKey: codeReviewKeys.directories(projectId) });
      void client.invalidateQueries({ queryKey: codeReviewKeys.paths(projectId) });
    },
  });
  const [gitSyncAction, setGitSyncAction] = useState<CodeGitSyncAction>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [uncertainCommit, setUncertainCommit] = useState(false);
  const [gitDivergedNotice, setGitDivergedNotice] = useState<string | null>(null);
  const [gitMoreMenuAnchor, setGitMoreMenuAnchor] = useState<HTMLButtonElement>();
  const gitSyncInFlightRef = useRef(false);
  const workspaceDisposedRef = useRef(false);
  const canRemoteGitSync = Boolean(!offlineMode && gitNetworkCliAvailable !== false && git?.canSyncRemote);

  const invalidateAfterGitChange = useCallback(async () => {
    await refetch();
    void client.invalidateQueries({ queryKey: codeReviewKeys.files(projectId) });
    void client.invalidateQueries({ queryKey: codeReviewKeys.directories(projectId) });
    void client.invalidateQueries({ queryKey: codeReviewKeys.paths(projectId) });
  }, [client, projectId, refetch]);

  const formatGitSyncError = useCallback((err: unknown): { text: string; diverged?: boolean } => {
    const raw = err instanceof Error ? err.message : String(err);
    if (raw === "codeReviewStale") {
      return { text: t("codeReview.gitSync.branchChanged") };
    }
    if (raw.startsWith("git_push_target_unclear::")) {
      return { text: t("codeReview.gitSync.pushTargetUnclear") };
    }
    if (raw.startsWith("git_commit_policy_unavailable::")) {
      return { text: t("codeReview.gitSync.commitPolicyUnavailable") };
    }
    if (raw.startsWith("git_commit_result_unavailable::")) return { text: t("codeReview.gitSync.unknownResult") };
    if (raw.startsWith("git_commit_tree_changed::")) {
      return { text: t("codeReview.gitSync.unexpectedTree", { sha: raw.split("::")[1].slice(0, 10) }) };
    }
    if (raw.startsWith("git_commit_incomplete::")) return { text: t("codeReview.gitSync.incomplete") };
    if (raw === "codeReviewIndexLocked") return { text: t("codeReview.gitReview.locked") };
    if (raw === "codeReviewIndexUnavailable" || raw === "codeReviewUnavailable") return { text: t("codeReview.gitReview.unavailable") };
    if (raw === "codeReviewIndexUnsupported") return { text: t("codeReview.gitReview.unsupported") };
    if (raw.startsWith("git_dirty_worktree::")) {
      return { text: t("codeReview.gitSync.dirtyWorktree") };
    }
    if (raw.startsWith("git_diverged::")) {
      return { text: t("codeReview.gitSync.divergedPrompt"), diverged: true };
    }
    if (raw.startsWith("git_pull_conflict::")) {
      return { text: t("codeReview.gitSync.conflictAborted"), diverged: true };
    }
    if (raw.startsWith("git_commit_empty_message::")) {
      return { text: t("codeReview.gitSync.commitEmptyMessage") };
    }
    if (raw.startsWith("git_commit_nothing_staged::")) {
      return { text: t("codeReview.gitSync.commitNothingStaged") };
    }
    if (raw.startsWith("git_commit_identity_missing::")) {
      return { text: t("codeReview.gitSync.commitIdentityMissing") };
    }
    if (raw.startsWith("git_commit_conflicts::")) {
      return { text: t("codeReview.gitSync.commitConflicts") };
    }
    if (raw.startsWith("git_undo_no_commits::")) {
      return { text: t("codeReview.gitSync.undoNoCommits") };
    }
    if (raw.startsWith("git_undo_root_commit::")) {
      return { text: t("codeReview.gitSync.undoRootCommit") };
    }
    if (raw.startsWith("git_undo_merge_commit::")) {
      return { text: t("codeReview.gitSync.undoMergeCommit") };
    }
    const detail = raw.includes("::") ? raw.slice(raw.indexOf("::") + 2) : raw;
    return { text: detail || t("settings.operationFailed") };
  }, [t]);

  const handleGitFetch = useCallback(async (silent = false) => {
    if (!api.gitFetch || !canRemoteGitSync || gitSyncInFlightRef.current) return;
    gitSyncInFlightRef.current = true;
    lastAutoFetchByProject.set(projectId, Date.now());
    if (!silent) onProjectNotice(null);
    setGitSyncAction("fetch");
    try {
      const result = await api.gitFetch(projectId);
      if (workspaceDisposedRef.current) return;
      setGitDivergedNotice(null);
      await refetch();
      if (!silent && !workspaceDisposedRef.current) {
        onProjectNotice({ text: t("codeReview.gitSync.fetched", { remote: result.remote }), tone: "success" });
      }
    } catch (err) {
      if (!workspaceDisposedRef.current) {
        onProjectNotice(silent
          ? { text: t("codeReview.gitSync.fetchFailed"), tone: "warning" }
          : { text: formatGitSyncError(err).text, tone: "error" });
      }
    } finally {
      gitSyncInFlightRef.current = false;
      if (!workspaceDisposedRef.current) setGitSyncAction(null);
    }
  }, [api, canRemoteGitSync, formatGitSyncError, onProjectNotice, projectId, refetch, t]);

  const handleGitPull = useCallback(async (strategy: "ff_only" | "rebase" = "ff_only") => {
    if (!api.gitPull || !canRemoteGitSync || gitSyncInFlightRef.current) return;
    if (editStore.pending || pendingCodeWork()) return setEditorNotice(t("codeReview.edit.pending"));
    gitSyncInFlightRef.current = true;
    onProjectNotice(null);
    setGitSyncAction("pull");
    try {
      const result = await changeCodeProject(() => api.gitPull!(projectId, strategy));
      if (workspaceDisposedRef.current) return;
      setGitDivergedNotice(null);
      await invalidateAfterGitChange();
      if (!workspaceDisposedRef.current) {
        onProjectNotice({
          text: t("codeReview.gitSync.pulled", { branch: result.branch ?? git?.branch ?? "HEAD" }),
          tone: "success",
        });
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.startsWith("git_pull_autostash_conflict::")) {
        await invalidateAfterGitChange();
        if (!workspaceDisposedRef.current) {
          setGitDivergedNotice(null);
          onProjectNotice({ text: t("codeReview.gitSync.autostashConflict"), tone: "warning" });
        }
        return;
      }
      if (!workspaceDisposedRef.current) {
        const parsed = formatGitSyncError(err);
        if (parsed.diverged) {
          setGitDivergedNotice(parsed.text);
        }
        onProjectNotice({ text: parsed.text, tone: "error" });
      }
    } finally {
      gitSyncInFlightRef.current = false;
      if (!workspaceDisposedRef.current) setGitSyncAction(null);
    }
  }, [editStore, setEditorNotice, api, canRemoteGitSync, formatGitSyncError, git?.branch, invalidateAfterGitChange, onProjectNotice, projectId, t]);

  const handleGitPush = useCallback(async () => {
    if (!api.gitPush || !canRemoteGitSync || !git?.branch || !git.head || gitSyncInFlightRef.current) return;
    gitSyncInFlightRef.current = true;
    onProjectNotice(null);
    setGitSyncAction("push");
    try {
      const result = await api.gitPush(projectId, git.branch, git.head);
      if (workspaceDisposedRef.current) return;
      setGitDivergedNotice(null);
      await refetch();
      if (!workspaceDisposedRef.current) {
        onProjectNotice({
          text: t("codeReview.gitSync.pushed", { branch: result.branch ?? git.branch, remote: result.remote }),
          tone: "success",
        });
      }
    } catch (err) {
      if (!workspaceDisposedRef.current) {
        const parsed = formatGitSyncError(err);
        onProjectNotice({ text: parsed.text, tone: "error" });
      }
    } finally {
      gitSyncInFlightRef.current = false;
      if (!workspaceDisposedRef.current) setGitSyncAction(null);
    }
  }, [api, canRemoteGitSync, formatGitSyncError, git?.branch, git?.head, onProjectNotice, projectId, refetch, t]);

  const handleGitSwitchBranch = useCallback(async (branchName: string, create = false) => {
    if (!api.gitSwitchBranch || gitSyncInFlightRef.current) return;
    if (editStore.pending || pendingCodeWork()) return setEditorNotice(t("codeReview.edit.pending"));
    gitSyncInFlightRef.current = true;
    onProjectNotice(null);
    setGitSyncAction("branch");
    try {
      const result = await changeCodeProject(() => api.gitSwitchBranch!(projectId, branchName, create));
      if (workspaceDisposedRef.current) return;
      setGitDivergedNotice(null);
      await invalidateAfterGitChange();
      if (!workspaceDisposedRef.current) {
        onProjectNotice({ text: t("codeReview.gitSync.switchedBranch", { branch: result.branch }), tone: "success" });
      }
    } catch (err) {
      if (!workspaceDisposedRef.current) {
        const parsed = formatGitSyncError(err);
        onProjectNotice({ text: parsed.text, tone: "error" });
      }
    } finally {
      gitSyncInFlightRef.current = false;
      if (!workspaceDisposedRef.current) setGitSyncAction(null);
    }
  }, [editStore, setEditorNotice, api, formatGitSyncError, invalidateAfterGitChange, onProjectNotice, projectId, t]);

  const handleGitCommit = useCallback(async (pushAfter: boolean, indexRevision: string): Promise<boolean> => {
    const message = commitMessage.trim();
    if (!api.gitCommit || !message || gitSyncInFlightRef.current) return false;
    gitSyncInFlightRef.current = true;
    setGitSyncAction("commit");
    let committed: { shortSha: string; summary: string; branch?: string | null } | null = null;
    try {
      const result = await api.gitCommit(projectId, message, indexRevision);
      if (workspaceDisposedRef.current) return true;
      committed = result;
      setCommitMessage("");
      setGitDivergedNotice(null);
      await invalidateAfterGitChange();
      if (workspaceDisposedRef.current) return true;

      const pushBranch = result.branch;
      if (pushAfter && api.gitPush && canRemoteGitSync && pushBranch) {
        setGitSyncAction("push");
        const pushResult = await api.gitPush(projectId, pushBranch, result.commitSha);
        if (workspaceDisposedRef.current) return true;
        await refetch();
        if (!workspaceDisposedRef.current) {
          onGlobalNotice?.({
            tone: "success",
            text: t("codeReview.gitSync.committedAndPushed", {
              sha: result.shortSha,
              remote: pushResult.remote,
              branch: pushResult.branch ?? pushBranch,
            }),
          });
        }
      } else if (!workspaceDisposedRef.current) {
        onGlobalNotice?.({
          tone: "success",
          text: t("codeReview.gitSync.committed", {
            sha: result.shortSha,
            summary: result.summary,
          }),
        });
      }
      return true;
    } catch (err) {
      if (!workspaceDisposedRef.current) {
        const code = err instanceof Error ? err.message : String(err);
        const parsed = code === "codeReviewStale" && !committed
          ? { text: t("codeReview.gitSync.snapshotChanged") }
          : formatGitSyncError(err);
        if (!committed && code.startsWith("git_commit_result_unavailable::")) setUncertainCommit(true);
        else onGlobalNotice?.({
          text: committed
            ? `${t("codeReview.gitSync.committed", { sha: committed.shortSha, summary: committed.summary })} · ${parsed.text}`
            : parsed.text,
          tone: "error",
        });
      }
      if (!workspaceDisposedRef.current) await invalidateAfterGitChange();
      return Boolean(committed);
    } finally {
      gitSyncInFlightRef.current = false;
      if (!workspaceDisposedRef.current) setGitSyncAction(null);
    }
  }, [api, canRemoteGitSync, commitMessage, formatGitSyncError, invalidateAfterGitChange, onGlobalNotice, projectId, refetch, t]);

  const handleGitUndoCommit = useCallback(async () => {
    if (!api.gitUndoCommit || !git?.head || gitSyncInFlightRef.current) return;
    gitSyncInFlightRef.current = true;
    setGitSyncAction("undo");
    try {
      const result = await api.gitUndoCommit(projectId, git.branch, git.head);
      if (workspaceDisposedRef.current) return;
      setGitDivergedNotice(null);
      if (result.message) {
        setCommitMessage((current) => (current.trim() ? current : result.message));
      }
      await invalidateAfterGitChange();
      if (!workspaceDisposedRef.current) {
        onGlobalNotice?.({
          tone: "success",
          text: t("codeReview.gitSync.undidCommit", { sha: result.shortSha }),
        });
      }
    } catch (err) {
      if (!workspaceDisposedRef.current) {
        const parsed = formatGitSyncError(err);
        onGlobalNotice?.({ text: parsed.text, tone: "error" });
      }
    } finally {
      gitSyncInFlightRef.current = false;
      if (!workspaceDisposedRef.current) setGitSyncAction(null);
    }
  }, [api, formatGitSyncError, git?.branch, git?.head, invalidateAfterGitChange, onGlobalNotice, projectId, t]);

  useEffect(() => {
    if (!visible || (view !== "changes" && view !== "files") || !canRemoteGitSync || !api.gitFetch || gitMoreMenuAnchor) return;
    if (Date.now() - (lastAutoFetchByProject.get(projectId) ?? 0) < AUTO_FETCH_COOLDOWN_MS) return;
    const timer = setTimeout(() => { void handleGitFetch(true); }, 0);
    return () => clearTimeout(timer);
  }, [api, canRemoteGitSync, gitMoreMenuAnchor, handleGitFetch, projectId, view, visible]);

  const gitBusy = changesBusy || indexMutation.isPending || baselineMutation.isPending || restoreMutation.isPending || gitSyncAction !== null;
  const watchGit = !hasNativeWatcher && canCompare && view === "changes" && sidebarOpen && !worktreeBusy && !gitBusy;
  const gitRevision = api.gitRevision;
  const changesCoalesceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const changesRescheduleRef = useRef(false);
  const deferredChangesRefreshRef = useRef(false);
  const pendingHiddenEventRef = useRef<CodeWorkspaceChangeEvent | null>(null);

  const invalidateDirectories = useCallback((dirs: readonly string[], options?: { all?: boolean; subtreePrefixes?: readonly string[]; dirtyFiles?: readonly string[] }) => {
    const ruleDirs = (options?.dirtyFiles ?? []).filter((path) => basename(path) === ".gitignore").map(folderName);
    if (!options?.all && !dirs.length && !ruleDirs.length && !options?.subtreePrefixes?.length) return;
    void client.invalidateQueries({ queryKey: codeReviewKeys.paths(projectId) });
    void client.invalidateQueries({ queryKey: codeReviewKeys.contentRoot(projectId) });
    if (options?.all || ruleDirs.includes("")) {
      void client.invalidateQueries({ queryKey: codeReviewKeys.directories(projectId) });
      return;
    }
    const targets = new Set<string>();
    const compactAncestors = new Set<string>();
    for (const raw of [...dirs, ...ruleDirs]) {
      const dir = raw.replace(/^\/+|\/+$/g, "");
      targets.add(dir);
      if (dir) {
        targets.add(folderName(dir));
        const parts = dir.split("/");
        for (let i = 0; i < parts.length; i += 1) compactAncestors.add(parts.slice(0, i).join("/"));
      }
    }
    const prefixes = [...(options?.subtreePrefixes ?? []), ...ruleDirs].map((item) => item.replace(/^\/+|\/+$/g, "")).filter(Boolean);
    if (targets.size === 0 && prefixes.length === 0) return;
    void client.invalidateQueries({
      queryKey: codeReviewKeys.directories(projectId),
      predicate: (query) => {
        const cached = query.queryKey[3];
        if (typeof cached !== "string") return false;
        if (targets.has(cached)) return true;
        const compact = query.queryKey[4];
        if ((compact === "visible" || compact === "all") && compactAncestors.has(cached)) return true;
        return prefixes.some((prefix) => cached === prefix || cached.startsWith(`${prefix}/`));
      },
    });
  }, [client, projectId]);

  const invalidateFiles = useCallback((paths: readonly string[], options?: { all?: boolean; workingTreeOnly?: boolean; excludePath?: string; dirPrefixes?: readonly string[] }) => {
    const workingTreeOnly = Boolean(options?.workingTreeOnly);
    const excludePath = options?.excludePath;
    if (options?.all) {
      if (!workingTreeOnly && !excludePath) {
        void client.invalidateQueries({ queryKey: codeReviewKeys.files(projectId) });
        return;
      }
      void client.invalidateQueries({
        queryKey: codeReviewKeys.files(projectId),
        predicate: (query) => {
          const key = query.queryKey;
          const isMedia = key[3] === "media" && typeof key[4] === "string";
          const target = isMedia ? key[4] : key[3];
          if (typeof target !== "string") return false;
          if (excludePath && target === excludePath) return false;
          return !workingTreeOnly || isMedia || key[4] === false;
        },
      });
      return;
    }
    const targets = new Set(paths.map((item) => item.replace(/^\/+|\/+$/g, "")).filter(Boolean));
    const dirPrefixes = (options?.dirPrefixes ?? []).map((item) => item.replace(/^\/+|\/+$/g, "")).filter(Boolean);
    if (targets.size === 0 && dirPrefixes.length === 0) return;
    void client.invalidateQueries({
      queryKey: codeReviewKeys.files(projectId),
      predicate: (query) => {
        const key = query.queryKey;
        const isMedia = key[3] === "media" && typeof key[4] === "string";
        const target = isMedia ? key[4] : key[3];
        if (typeof target !== "string") return false;
        if (excludePath && target === excludePath) return false;
        if (workingTreeOnly && !isMedia && key[4] !== false) return false;
        if (targets.has(target)) return true;
        return dirPrefixes.some((prefix) => target === prefix || target.startsWith(`${prefix}/`));
      },
    });
  }, [client, projectId]);

  const runBackgroundChangesRefetch = useCallback(function trigger() {
    if (!canCompare || workspaceDisposedRef.current) return;
    if (isComposingNote()) {
      deferredChangesRefreshRef.current = true;
      return;
    }
    const queryKey = codeReviewKeys.changes(projectId);
    if (client.getQueryState(queryKey)?.fetchStatus === "fetching") {
      changesRescheduleRef.current = true;
      return;
    }
    changesRescheduleRef.current = false;
    deferredChangesRefreshRef.current = false;
    void refetch({ cancelRefetch: false }).finally(() => {
      if (workspaceDisposedRef.current || !changesRescheduleRef.current) return;
      changesRescheduleRef.current = false;
      clearTimeout(changesCoalesceTimer.current);
      changesCoalesceTimer.current = setTimeout(() => {
        changesCoalesceTimer.current = undefined;
        trigger();
      }, 250);
    });
  }, [canCompare, client, projectId, refetch]);

  const scheduleBackgroundChangesRefresh = useCallback((immediate = false) => {
    if (!canCompare) return;
    clearTimeout(changesCoalesceTimer.current);
    if (immediate) {
      changesCoalesceTimer.current = undefined;
      runBackgroundChangesRefetch();
      return;
    }
    changesCoalesceTimer.current = setTimeout(() => {
      changesCoalesceTimer.current = undefined;
      runBackgroundChangesRefetch();
    }, 250);
  }, [canCompare, runBackgroundChangesRefetch]);

  const activeRef = useRef(active);
  useLayoutEffect(() => { activeRef.current = active; }, [active]);
  const checkBuffer = (path: string, editingNote = false) => {
    void editStore.checkDisk(path, () => {
      const queryKey = codeReviewKeys.file(projectId, path, false);
      const query = client.getQueryCache().find<CodeReviewDocument>({ queryKey, exact: true });
      const read = () => api.file(projectId, path, false);
      if (editingNote || !query?.isActive() || query.state.fetchStatus !== "fetching" || !query.promise) return read();
      return query.promise.catch((error: unknown) => {
        if (isCancelledError(error)) return read();
        throw error;
      });
    });
  };
  const handleWorkspaceChangeEvent = useEffectEvent((event: CodeWorkspaceChangeEvent) => {
    const activePath = activeRef.current;
    const isRealActive = Boolean(activePath && !activePath.startsWith("\0"));
    const touched = (path: string) => event.overflow
      || event.dirtyFiles.includes(path)
      || event.dirtyDirs.some((dir) => dir && (path === dir || path.startsWith(`${dir}/`)));
    const activeTouched = Boolean(activePath && isRealActive && touched(activePath));
    const editingNote = activeTouched && isComposingNote();
    // In Git repos, keep compare=true Diff tabs synced through `changes` refetch (new evidence) to avoid stale flicker.
    const workingTreeOnly = canCompare;

    // Invalidation starts the visible editor's fetch synchronously. Share it
    // with the version check instead of reading the same file twice over IPC.
    const checkBuffers = () => {
      for (const path of edits.keys()) {
        if (!touched(path)) continue;
        checkBuffer(path, editingNote && path === activePath);
      }
    };
    if (event.overflow) {
      invalidateDirectories([], { all: true });
      invalidateFiles([], { all: true, workingTreeOnly, excludePath: editingNote && activePath ? activePath : undefined });
      checkBuffers();
      if (editingNote && activePath) {
        deferredChangesRefreshRef.current = true;
        setEditorNotice(t("codeReview.externalFilePendingReload", { name: basename(activePath) }));
      } else {
        scheduleBackgroundChangesRefresh(false);
      }
      setSearchVersion((v) => v + 1);
      return;
    }
    if (event.dirtyFiles.length > 0 || event.dirtyDirs.length > 0) {
      invalidateDirectories(event.dirtyDirs, { subtreePrefixes: event.dirtyDirs, dirtyFiles: event.dirtyFiles });
      invalidateFiles(event.dirtyFiles, {
        workingTreeOnly,
        excludePath: editingNote && activePath ? activePath : undefined,
        dirPrefixes: event.dirtyDirs,
      });
      checkBuffers();
      if (editingNote && activePath) {
        deferredChangesRefreshRef.current = true;
        setEditorNotice(t("codeReview.externalFilePendingReload", { name: basename(activePath) }));
      }
      void client.invalidateQueries({ queryKey: codeReviewKeys.contentRoot(projectId) });
      setSearchVersion((v) => v + 1);
    }
    if (event.gitChanged || event.worktreesChanged || event.dirtyDirs.length > 0 || event.dirtyFiles.length > 0) {
      if (editingNote) deferredChangesRefreshRef.current = true;
      else scheduleBackgroundChangesRefresh(false);
    }
  });

  const refreshAfterLocalMutation = useCallback((dirs: readonly string[], files: readonly string[], subtreePrefixes?: readonly string[]) => {
    invalidateDirectories(dirs, { subtreePrefixes, dirtyFiles: files });
    invalidateFiles(files, { dirPrefixes: subtreePrefixes });
    if (workspaceDisposedRef.current) {
      void client.invalidateQueries({ queryKey: codeReviewKeys.changes(projectId) });
      return;
    }
    setSearchVersion((v) => v + 1);
    scheduleBackgroundChangesRefresh(true);
  }, [client, invalidateDirectories, invalidateFiles, projectId, scheduleBackgroundChangesRefresh]);

  useEffect(() => {
    workspaceDisposedRef.current = false;
    return () => {
      workspaceDisposedRef.current = true;
      clearTimeout(changesCoalesceTimer.current);
      pendingHiddenEventRef.current = null;
    };
  }, [projectId]);

  useEffect(() => {
    if (!subscribeWorkspaceChanges) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const flushHidden = () => {
      if (document.visibilityState === "hidden") return;
      const queued = pendingHiddenEventRef.current;
      if (queued) {
        pendingHiddenEventRef.current = null;
        handleWorkspaceChangeEvent(queued);
      } else if (deferredChangesRefreshRef.current && !isComposingNote()) {
        deferredChangesRefreshRef.current = false;
        scheduleBackgroundChangesRefresh(false);
      }
    };
    const mergeHidden = (incoming: CodeWorkspaceChangeEvent) => {
      const existing = pendingHiddenEventRef.current;
      if (!existing) {
        pendingHiddenEventRef.current = {
          ...incoming,
          dirtyDirs: [...incoming.dirtyDirs],
          dirtyFiles: [...incoming.dirtyFiles],
        };
        return;
      }
      if (existing.overflow || incoming.overflow) {
        existing.overflow = true;
        existing.dirtyDirs = [];
        existing.dirtyFiles = [];
      } else {
        existing.dirtyDirs = [...new Set([...existing.dirtyDirs, ...incoming.dirtyDirs])];
        existing.dirtyFiles = [...new Set([...existing.dirtyFiles, ...incoming.dirtyFiles])];
        if (existing.dirtyDirs.length + existing.dirtyFiles.length > 200) {
          existing.overflow = true;
          existing.dirtyDirs = [];
          existing.dirtyFiles = [];
        }
      }
      existing.gitChanged = existing.gitChanged || incoming.gitChanged;
      existing.worktreesChanged = existing.worktreesChanged || incoming.worktreesChanged;
    };
    void subscribeWorkspaceChanges((event) => {
      if (disposed || event.projectId !== projectId) return;
      if (document.visibilityState === "hidden") {
        mergeHidden(event);
        return;
      }
      handleWorkspaceChangeEvent(event);
    }).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    }).catch(() => {
      if (!disposed) setWatcherFailed(true);
    });
    window.addEventListener("focus", flushHidden);
    document.addEventListener("visibilitychange", flushHidden);
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("focus", flushHidden);
      document.removeEventListener("visibilitychange", flushHidden);
    };
  }, [projectId, scheduleBackgroundChangesRefresh, subscribeWorkspaceChanges]);

  useEffect(() => {
    if (!watchGit || !gitRevision) return;
    const probe = gitRevision;
    const queryKey = codeReviewKeys.changes(projectId);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      timer = setTimeout(() => { void poll(); }, gitRevisionInterval);
    }
    async function poll() {
      try {
        if (document.visibilityState === "hidden") return;
        const revision = await probe(projectId);
        if (stopped) return;
        const current = client.getQueryData<CodeReviewChanges>(queryKey)?.git?.indexRevision;
        if (!current || current === revision || client.getQueryState(queryKey)?.fetchStatus === "fetching") return;
        await refetch({ cancelRefetch: false });
      } catch {
        // A concurrent Git operation can make the probe temporarily unavailable.
      } finally {
        if (!stopped) schedule();
      }
    }
    schedule();
    return () => { stopped = true; clearTimeout(timer); };
  }, [client, gitRevision, projectId, refetch, watchGit]);
  const indexAllowed = (entry: CodeReviewChange) => Boolean(api.changeIndex && git && (modernChanges || !git.baselineChanged) && !historical && !branchView && !gitBusy && !worktreeBusy
    && entry.comparison && entry.evidence && entry.kind !== "conflict");
  function updateIndex(entry: CodeReviewChange, action?: HTMLButtonElement) {
    if (!git || !entry.comparison || !entry.evidence || !indexAllowed(entry)) return;
    indexRowAction.current = action && document.activeElement === action ? action : null;
    setEditorNotice("");
    indexMutation.mutate({ path: entry.path, comparison: entry.comparison, evidence: entry.evidence, indexRevision: git.indexRevision });
  }
  const checkRunRef = useRef(checkRun);
  useLayoutEffect(() => { checkRunRef.current = checkRun; }, [checkRun]);

  const refreshChanges = useCallback(() => {
    setEditorNotice("");
    setRefreshingChanges(true);
    setManualRefreshFailed(false);
    refreshVerifyAbort.current?.abort();
    const controller = new AbortController();
    refreshVerifyAbort.current = controller;
    void refetch({ cancelRefetch: false }).then((result) => {
      if (controller.signal.aborted) return;
      setManualRefreshFailed(result.isError);
      if (result.isError && result.data) onProjectNotice({ text: t("codeReview.refreshFailed"), tone: "error" });
      void client.invalidateQueries({ queryKey: codeReviewKeys.files(projectId) });
      const currentRun = checkRunRef.current;
      if (currentRun && currentRun.status !== "running") {
        void verifyAllChecks(currentRun, controller.signal);
      }
    }).finally(() => {
      if (!controller.signal.aborted) setRefreshingChanges(false);
    });
  }, [client, onProjectNotice, projectId, refetch, setEditorNotice, t, verifyAllChecks]);

  const refreshFileTree = useCallback(() => {
    void client.invalidateQueries({ queryKey: codeReviewKeys.directories(projectId) });
    void client.invalidateQueries({ queryKey: codeReviewKeys.paths(projectId) });
  }, [client, projectId]);

  const refreshFiles = useCallback(() => {
    setEditorNotice("");
    deferredChangesRefreshRef.current = false;
    refreshFileTree();
    if (canCompare) refreshChanges();
    else void client.invalidateQueries({ queryKey: codeReviewKeys.files(projectId) });
  }, [canCompare, client, projectId, refreshChanges, refreshFileTree, setEditorNotice]);

  const refreshProject = useCallback(() => {
    deferredChangesRefreshRef.current = false;
    void client.invalidateQueries({ queryKey: codeReviewKeys.contentRoot(projectId) });
    setSearchVersion((v) => v + 1);
    refreshFileTree();
    refreshChanges();
  }, [client, projectId, refreshChanges, refreshFileTree]);

  useEffect(() => {
    if (!visible) return;
    refreshRef.current = refreshProject;
    window.addEventListener("nodalstudio:code-refresh", refreshProject);
    return () => {
      refreshRef.current = undefined;
      window.removeEventListener("nodalstudio:code-refresh", refreshProject);
    };
  }, [refreshProject, refreshRef, visible]);
  useEffect(() => () => refreshVerifyAbort.current?.abort(), []);

  const open = (path: string, mode?: ReadingMode, comparison?: CodeChangeComparison | null, options?: { preview?: boolean }) => {
    definitionVersion.current += 1;
    setDefinitionDialog(undefined);
    setSelectedGitHubTask(null);
    if (mode) setReadingMode(path, mode);
    if (comparison !== undefined) selectComparison(path, comparison);
    closedTabs.current = closedTabs.current.filter((closed) => closed !== path);
    setTabState((prev) => openTabInState(prev ?? currentTabState, path, options));
    setSelected(path);
    if (!path.startsWith("\0")) {
      setRecentFiles((current) => [path, ...current.filter((file) => file !== path)].slice(0, 40));
      if (adaptFiles) recordWorkingFile(project.id, path);
    }
    setEditorNotice("");
  };
  const saveEdit = async (path: string) => {
    if (!await editStore.save(api, projectId, path)) return false;
    refreshAfterLocalMutation([], [path]);
    void client.invalidateQueries({ queryKey: codeReviewKeys.contentRoot(projectId) });
    return true;
  };
  const autoSaveEdit = useEffectEvent((path: string) => { void saveEdit(path); });
  useEffect(() => {
    editStore.setAutoSave(autoSave ? (path) => autoSaveEdit(path) : undefined);
    return () => editStore.setAutoSave();
  }, [autoSave, editStore]);
  const [reloadId, setReloadId] = useState(0);
  const finishEdit = (path: string) => {
    const file = edits.get(path);
    if (!file || file.saving) return;
    setReloadId((id) => id + 1);
    editStore.close([path]);
    invalidateFiles([path]);
  };
  useSystemFileTab({ systemFile, onConsumeSystemFile }, (file, relative) => {
    // A standalone preview can display more than the project editor. Keep
    // existing unsaved buffers authoritative even if the file grew on disk.
    const protectedEdit = relative && editStore.protects(relative);
    if (relative && (protectedEdit || (file.bytes ?? 0) <= maxCodeEditBytes)) {
      if (!protectedEdit) {
        invalidateFiles([relative], { workingTreeOnly: true });
        checkBuffer(relative);
      }
      onSetActivePrDiff(null);
      setPreviousReview(false);
      onChangesView("local");
      setArrival(undefined);
      open(relative, "source", null);
    } else {
      openSingleFile(file, t, setDrafts, open, onGlobalNotice);
    }
  }, project.id, api.resolveFilePath);

  const openRequestedFile = useEffectEvent((request: CodeFileOpenRequest) => {
    if (request.projectId === project.id || (project.savedProjectId != null && request.projectId === project.savedProjectId)) {
      setArrival(request.position ? { key: request.path, destination: { position: request.position } } : undefined);
      if (!request.position) pendingFocus.current = "tab";
      open(request.path, "source");
    }
    onConsumeFileOpenRequest?.(request);
  });
  useEffect(() => {
    if (!fileOpenRequest) return;
    const frame = requestAnimationFrame(() => openRequestedFile(fileOpenRequest));
    return () => cancelAnimationFrame(frame);
  }, [fileOpenRequest]);
  useLayoutEffect(() => {
    openPausedFrame.current = (frame) => {
      setArrival({ key: frame.path, destination: { position: { line: frame.line - 1, character: 0 } } });
      open(frame.path, "source");
    };
  });

  const locateSearchHit = async (path: string, match: CodeSearchMatch) => {
    setView("search");
    setSidebarOpen(true);
    const version = ++definitionVersion.current;
    try {
      const source = await api.file(project.id, path, false);
      if (version !== definitionVersion.current) return;
      const line = source.after.state === "text" ? normalizeReviewText(source.after.text).split("\n")[match.line] : undefined;
      if (line?.slice(match.character, match.character + match.matched.length) !== match.matched) {
        setEditorNotice(t("codeReview.contentStale"));
        return;
      }
      client.setQueryData(codeReviewKeys.file(project.id, path, false), source);
      setArrival({ key: path, destination: { position: match, match: match.matched } });
      learnFileAccess(path);
      open(path, "source");
    } catch {
      if (version === definitionVersion.current) setEditorNotice(t("codeReview.fileFailed"));
    }
  };

  const locateCheck = async (file: CheckedFile, finding: CheckFinding) => {
    if (!checkRun) return;
    const version = ++definitionVersion.current;
    const latest = await verifyCheck(file, checkRun);
    if (!latest || version !== definitionVersion.current) return;
    const { target } = file;
    client.setQueryData(codeReviewKeys.file(project.id, target.path, target.mode === "diff", target.evidence, target.comparison), latest.document);
    setArrival({ key: target.path, destination: { check: { ...target, text: latest.text, range: finding.range } } });
    setSelectedFinding(finding);
    if (branchView || historical) {
      setPreviousReview(false);
      onChangesView("local");
    }
    open(target.path, target.mode, target.comparison ?? null);
  };

  const closeDock = () => {
    if (pendingFocus.current === "note") pendingFocus.current = undefined;
    detail.current?.querySelector<HTMLButtonElement>(`[data-review-dock-toggle="${dock}"]`)?.focus();
    setDock(undefined);
  };
  const dockLabel = t(dock === "checks" ? "codeReview.checks.title" : dock === "languages" ? "codeReview.languages.title"
    : dock === "debug" ? "codeReview.debug.title" : "codeReview.notes");
  const renderDock: RenderDock = (current, note) => dock && (
    <CodeDockFrame layoutStore={layoutStore} dock={dock} dockId={dockId} dockLabel={dockLabel} onEscape={closeDock}>
      <header className="code-review-dock-header">
        <h3>{dockLabel}</h3>
        {dock === "note" && note && <>
          <div className="code-review-note-target" title={note.path}>
            <button
              type="button"
              className="code-review-crumb-btn code-review-crumb-file-btn"
              title={t("codeReview.revealFileInFiles", { path: note.path })}
              onClick={() => revealFile(note.path)}
            >
              <CodeFileIcon path={note.path} />
              <strong>{basename(note.path)}</strong>
            </button>
            {folderName(note.path) && (
              <button
                type="button"
                className="code-review-crumb-btn"
                title={t("codeReview.revealFolderInFiles", { path: folderName(note.path) })}
                onClick={() => revealFolder(folderName(note.path))}
              >
                <span>{folderName(note.path)}</span>
              </button>
            )}
          </div>
          <span className="code-review-note-status code-review-note-badge" data-status={note.status}
            role="status">{t(`codeReview.${note.status}`)}</span>
        </>}
        {dock === "checks" && <div className="code-checks-filters">
          <input type="search" placeholder={t("codeReview.checks.search")} aria-label={t("codeReview.checks.search")}
            value={findingsFilter} onChange={(event) => setFindingsFilter(event.target.value)} />
          <select className="ds-select" aria-label={t("codeReview.checks.severityFilter")} value={severityFilter} onChange={(event) => {
            const value = event.target.value;
            if (value === "all" || value === "error" || value === "warning") setSeverityFilter(value);
          }}>
            <option value="all">{t("codeReview.checks.allSeverities")}</option>
            <option value="error">{t("codeReview.checks.errors")}</option>
            <option value="warning">{t("codeReview.checks.warnings")}</option>
          </select>
        </div>}
        <IconButton className="code-review-tool code-review-dock-close" icon="close" label={t("codeReview.checks.close")} onClick={closeDock} />
      </header>
      {dock === "checks" ? <CodeReviewChecks checks={checks} current={current} changes={checkChanges} extensions={extensions} scrollRef={checksScroll}
        search={findingsFilter} severity={severityFilter} collapsed={collapsedChecks} selected={selectedFinding} toggleFile={(path) => setCollapsedChecks((previous) => {
          const next = new Set(previous);
          if (!next.delete(path)) next.add(path);
          return next;
        })}
        locate={(file, finding) => { void locateCheck(file, finding); }}
        onSaveCurrent={active && edits.get(active)?.dirty && !edits.get(active)?.saving && !edits.get(active)?.error
          ? () => { void saveEdit(active); } : undefined}
        batchUnavailable={editPending ? "unsaved" : branchView || historical || activePrDiff ? "scope" : !canCompare ? project.git === "folder" ? "folder" : "git"
          : changesBusy ? "loading" : changesFailed ? "git" : !checkChanges?.files.length ? "clean" : undefined} />
        : dock === "languages" ? <CodeReviewLanguageServices status={languageQuery.data} projectName={project.name}
          enable={() => enableLanguages()} enabling={enablingLanguages} error={languageQuery.isError || enableLanguagesFailed} />
        : dock === "debug" && pythonApi ? <PythonDebugPanel api={pythonApi} projectId={project.id} path={pythonFile}
          ready={pythonReady} offline={extensionsOffline} debug={python} onExtensions={() => {
            setView("extensions");
            setSidebarOpen(true);
          }} onFrame={(frame) => {
            if (!frame.path || frame.line < 1) return;
            setArrival({ key: frame.path, destination: { position: { line: frame.line - 1, character: 0 } } });
            open(frame.path, "source");
          }} /> : note?.body ?? <p className="code-review-dock-empty">{t("codeReview.noteSelectChange")}</p>}
    </CodeDockFrame>
  );

  const { errors, warnings } = useMemo(() => {
    let errorCount = 0;
    let totalCount = 0;
    for (const file of checkRun?.files ?? []) {
      if (file.status !== "checked") continue;
      for (const finding of file.findings) {
        totalCount += 1;
        if (finding.severity === "error") errorCount += 1;
      }
    }
    return { errors: errorCount, warnings: totalCount - errorCount };
  }, [checkRun?.files]);

  const renderStatus: RenderStatus = (status) => <>
    <button type="button" className="code-review-dock-toggle" data-review-dock-toggle="checks"
      aria-expanded={dock === "checks"} aria-controls={dock === "checks" ? dockId : undefined}
      aria-label={t(dock === "checks" ? "codeReview.checks.hide" : "codeReview.checks.show", { errors, warnings })}
      onClick={() => setDock((current) => current === "checks" ? undefined : "checks")}>
      <span data-severity="error"><ActionIcon name="error" />{errors}</span>
      <span data-severity="warning"><ActionIcon name="warning" />{warnings}</span>
    </button>
    {languageApi && <button type="button" className="code-review-dock-toggle code-language-toggle" data-review-dock-toggle="languages"
      aria-expanded={dock === "languages"} aria-controls={dock === "languages" ? dockId : undefined}
      data-busy={languageBusy}
      onClick={() => setDock((current) => current === "languages" ? undefined : "languages")}>
      <ActionIcon name={languageBusy ? "refresh" : "codeDocument"} />
      <span>{t("codeReview.languages.title")}</span>
      {languageBusy && <span className="code-language-progress-label">
        {languagePercent == null ? t("codeReview.languages.initializing") : formatNumber(languagePercent / 100, { style: "percent" })}
      </span>}
    </button>}
    {status && <button type="button" className="code-review-dock-toggle" data-review-dock-toggle="note"
      aria-expanded={dock === "note"} aria-controls={dock === "note" ? dockId : undefined}
      aria-label={t("codeReview.noteToggle", { status: t(`codeReview.${status}`) })}
      onClick={() => {
        if (dock === "note") closeDock();
        else {
          pendingFocus.current = "note";
          setDock("note");
        }
      }}>
      <ActionIcon name="edit" /><span>{t("codeReview.notes")}</span>
      <span className="code-review-note-status" data-status={status}>{t(`codeReview.${status}`)}</span>
    </button>}
  </>;

  const visitDefinition = (target: CodeDefinitionTarget, point: ReturnPoint) => {
    const key = target.sourceId ? `\0${target.sourceId}` : target.path;
    if (target.sourceId) setExternalFiles((current) => new Map(current).set(key, target));
    setReturnPoints((current) => [...current.slice(-49), point]);
    setArrival({ key, destination: { position: target.position } });
    open(key, "source");
  };
  const back = returnPoints.length ? () => {
    const point = returnPoints.at(-1);
    if (!point) return;
    setReturnPoints((current) => current.slice(0, -1));
    setArrival({ key: point.key, destination: { viewport: point.viewport } });
    open(point.key, point.mode);
  } : undefined;
  const lookUpDefinition = async (point: ReturnPoint, input: CodeDefinitionRequest) => {
    if (!api.definition) return;
    const version = ++definitionVersion.current;
    setDefinitionDialog(undefined);
    setEditorNotice(t("codeReview.definitionFinding"), "info");
    try {
      const result = await api.definition(project.id, input);
      if (version !== definitionVersion.current) return;
      switch (result.state) {
        case "resolved":
          if (result.targets.length === 1) visitDefinition(result.targets[0], point);
          else if (result.targets.length > 1) {
            setEditorNotice("");
            setDefinitionDialog({ point, targets: result.targets });
          } else setEditorNotice(t("codeReview.definitionNotFound"));
          break;
        case "disabled":
        case "missingServer":
        case "notFound": setEditorNotice(t("codeReview.definitionNotFound")); break;
        case "unsupported": setEditorNotice(t("codeReview.definitionUnsupported")); break;
        case "offline": setEditorNotice(t("codeReview.languages.offline")); break;
        case "stale": setEditorNotice(t("codeReview.definitionStale")); break;
        case "unavailable": setEditorNotice(t("codeReview.definitionUnavailable")); break;
      }
    } catch {
      if (version === definitionVersion.current) setEditorNotice(t("codeReview.definitionUnavailable"));
    }
  };
  // A save can finish after another tab has opened. Close against the latest tab list.
  const closeSaved = useRef<(paths: readonly string[]) => void>(() => {});
  const saveAndClose = async (paths: readonly string[]) => {
    setDiscardTabs(undefined);
    for (const path of paths) {
      if (editStore.snapshot().get(path)?.dirty && !await saveEdit(path)) {
        open(path, "source");
        return;
      }
    }
    closeSaved.current(paths);
  };
  const closeTabs = (paths: readonly string[], discard = false, options?: { includePinned?: boolean; focus?: boolean }) => {
    const { closedPaths, closingActive, next, finalState } = closeFileTabs(currentTabState, active, paths, options);
    if (!closedPaths.length) return;
    if (closedPaths.some((path) => editStore.snapshot().get(path)?.saving)) {
      setEditorNotice(t("codeReview.edit.saving"), "info");
      return;
    }
    if (!discard && closedPaths.some((path) => pendingDraft(drafts.get(path)) || editStore.snapshot().get(path)?.dirty)) {
      if (autoSave && !closedPaths.some((path) => pendingDraft(drafts.get(path)) || edits.get(path)?.error)) {
        void saveAndClose(closedPaths);
        return;
      }
      setDiscardTabs(closedPaths);
      return;
    }
    editStore.close(closedPaths);
    if (closedPaths.some((path) => drafts.has(path))) {
      setDrafts(new Map(Array.from(drafts).filter(([path]) => !closedPaths.includes(path))));
    }
    const closingFiles = closedPaths.filter((path) => !path.startsWith("\0"));
    closedTabs.current = [...closingFiles, ...closedTabs.current.filter((path) => !closedPaths.includes(path))].slice(0, 40);
    if (closingActive) {
      definitionVersion.current += 1;
      setDefinitionDialog(undefined);
      setEditorNotice("");
    }
    if (options?.focus !== false) {
      pendingFocus.current = next ? "tab" : sidebarOpen ? "list" : undefined;
      if (!next && !sidebarOpen) toolbar.current?.focus();
    }
    setTabState(finalState);
    setSelected(next);
  };
  useLayoutEffect(() => {
    closeSaved.current = (paths) => {
      const saved = paths.filter((path) => !pendingDraft(drafts.get(path)) && !editStore.snapshot().get(path)?.dirty);
      closeTabs(saved, true, { includePinned: true });
    };
    return () => { closeSaved.current = () => {}; };
  });
  const browseFiles = () => {
    const row = sidebarOpen && view === "files" && list.current?.querySelector<HTMLButtonElement>("[data-code-row]");
    if (row) {
      row.focus();
      return;
    }
    pendingFocus.current = "list";
    setSidebarOpen(true);
    setView("files");
  };
  const newDraft = () => {
    const number = ++draftCount.current;
    const key = `\0draft:${number}`;
    const recoveryId = newRecoveryId();
    setDrafts((current) => new Map(current).set(key, { number, text: "", recoveryId }));
    open(key);
  };
  const showDebugPanel = () => {
    if (!pythonApi) return false;
    setDock("debug");
    if (pythonFile) setReadingMode(pythonFile, "source");
    return true;
  };
  const selectRelativeTab = (offset: number) => {
    if (!active || openTabs.length < 2) return false;
    const next = openTabs[(openTabs.indexOf(active) + offset + openTabs.length) % openTabs.length];
    pendingFocus.current = "tab";
    open(next);
    return true;
  };
  useFileTabBrackets(visible && !quickOpen && openTabs.length > 1, selectRelativeTab);
  const selectTabByIndexRef = useRef<(index: number, selectLastIfFewer?: boolean) => boolean>(() => false);
  const shortcutActions = useRef<Partial<Record<CodeShortcut, () => void | boolean>>>({});
  useLayoutEffect(() => {
    selectTabByIndexRef.current = (index: number, selectLastIfFewer = false) => {
      if (!openTabs.length) return false;
      const target = selectLastIfFewer && openTabs.length < 9
        ? openTabs[openTabs.length - 1]
        : openTabs[index];
      if (!target) return false;
      pendingFocus.current = "tab";
      open(target);
      return true;
    };
    const showProjectView = (next: NavigatorView, available: boolean) => {
      if (!available) return false;
      if (next !== "files") clearInlineEntry();
      setView(next);
      setSidebarOpen(true);
      return true;
    };
    const debugStep = (kind: "stepOver" | "stepIn" | "stepOut") => {
      if (!pythonApi || python.mode !== "paused" || python.busy) return false;
      python.control({ kind });
      return true;
    };
    shortcutActions.current = {
      "new-draft": newDraft,
      "close-tab": () => { if (active) closeTabs([active]); },
      "close-all-tabs": () => { if (openTabs.length) closeTabs(openTabs); },
      "reopen-tab": () => {
        const path = closedTabs.current.shift();
        if (!path) return false;
        pendingFocus.current = "tab";
        open(path);
        return true;
      },
      "next-tab": () => selectRelativeTab(1),
      "previous-tab": () => selectRelativeTab(-1),
      "project-search": focusProjectSearch,
      files: browseFiles,
      changes: () => showProjectView("changes", canCompare),
      extensions: () => showProjectView("extensions", Boolean(extensionsApi)),
      "debug-panel": showDebugPanel,
      "debug-start": () => {
        if (!pythonApi) return false;
        if (python.mode === "paused" && !python.busy) python.control({ kind: "continue" });
        else if (python.mode === "idle" || python.mode === "finished") {
          const form = detail.current?.querySelector<HTMLFormElement>("[data-python-launch]");
          if (form?.querySelector("button[type=submit]:not(:disabled)")) form.requestSubmit();
          else showDebugPanel();
        }
        return true;
      },
      "debug-stop": () => {
        if (!pythonApi) return false;
        python.stop();
        return true;
      },
      "debug-breakpoint": () => {
        const trigger = detail.current?.querySelector<HTMLButtonElement>("[data-code-breakpoint]");
        trigger?.click();
        return Boolean(trigger);
      },
      "debug-step-over": () => debugStep("stepOver"),
      "debug-step-in": () => debugStep("stepIn"),
      "debug-step-out": () => debugStep("stepOut"),
      "definition-back": () => { if (!back) return false; back(); return true; },
      "word-wrap": toggleWordWrap,
      checks: () => {
        if (dock === "checks") closeDock();
        else {
          pendingFocus.current = "checks";
          setDock("checks");
        }
      },
      "go-to-line": () => {
        if (readerRef.current) {
          readerRef.current.openGoToLine();
          return true;
        }
        const trigger = detail.current?.querySelector<HTMLButtonElement>("[data-code-go-to-line]");
        trigger?.click();
        return Boolean(trigger);
      },
    };
  });
  useEffect(() => {
    if (!visible) return;
    const shortcuts = Object.keys(CODE_SHORTCUTS) as CodeShortcut[];
    const listeners = shortcuts.map((shortcut) => {
      const name = codeShortcutEvent(shortcut);
      const run = (event: Event) => {
        const action = shortcutActions.current[shortcut];
        if (action && action() !== false) event.preventDefault();
      };
      window.addEventListener(name, run);
      return { name, run };
    });
    const onSelectTab = (event: Event) => {
      const detail = (event as CustomEvent<{ index: number; last?: boolean }>).detail;
      if (detail && selectTabByIndexRef.current(detail.index, detail.last)) event.preventDefault();
    };
    window.addEventListener("nodalstudio:code-select-tab", onSelectTab);
    return () => {
      window.removeEventListener("nodalstudio:code-select-tab", onSelectTab);
      listeners.forEach(({ name, run }) => window.removeEventListener(name, run));
    };
  }, [visible]);

  const query = filter.trim().toLocaleLowerCase();
  const reviewStates = { pending: 0, reviewed: 0, needsChanges: 0, recheck: 0 };
  const scopedStatus = scoped.map((entry) => {
    const status = reviewStatus(branchReviewKey ?? project.key, entry);
    const other = gitScope === "all" && entry.comparison === "unstaged" ? byScope.staged.get(entry.path) : undefined;
    const otherStatus = other ? reviewStatus(project.key, other) : status;
    const combined = (["needsChanges", "recheck", "pending", "reviewed"] as const)
      .find((candidate) => candidate === status || candidate === otherStatus) ?? status;
    reviewStates[combined] += 1;
    const next = status === "pending" || status === "recheck" ? entry
      : otherStatus === "pending" || otherStatus === "recheck" ? other : undefined;
    return { entry, status: combined, next };
  });
  const shown = scopedStatus.filter(({ entry, status }) => entry.path.toLocaleLowerCase().includes(query)
    && (!git || reviewFilter === "all" || reviewFilter === status));
  const nextReview = scopedStatus.filter(({ next }) => next !== undefined);
  const activeReview = nextReview.findIndex(({ entry }) => entry.path === active);
  const nextReviewEntry = nextReview.length ? nextReview[(activeReview + 1) % nextReview.length].next : undefined;
  const displayedLimited = branchView?.limited ?? (historical ? changes.data?.previousLimited : changes.data?.localLimited ?? changes.data?.limited);
  const clean = canCompare && Boolean(changes.data && !scoped.length && !displayedLimited && !changesFailed);
  const grouped = modernChanges && !branchView && !historical;
  const groups = grouped ? (["staged", "unstaged"] as const).map((scope) => ({
    scope,
    entries: [...byScope[scope].values()].filter((entry) => entry.path.toLocaleLowerCase().includes(query))
      .map((entry) => ({ entry, status: reviewStatus(project.key, entry) }))
      .filter(({ status }) => reviewFilter === "all" || reviewFilter === status),
  })) : [];
  const hasMatches = grouped ? groups.some(({ entries }) => entries.length > 0) : shown.length > 0;
  const restorableRows = api.restoreFiles && git && !historical && !branchView
    ? (grouped ? groups.find(({ scope }) => scope === "unstaged")?.entries ?? [] : shown)
      .map(({ entry }) => entry)
      .filter((entry) => entry.comparison === "unstaged" && entry.evidence
        && (entry.kind === "added" || entry.kind === "modified" || entry.kind === "deleted"))
    : [];
  const restorablePaths = new Set(restorableRows.map(({ path }) => path));
  const restoreSelectedPaths = new Set(restoreSelection?.paths);
  const selectedForRestore = restorableRows.filter(({ path }) => restoreSelectedPaths.has(path));
  function requestRestore(entries: CodeReviewChange[]) {
    if (gitBusy || worktreeBusy || !git) return;
    if (entries.some(({ path }) => editStore.protects(path))) return setEditorNotice(t("codeReview.edit.pending"));
    const files = entries.flatMap(({ path, evidence, kind }) =>
      restorablePaths.has(path) && evidence ? [{ path, evidence, remove: kind === "added" }] : []);
    if (files.length) setRestoreRequest({ indexRevision: git.indexRevision, files });
  }
  function selectChange(event: MouseEvent<HTMLButtonElement>, entry: CodeReviewChange) {
    const path = entry.path;
    const canRestore = entry.comparison === "unstaged" && restorablePaths.has(path);
    if (canRestore && event.shiftKey) {
      const anchor = restoreSelection?.anchor ?? active ?? path;
      const start = restorableRows.findIndex((row) => row.path === anchor);
      const end = restorableRows.findIndex((row) => row.path === path);
      setRestoreSelection(start < 0 ? { paths: [path], anchor: path } : {
        paths: restorableRows.slice(Math.min(start, end), Math.max(start, end) + 1).map((row) => row.path), anchor,
      });
      return;
    }
    if (canRestore && (event.metaKey || event.ctrlKey)) {
      const paths = selectedForRestore.map((row) => row.path);
      const next = paths.includes(path) ? paths.filter((value) => value !== path) : [...paths, path];
      setRestoreSelection({ paths: next, anchor: path });
      return;
    }
    setRestoreSelection(canRestore ? { paths: [path], anchor: path } : undefined);
    open(path, "diff", branchView ? undefined : entry.comparison ?? null, { preview: true });
  }
  const emptyChangesLabel = branchView ? "codeReview.worktrees.noCommitted" : "codeReview.noChanges";
  function selectChangesView(next: CodeChangesView) {
    if (!historical && next === changesView) return;
    setRestoreSelection(undefined);
    setPreviousReview(false);
    onChangesView(next);
    setFilter("");
    const entries = next === "branch" ? branch?.files ?? noChanges : allScoped;
    const entry = entries.find((item) => item.path === active) ?? entries[0];
    if (entry) open(entry.path, "diff", next === "branch" ? undefined : entry.comparison ?? null);
  }
  function changeScope(scope: GitReviewScope) {
    setRestoreSelection(undefined);
    setGitScope(scope);
    const next = scope !== "all" && active ? byScope[scope].get(active) : undefined;
    if (next?.comparison) selectComparison(next.path, next.comparison);
  }
  const copy = useCallback((text: string, noticeText?: string) => {
    void Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => setEditorNotice(noticeText ?? t("codeReview.copied"), "success")).catch(() => setEditorNotice(t("codeReview.copyFailed"), "error"));
  }, [setEditorNotice, t]);
  const revealFile = (path: string) => {
    const segments = path.replaceAll("\\", "/").split("/").filter(Boolean);
    if (segments.length === 0) return;
    if (segments.some((part) => part.startsWith("."))) setShowHidden(true);
    setExpanded((current) => new Set([...current, ...segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/"))]));
    setSidebarOpen(true);
    setView("files");
    setReveal({ path: segments.join("/") });
  };
  const revealFolder = (folderPath: string) => {
    const segments = folderPath.replaceAll("\\", "/").split("/").filter(Boolean);
    if (segments.length === 0) return;
    if (segments.some((part) => part.startsWith("."))) setShowHidden(true);
    setExpanded((current) => new Set([...current, ...segments.map((_, index) => segments.slice(0, index + 1).join("/"))]));
    setSidebarOpen(true);
    setView("files");
    setReveal({ path: segments.join("/") });
  };
  const copyAbsolutePath = (relPath: string) => {
    if (!api.entryAbsolutePath) {
      copy(relPath);
      return;
    }
    void api.entryAbsolutePath(project.id, relPath)
      .then((absolute) => copy(absolute))
      .catch(() => setEditorNotice(t("codeReview.files.actionFailed"), "error"));
  };
  const treeSelection = useCodeTreeSelection(list, sidebarOpen && view === "files", active,
    [project.id, view, sidebarOpen, compactFolders, showHidden, hideGitIgnored, inlineEntry?.id].join(":"), reveal);
  const movingEntry = useRef(false);
  const moveMany = async (paths: string[], folder: string) => {
    if (!api.moveEntry || movingEntry.current) return;
    const sources = paths.filter(source => canMoveInto(source, folder));
    if (!sources.length) return;
    const inside = (path: string, parent: string) => path === parent || path.startsWith(parent + "/");
    const protectedPath = (path: string) => editStore.protects(path) ||
      [...drafts].some(([key, draft]) => draft.text && inside(key, path));
    const blocked = (source: string) => protectedPath(source) || protectedPath(folder ? folder + "/" + basename(source) : basename(source));
    if (sources.some(blocked)) return setEditorNotice(t("codeReview.edit.pending"));
    if (new Set(sources.map(basename)).size !== sources.length) return setEditorNotice(t("codeReview.files.alreadyExists"), "error");
    const remapMovedEntry = (source: string, next: string) => {
      const remap = (path: string) => inside(path, source) ? next + path.slice(source.length) : path;
      setCutEntry((cut) => cut && inside(cut, source) ? undefined : cut);
      setExpanded((folders) => new Set(Array.from(folders, remap)));
      // A folder move also changes all descendant tab keys, including pins.
      if (!editStore.protects(source) && !editStore.protects(next)) {
        editStore.close([...editStore.snapshot().keys()].filter(path => inside(path, source) || inside(path, next)));
        setTabState((prev) => {
          const state = prev ?? currentTabState;
          const duplicates = state.tabs.filter(path => inside(path, source) && state.tabs.includes(remap(path)));
          return renameFileTabs(closeTabsInState(state, duplicates).nextState, remap);
        });
        setSelected((path) => path && remap(path));
        setModes((previous) => new Map([...previous].map(([path, mode]) => [remap(path), mode])));
        setComparisonChoices((previous) => new Map([...previous].filter(([path]) => !inside(path, source) && !inside(path, next))));
        setRecentFiles((files) => [...new Set(files.map(remap))]);
        closedTabs.current = closedTabs.current.map(remap);
      }
    };
    const moved: string[] = [];
    movingEntry.current = true;
    try {
      for (const source of sources) {
        if (workspaceDisposedRef.current) return;
        if (blocked(source)) throw new Error("codeEditPending");
        const next = await api.moveEntry(project.id, source, folder);
        moved.push(next);
        if (!workspaceDisposedRef.current && next !== source) remapMovedEntry(source, next);
      }
    } catch (error) {
      if (!workspaceDisposedRef.current) setEditorNotice(moved.length
        ? t("codeReview.files.partialMove", { moved: moved.length, total: sources.length })
        : t(String(error) === "codeReviewEntryExists" ? "codeReview.files.alreadyExists" : "codeReview.files.moveFailed"), "error");
    } finally {
      movingEntry.current = false;
      if (moved.length) {
        const originals = sources.slice(0, moved.length);
        const changed = [...originals, ...moved];
        refreshAfterLocalMutation([...originals.map(folderName), folder], changed, changed);
        if (!workspaceDisposedRef.current) revealFile(moved[moved.length - 1]);
      }
    }
  };
  const movable = Boolean(api.moveEntry && visible && sidebarOpen && view === "files" && !inlineEntry);
  const expandFolder = (folder: string) => {
    const parts = folder.split("/");
    setExpanded((current) => new Set([...current, ...parts.map((_, i) => parts.slice(0, i + 1).join("/"))]));
  };
  const treeMove = useTreeMove(movable, expandFolder, (source, folder) => void moveMany([source], folder), {
    resolveSources: (source) => topLevelPaths(treeSelection.pathsFor(source)),
    moveMany: (sources, folder) => void moveMany(sources, folder),
    formatMultiLabel: (count) => t("docs.clipboardCount", { count }),
  });
  const importFiles = async (path: string, token?: string | null) => {
    if (token === null) {
      onGlobalNotice({ text: t("codeReview.files.clipboardLimit"), tone: "error" });
      return;
    }
    const result = await pasteFinderFiles?.(project.id, path, token);
    if (path && result?.added && !workspaceDisposedRef.current) expandFolder(path);
  };
  const canDrop = Boolean(treeDrop && pasteFinderFiles && visible && sidebarOpen && view === "files" && !inlineEntry);
  useNativeTreeDrop(treeDrop, list, canDrop, (path, token) => void importFiles(path, token));
  const entryEditActions = (targetPath: string, pasteDirectory: string, isFolder: boolean, treeTrigger?: HTMLElement): SchemaObjectMenuAction[] => {
    return [
      ...filePathActions(t, targetPath, copy, api.entryAbsolutePath ? () => copyAbsolutePath(targetPath) : undefined),
      ...fileEditActions(t, targetPath, isFolder, {
        source: cutEntry,
        pasteLabel: pasteFinderFiles ? t("codeReview.files.moveCutHere") : undefined,
        cut: api.moveEntry ? () => {
          setCutEntry(targetPath);
          setEditorNotice(t("codeReview.files.cutNotice", { name: basename(targetPath) }), "success");
        } : undefined,
        paste: api.moveEntry && cutEntry ? () => void moveMany([cutEntry], pasteDirectory) : undefined,
        rename: api.renameEntry ? () => {
          if (editStore.protects(targetPath)) return setEditorNotice(t("codeReview.edit.pending"));
          if (treeTrigger) startInlineEntry(folderName(targetPath), isFolder ? "folder" : "file", treeTrigger, targetPath);
          else setRenameEntry(targetPath);
        } : undefined,
        remove: api.deleteEntry ? { label: t("codeReview.files.deleteItem"), run: () => {
          if (editStore.protects(targetPath)) return setEditorNotice(t("codeReview.edit.pending"));
          setDeleteError(false);
          setDeleteEntry(targetPath);
        } } : undefined,
      }),
    ];
  };
  const startInlineEntry = (directory: string, kind: CodeNewEntryKind, trigger?: HTMLElement | null, renamePath?: string) => {
    const fallbackActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inlineEntryReturnFocus.current = trigger ?? fallbackActive;
    if (directory) {
      const segments = directory.split("/");
      if (segments.some((part) => part.startsWith("."))) setShowHidden(true);
      setExpanded((current) => new Set([
        ...current,
        ...segments.map((_, index) => segments.slice(0, index + 1).join("/")),
      ]));
    }
    setSidebarOpen(true);
    setView("files");
    inlineEntryIdRef.current += 1;
    setInlineEntry({ id: inlineEntryIdRef.current, directory, kind, renamePath });
  };
  const dismissInlineEntry = (entryId: number, restoreFocus = false) => {
    if (!inlineEntry || inlineEntry.id !== entryId || inlineEntryIdRef.current !== entryId) return;
    const target = inlineEntryReturnFocus.current;
    clearInlineEntry();
    if (!restoreFocus) return;
    if (inlineEntry.renamePath) {
      setReveal({ path: inlineEntry.renamePath });
      return;
    }
    if (target?.isConnected && target.tabIndex >= 0) {
      target.focus({ preventScroll: true });
      return;
    }
    const fallbackRow = list.current?.querySelector<HTMLElement>("[data-code-row][aria-current='true']")
      ?? list.current?.querySelector<HTMLElement>("[data-code-row]");
    fallbackRow?.focus({ preventScroll: true });
  };
  const createActions = (directory: string, trigger?: HTMLElement | null, separate = false) => api.createEntry
    ? createFileActions(t, (kind) => startInlineEntry(directory, kind, trigger), separate) : [];
  const finishRename = (oldPath: string, nextPath: string, reveal = true) => {
    refreshAfterLocalMutation([folderName(oldPath), folderName(nextPath)], [oldPath, nextPath], [oldPath, nextPath]);
    if (workspaceDisposedRef.current) return;
    setCutEntry((current) => current && (current === oldPath || current.startsWith(`${oldPath}/`)) ? undefined : current);
    if (nextPath !== oldPath) {
      closeTabs(openTabs.filter((tabPath) => tabPath === oldPath || tabPath.startsWith(`${oldPath}/`)), false, { focus: reveal });
    }
    if (reveal) revealFile(nextPath);
  };
  const finishInlineEntryRef = useRef<(entry: NonNullable<typeof inlineEntry>, path: string) => void>(null);
  useLayoutEffect(() => {
    finishInlineEntryRef.current = (entry, path) => {
      const isCurrent = !workspaceDisposedRef.current && inlineEntryIdRef.current === entry.id;
      const reveal = isCurrent && sidebarOpen && view === "files";
      if (isCurrent) dismissInlineEntry(entry.id);
      if (entry.renamePath) {
        finishRename(entry.renamePath, path, reveal);
        return;
      }
      refreshAfterLocalMutation([entry.directory], entry.kind === "file" ? [path] : []);
      if (!reveal) return;
      revealFile(path);
      if (entry.kind === "file") open(path, "source");
    };
  });
  const inlineEdit: InlineEntryEdit | undefined = inlineEntry ? {
    ...inlineEntry,
    rename: inlineEntry.renamePath ? { path: inlineEntry.renamePath, name: basename(inlineEntry.renamePath) } : undefined,
    save: (name) => inlineEntry.renamePath
      ? api.renameEntry!(project.id, inlineEntry.renamePath, name)
      : api.createEntry!(project.id, inlineEntry.directory, name, inlineEntry.kind),
    onDismiss: (restoreFocus) => dismissInlineEntry(inlineEntry.id, restoreFocus),
    onSaved: (path) => finishInlineEntryRef.current?.(inlineEntry, path),
  } : undefined;
  const copyEntries = (paths: string[]) => {
    setCutEntry(undefined);
    copyFinderFiles?.(topLevelPaths(paths));
  };
  const selectionMenu = (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, path: string, folder: boolean) => {
    const rowPath = event.currentTarget.dataset.codeEntry ?? path;
    const paths = treeSelection.pathsFor(rowPath);
    if (paths.length < 2) {
      treeSelection.single(rowPath);
      return false;
    }
    contextMenu.show(event, t("docs.clipboardCount", { count: paths.length }), [
      ...(copyFinderFiles ? [{ label: t("codeReview.files.copyItem"), run: () => copyEntries(paths) }] : []),
      ...(pasteFinderFiles ? [{
        label: t(folder ? "codeReview.files.pasteItem" : "codeReview.files.pasteIntoFolder"),
        run: () => void importFiles(folder ? path : folderName(path)),
      }] : []),
      { label: t("codeReview.files.copyRelativePaths"), run: () => copy(paths.join("\n")) },
    ]);
    return true;
  };
  const folderMenu = (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, path: string) => {
    const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (selectionMenu(event, path, true)) return;
    const actions = [
      ...createActions(path, trigger),
      ...(finderMenu?.({ kind: "entry", projectId: project.id, path }, false, () => void importFiles(path)) ?? []),
      ...entryEditActions(path, path, true, event.currentTarget),
    ];
    if (actions.length) contextMenu.show(event, path ? basename(path) : project.name, actions);
  };
  const selectedPasteFolder = useRef<{ row: HTMLButtonElement; path: string } | null>(null);
  const receiveFinderCopy = (event: KeyboardEvent<HTMLElement> | React.ClipboardEvent<HTMLElement>) => {
    if (!copyFinderFiles || view !== "files" || !sidebarOpen || event.defaultPrevented) return;
    const row = event.target;
    if (!(row instanceof HTMLElement) || (!row.dataset.codeEntry && row !== list.current)) return;
    if ("key" in event && (isKeyboardComposing(event.nativeEvent)
      || !matchesCodeShortcut(event.nativeEvent, "Mod+C", usesAppleKeyboard()))) return;
    event.preventDefault();
    event.stopPropagation();
    if ("repeat" in event && event.repeat) return;
    const picked = selectedPasteFolder.current;
    const paths = treeSelection.selectedPaths(row.dataset.codeEntry);
    if (!paths.length) return;
    copyEntries(paths.length === 1 && paths[0] === row.dataset.codeEntry && picked?.row === row ? [picked.path] : paths);
  };
  const receiveFinderPaste = (event: KeyboardEvent<HTMLElement> | React.ClipboardEvent<HTMLElement>) => {
    if (!pasteFinderFiles || view !== "files" || !sidebarOpen || event.defaultPrevented) return;
    if (event.type === "keydown") {
      const key = (event as KeyboardEvent<HTMLElement>).nativeEvent;
      if (key.isComposing || key.keyCode === 229 || !matchesCodeShortcut(key, "Mod+V", usesAppleKeyboard())) return;
    }
    const target = event.target;
    if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target)
      || target.isContentEditable || target.closest("input, textarea, select, [contenteditable='true'], [role='menu'], [role='dialog']")) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "keydown" && (event as KeyboardEvent<HTMLElement>).repeat) return;
    const row = target.closest<HTMLButtonElement>("button[data-code-paste-folder]");
    const selected = selectedPasteFolder.current;
    const path = row && selected?.row === row ? selected.path : row?.dataset.codePasteFolder ?? "";
    void importFiles(path);
  };
  const tabStatusByPath = useMemo(() => {
    const map = new Map<string, TabReviewStatusInfo>();
    for (const { entry, status } of scopedStatus) {
      map.set(entry.path, {
        reviewStatus: status,
        staged: byScope.staged.has(entry.path),
      });
    }
    if (checkRun && checkRun.status !== "running") {
      for (const file of checkRun.files) {
        if (file.status !== "checked") continue;
        const existing = map.get(file.target.path) ?? {};
        const hasErrors = file.findings.some((f) => f.severity === "error");
        const hasWarnings = file.findings.some((f) => f.severity === "warning");
        map.set(file.target.path, {
          ...existing,
          hasErrors: existing.hasErrors || hasErrors,
          hasWarnings: existing.hasWarnings || hasWarnings,
        });
      }
    }
    return map;
  }, [byScope.staged, checkRun, scopedStatus]);

  const reviewedOrStagedOpenTabs = useMemo(
    () => openTabs.filter((path) => {
      if (currentTabState.pinned.includes(path)) return false;
      const info = tabStatusByPath.get(path);
      return Boolean(info?.staged || info?.reviewStatus === "reviewed");
    }),
    [currentTabState.pinned, openTabs, tabStatusByPath],
  );

  const fileTabs = useFileTabs(currentTabState,
    (change) => setTabState((prev) => change(prev ?? currentTabState)),
    (keys, options) => closeTabs(keys, false, options), contextMenu, reviewedOrStagedOpenTabs);

  const fileMenu = (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, key: string, source: "tree" | "changes" | "tab", comparison?: CodeChangeComparison) => {
    if (source === "tree" && selectionMenu(event, key, false)) return;
    const draft = drafts.get(key);
    const external = externalFiles.get(key);
    const path = draft ? draftTitle(t, draft) : external?.path ?? key;
    const edited = branchView ? branchView.files.find((entry) => entry.path === key)
      : (comparison ? byScope[comparison].get(key) : undefined) ?? (historical ? previousChanges : modernChanges ? allScoped : changed).find((entry) => entry.path === key);
    const restoreEntries = source === "changes" && edited?.comparison === "unstaged" && restorablePaths.has(key)
      ? selectedForRestore.some(({ path: selectedPath }) => selectedPath === key) ? selectedForRestore : [edited]
      : [];
    const removeNew = restoreEntries.some(({ kind }) => kind === "added");
    const tab = source === "tab";
    const trigger = source === "tree" ? event.currentTarget
      : event.currentTarget.querySelector("button") ?? event.currentTarget;
    const reveal = !draft ? revealFileInFinder(key, external) : undefined;
    const diskActions = draft || external || edited?.kind === "deleted"
      ? reveal ? [{ label: t("codeReview.files.revealFinder"), separatorBefore: true, run: reveal }] : []
      : finderMenu?.({ kind: "entry", projectId: project.id, path: key }, true, () => void importFiles(folderName(key))) ?? [];
    const useEntryEditActions = !draft && !external && edited?.kind !== "deleted" && (source === "tree" || source === "changes");
    contextMenu.show(event, path, [
      ...(!draft && !external && edited?.kind !== "deleted" ? [{ label: t("codeReview.menu.openSource"), run: () => {
        setMarkdownViews((current) => current.get(key) === "source" ? current : new Map(current).set(key, "source"));
        open(key, "source");
      } }] : []),
      ...(edited ? [{ label: t("codeReview.menu.openDiff"), run: () => open(key, "diff", edited.comparison) }] : []),
      ...(edited?.evidence ? [{ label: t("codeReview.menu.openNote"), run: () => { open(key, "diff", edited.comparison); setDock("note"); } }] : []),
      ...(source === "tree" && !draft && !external ? createActions(folderName(key), trigger, true) : []),
      ...(edited?.comparison && api.changeIndex && !historical && !branchView ? [{
        label: t(edited.comparison === "staged" ? "codeReview.gitReview.unstage" : "codeReview.gitReview.stage"),
        disabled: !indexAllowed(edited), run: () => updateIndex(edited),
      }] : []),
      ...(restoreEntries.length ? [{
        label: restoreEntries.length === 1
          ? t(removeNew ? "codeReview.gitReview.discardNewFile" : "codeReview.gitReview.restoreFile")
          : t(removeNew ? "codeReview.gitReview.discardSelected" : "codeReview.gitReview.restoreSelected", { count: restoreEntries.length }),
        leading: <ActionIcon name="undo" />,
        disabled: gitBusy || worktreeBusy, run: () => requestRestore(restoreEntries),
      }] : []),
      ...(!draft && external ? [{ label: t("codeReview.menu.copyPath"),
        separatorBefore: Boolean(edited), run: () => copy(path) }] : []),
      ...(!draft && !external && source !== "tree" ? [{ label: t("codeReview.menu.reveal"), run: () => revealFile(key) }] : []),
      ...diskActions,
      ...(useEntryEditActions
        ? entryEditActions(key, folderName(key), false, source === "tree" ? event.currentTarget : undefined)
        : !draft && !external
          ? filePathActions(t, key, copy, api.entryAbsolutePath ? () => copyAbsolutePath(key) : undefined) : []),
      ...(tab ? fileTabs.actions(key, !draft) : []),
    ], trigger);
  };

  const renderChange = ({ entry, status: review }: { entry: CodeReviewChange; status: NoteStatus }) => {
    const scopeBadges = !grouped && !branchView && gitScope === "all" && entry.comparison ? (["staged", "unstaged"] as const)
      .filter((comparison) => byScope[comparison].has(entry.path)) : [];
    const scopeLabel = scopeBadges.length > 1 ? t("codeReview.gitReview.both")
      : scopeBadges[0] ? t(`codeReview.gitReview.${scopeBadges[0]}`) : undefined;
    const untracked = entry.kind === "added" && (entry.comparison === "unstaged"
      || (!entry.comparison && !entry.staged && !branchView && !historical));
    const kind = untracked ? "untracked" : entry.kind;
    const kindLabel = t(`codeReview.kind.${kind}`);
    const reviewLabel = git || review !== "pending" ? t(`codeReview.${review}`) : undefined;
    const folder = folderName(entry.path);
    const filename = basename(entry.path);
    const selected = entry.path === active && (!grouped || entry.comparison === change?.comparison);
    const canRestore = entry.comparison === "unstaged" && restorablePaths.has(entry.path);
    const showIndexAction = Boolean(api.changeIndex && git && entry.comparison && entry.evidence
      && !historical && !branchView && entry.kind !== "conflict");
    const staged = entry.comparison === "staged";
    const rowIndexBusy = Boolean(indexPending && indexInput && "path" in indexInput && indexInput.path === entry.path && indexInput.comparison === entry.comparison);
    const rowRestoreBusy = Boolean(restoreMutation.isPending && restoreMutation.variables?.files.some((item) => item.path === entry.path));
    const resolveConflict = entry.kind === "conflict" && api.conflicts && !historical && !branchView && !activePrDiff;
    const actionCount = Number(canRestore) + Number(showIndexAction) + Number(Boolean(resolveConflict));
    const selectedForReset = canRestore && restoreSelectedPaths.has(entry.path);
    return <li key={entry.path} className="code-review-change-row" data-restore-selected={selectedForReset || undefined}
      data-action-count={actionCount || undefined}
      data-busy={rowIndexBusy || rowRestoreBusy ? "true" : undefined}
      onContextMenu={(event) => fileMenu(event, entry.path, "changes", entry.comparison)}
      onKeyDown={(event) => { if (isCodeContextMenuKey(event)) fileMenu(event, entry.path, "changes", entry.comparison); }}>
      <button type="button" className="code-review-change" data-code-row=""
        data-change-path={entry.path} data-change-comparison={entry.comparison}
        aria-haspopup="menu" aria-keyshortcuts="Shift+F10"
        aria-label={[filename, kindLabel, folder, scopeLabel, reviewLabel].filter(Boolean).join(" · ")}
        aria-current={selected ? "true" : undefined} aria-pressed={canRestore ? selectedForReset : undefined} title={entry.path}
        onClick={(event) => selectChange(event, entry)}
        onDoubleClick={(event) => {
          if (!event.shiftKey && !event.metaKey && !event.ctrlKey) {
            open(entry.path, "diff", branchView ? undefined : entry.comparison ?? null, { preview: false });
          }
        }}>
        <CodeFileIcon path={entry.path} />
        <span className="code-review-change-label">
          <span className="code-review-filename">{filename}</span>
          {folder && <span className="code-review-path">{folder}</span>}
          {scopeBadges.length > 0 && <span className="code-review-git-badges"
            aria-label={scopeBadges.length > 1 ? scopeLabel : undefined}>
            {scopeBadges.map((scope) => <span key={scope}>{t(`codeReview.gitReview.${scope}`)}</span>)}
          </span>}
        </span>
        <span className="code-review-change-marks" aria-hidden="true">
          {review !== "pending" && <span className="code-review-disposition" data-status={review} title={reviewLabel}>
            <ActionIcon name={reviewMarks[review]} />
          </span>}
          <span className="code-review-kind" data-kind={kind} title={kindLabel}>{changeMarks[kind]}</span>
        </span>
      </button>
      {actionCount > 0 && <div className="code-review-row-actions">
        {resolveConflict && <IconButton icon="git" className="code-review-row-action"
          label={t("codeConflict.resolvePath", { path: entry.path })} floatingTooltip={t("codeConflict.title")}
          onClick={event => { event.currentTarget.focus(); setConflictPath(entry.path); }} />}
        {canRestore && <IconButton icon="undo" className="code-review-row-action"
          busy={rowRestoreBusy}
          label={t(untracked ? "codeReview.gitReview.discardNewPath" : "codeReview.gitReview.restorePath", { path: entry.path })}
          floatingTooltip={t(untracked ? "codeReview.gitReview.discardNewFile" : "codeReview.gitReview.restoreFile")}
          disabled={gitBusy || worktreeBusy} onClick={() => requestRestore([entry])} />}
        {showIndexAction && <IconButton icon={staged ? "remove" : "add"} className="code-review-row-action"
          busy={rowIndexBusy}
          label={t(staged ? "codeReview.gitReview.unstagePath" : "codeReview.gitReview.stagePath", { path: entry.path })}
          floatingTooltip={t(staged ? "codeReview.gitReview.unstage" : "codeReview.gitReview.stage")}
          disabled={!indexAllowed(entry)} onClick={(event) => updateIndex(entry, event.currentTarget)} />}
      </div>}
    </li>;
  };

  const quickOpenRecent = useMemo(
    () => [...recentFiles, ...openTabs.filter((key) => !key.startsWith("\0"))],
    [openTabs, recentFiles],
  );
  const quickOpenUntracked = useMemo(
    () => changed.filter((entry) => entry.kind === "added" && !entry.indexOnly).map((entry) => entry.path),
    [changed],
  );
  const quickOpenUnavailable = useMemo(
    () => new Set(changed.filter((entry) => entry.kind === "deleted").map((entry) => entry.path)),
    [changed],
  );

  const commentsReviewKey = activePrDiff ? prReviewKey(project.key, activePrDiff) : branchReviewKey ?? project.key;
  const legacyBranchKey = branchView ? JSON.stringify([project.key, "branch", branchView.target]) : undefined;
  const legacyComments = useMemo(() => {
    void lineCommentRevision;
    void noteRevision;
    if (!legacyBranchKey) return [];
    return [
      ...Object.entries(listProjectLineComments(legacyBranchKey)).flatMap(([path, comments]) =>
        comments.map(({ line, text }) => `${path}:${line} — ${text}`)),
      ...listProjectReviewNotes(legacyBranchKey).map(({ path, latest }) =>
        `${path} — ${latest.note || t(`codeReview.${latest.status}`)}`),
    ];
  }, [legacyBranchKey, lineCommentRevision, noteRevision, t]);
  const lastObservedHeadRef = useRef<{ projectKey: string; head: string | null } | null>(null);
  useEffect(() => {
    if (!changes.data || changes.isPending || branchView || historical) return;
    const headSha = changes.data.git?.head ?? null;
    const prev = lastObservedHeadRef.current;
    const headChanged = Boolean(
      prev
      && prev.projectKey === project.key
      && headSha
      && prev.head
      && headSha !== prev.head,
    );
    const baselineSha = changes.data.git?.baseline ?? project.baseline ?? null;
    const baselineAdvanced = Boolean(
      (!prev || prev.projectKey !== project.key)
      && headSha
      && baselineSha
      && headSha !== baselineSha,
    );
    lastObservedHeadRef.current = { projectKey: project.key, head: headSha };
    if (!headChanged && !baselineAdvanced) return;
    const activePaths = new Set(allScoped.map((entry) => entry.path));
    // A commit can remove a pending repair from Git's list. Only a reviewer
    // can close feedback that belongs to a retained round.
    if (changes.data.limited) return;
    for (const round of readRounds()) {
      if (round.reviewKey === project.key) for (const item of round.items) activePaths.add(item.path);
    }
    archiveCommittedReviewNotes(project.key, activePaths, headSha);
    archiveCommittedLineComments(project.key, activePaths, headSha);
  }, [allScoped, branchView, changes.data, changes.isPending, historical, project.baseline, project.key]);

  const projectReviewNotes = useMemo(() => {
    void noteRevision;
    return listProjectReviewNotes(commentsReviewKey);
  }, [commentsReviewKey, noteRevision]);
  const projectLineComments = useMemo(() => {
    void lineCommentRevision;
    return listProjectLineComments(commentsReviewKey);
  }, [commentsReviewKey, lineCommentRevision]);
  const totalCommentsCount = useMemo(
    () => projectReviewNotes.filter((entry) => isReviewNoteOpen(entry.latest)).length
      + Object.values(projectLineComments).reduce((sum, items) => sum + items.filter(isLineCommentOpen).length, 0),
    [projectLineComments, projectReviewNotes],
  );

  const { activeTask: highlightedTask, explicitTaskId, tasks: activeContextTasks, selectTask, setActiveTaskId } = useActiveTask();
  const [localPendingTaskUrl, setLocalPendingTaskUrl] = useState<ParsedGitHubUrl | null>(null);
  const [projectAgentTasks, setProjectAgentTasks] = useState<AgentTaskRecord[]>([]);
  const [managedWorktrees, setManagedWorktrees] = useState<GitHubManagedWorktreeRecord[]>([]);
  const [githubAccounts, setGithubAccounts] = useState<GitHubAccountSummary[]>([]);
  const [repoBinding, setRepoBinding] = useState<GitHubRepoBinding | null>(null);
  const [gitRemotes, setGitRemotes] = useState<GitRemoteInfo[]>([]);
  const [startWorkDetail, setStartWorkDetail] = useState<GitHubTaskDetail | null>(null);
  const [draftPrModalState, setDraftPrModalState] = useState<{
    owner: string;
    repo: string;
    host: string;
    remoteName?: string;
    accountId?: string | null;
    accountLogin?: string | null;
    defaultBaseBranch?: string;
    defaultHeadBranch?: string;
    task?: AgentTaskRecord | null;
    detail?: GitHubTaskDetail | null;
    pipelineProof?: PipelineDraftPrProof;
  } | null>(null);
  const [reviewSummaryModalState, setReviewSummaryModalState] = useState<{
    detail: GitHubTaskDetail;
    localHeadSha?: string | null;
    task?: AgentTaskRecord | null;
    accountId?: string | null;
  } | null>(null);
  const [dispatchModalState, setDispatchModalState] = useState<{
    detail: GitHubTaskDetail;
    mode: "develop" | "review";
    selectedCommentKeys: string[];
  } | null>(null);

  const [githubMetaLoadedProjectId, setGithubMetaLoadedProjectId] = useState<string | null>(null);
  const [tasksLiveStatus, setTasksLiveStatus] = useState<CodeTasksLiveStatus>({
    actionableCount: 0,
    unreadUpdatesCount: 0,
    syncing: false,
  });
  const [reviewPrBusy, setReviewPrBusy] = useState(false);
  const reviewPrBusyRef = useRef(false);
  const cleaningWorktreesRef = useRef<Set<string>>(new Set());
  const reviewSummarySeqRef = useRef(0);
  const dispatchFetchSeqRef = useRef(0);
  const accountsEventSeqRef = useRef(0);

  const prDiffFilesQuery = useQuery({
    queryKey: ["code-review", "pr-diff-files", project.id, activePrDiff?.baseSha ?? "", activePrDiff?.headSha ?? ""],
    enabled: Boolean(activePrDiff),
    queryFn: () => codeReviewPrDiffFiles(project.id, activePrDiff!.baseSha, activePrDiff!.headSha),
    retry: false,
  });

  const stableRepoKey = resolveCodeProjectRepoKey(project) ?? project.key;
  const prRange = usePrRange(project.id, stableRepoKey, project.key, activePrDiff,
    prDiffFilesQuery.isError ? undefined : prDiffFilesQuery.data, Boolean(prDiffFilesQuery.isFetching || worktreeBusy || gitBusy));

  const prDiffEntries = useMemo<PrDiffFileEntry[]>(
    () => (activePrDiff && !prDiffFilesQuery.isError ? (prDiffFilesQuery.data?.files ?? []) : []),
    [activePrDiff, prDiffFilesQuery.isError, prDiffFilesQuery.data?.files],
  );

  const prEvidence = activePrDiff ? `pr:${activePrDiff.number}:${activePrDiff.baseSha}:${activePrDiff.headSha}` : undefined;
  const prDiffChanges = useMemo(() => prChanges(prDiffEntries, prEvidence), [prEvidence, prDiffEntries]);
  const visiblePrEntries = prRange.incremental && prRange.summary ? prRange.summary.files : prDiffEntries;
  const visiblePrChanges = useMemo(() => visiblePrEntries === prDiffEntries ? prDiffChanges : prChanges(visiblePrEntries),
    [prDiffEntries, prDiffChanges, visiblePrEntries]);
  const visiblePrBase = prRange.incremental && prRange.summary ? prRange.summary.baseSha : activePrDiff?.baseSha;
  const prImpact = activePrDiff && prRange.summary && prRange.summary.headSha === activePrDiff.headSha
    && prRange.summary.baseSha === visiblePrBase ? prRange.summary : undefined;

  const prDiffEntryByPath = useMemo(() => {
    const map = new Map<string, PrDiffFileEntry>();
    for (const entry of prDiffEntries) {
      map.set(entry.path, entry);
    }
    return map;
  }, [prDiffEntries]);

  const activePrDiffEntry = activePrDiff && active
    ? prRange.incremental ? visiblePrEntries.find(entry => entry.path === active) : prDiffEntryByPath.get(active) : undefined;

  const prDiffContentQuery = useQuery({
    queryKey: [
      "code-review",
      "pr-diff-content",
      project.id,
      visiblePrBase ?? "",
      activePrDiff?.headSha ?? "",
      activePrDiffEntry?.path ?? "",
      activePrDiffEntry?.previousPath ?? "",
    ],
    enabled: Boolean(activePrDiff && activePrDiffEntry),
    queryFn: () =>
      codeReviewPrDiffFileContent(
        project.id,
        visiblePrBase!,
        activePrDiff!.headSha,
        activePrDiffEntry!.path,
        activePrDiffEntry!.previousPath,
      ),
    retry: false,
  });

  const openFirstPrDiffFile = useEffectEvent((firstPath: string) => {
    open(firstPath, "diff");
  });
  useEffect(() => {
    if (!activePrDiff || !visiblePrEntries.length || activePrDiffEntry) return;
    const frame = requestAnimationFrame(() => openFirstPrDiffFile(visiblePrEntries[0].path));
    return () => cancelAnimationFrame(frame);
  }, [activePrDiff, activePrDiffEntry, visiblePrEntries]);

  useEffect(() => {
    let activeLoad = true;
    let taskLoad = 0;
    void Promise.all([
      listAgentTasks(stableRepoKey).catch(() => [] as AgentTaskRecord[]),
      githubListManagedWorktrees(stableRepoKey).catch(() => [] as GitHubManagedWorktreeRecord[]),
      githubListAccounts().catch(() => [] as GitHubAccountSummary[]),
      githubGetRepoBinding(stableRepoKey).catch(() => null),
      codeReviewListGitRemotes(project.id).catch(() => [] as GitRemoteInfo[]),
    ]).then(([tasks, wts, accounts, binding, remotes]) => {
      if (!activeLoad) return;
      if (taskLoad === 0) {
        setProjectAgentTasks(tasks);
        setManagedWorktrees(wts);
      }
      setGithubAccounts(accounts);
      setRepoBinding(binding);
      setGitRemotes(remotes.filter((r) => r.isGithubLike && Boolean(r.host) && Boolean(r.owner) && Boolean(r.repo)));
      setGithubMetaLoadedProjectId(project.id);
    });
    const onAgentRecordsChanged = () => {
      const seq = ++taskLoad;
      void Promise.all([
        listAgentTasks(stableRepoKey).catch(() => [] as AgentTaskRecord[]),
        githubListManagedWorktrees(stableRepoKey).catch(() => [] as GitHubManagedWorktreeRecord[]),
      ]).then(([tasks, wts]) => {
        if (!activeLoad || seq !== taskLoad) return;
        setProjectAgentTasks(tasks);
        setManagedWorktrees(wts);
      });
    };
    const onGitHubAccountsChanged = () => {
      const seq = ++accountsEventSeqRef.current;
      dispatchFetchSeqRef.current += 1;
      reviewSummarySeqRef.current += 1;
      setSelectedGitHubTask(null);
      setDispatchModalState(null);
      setStartWorkDetail(null);
      setDraftPrModalState(null);
      setReviewSummaryModalState(null);
      void Promise.all([
        githubListAccounts().catch(() => null),
        githubGetRepoBinding(stableRepoKey).catch(() => undefined),
      ]).then(([accounts, binding]) => {
        if (!activeLoad || seq !== accountsEventSeqRef.current) return;
        if (accounts !== null) setGithubAccounts(accounts);
        if (binding !== undefined) setRepoBinding(binding);
      });
    };
    window.addEventListener(AGENT_RECORDS_CHANGED_EVENT, onAgentRecordsChanged);
    window.addEventListener(GITHUB_ACCOUNTS_CHANGED_EVENT, onGitHubAccountsChanged);
    return () => {
      activeLoad = false;
      window.removeEventListener(AGENT_RECORDS_CHANGED_EVENT, onAgentRecordsChanged);
      window.removeEventListener(GITHUB_ACCOUNTS_CHANGED_EVENT, onGitHubAccountsChanged);
    };
  }, [project.id, stableRepoKey]);

  const currentWorktree = useMemo(
    () => git?.worktrees?.find((wt) => wt.current) ?? null,
    [git?.worktrees],
  );
  const currentWorktreePath = currentWorktree?.path ?? null;
  const roundWatchKey = useMemo(() => JSON.stringify([git?.head, indexRevision, impactRevision]), [git?.head, indexRevision, impactRevision]);
  const checkoutTask = useMemo(() => {
    const candidates = activeContextTasks.filter(task => task.stage !== "done" && inCheckout(task, stableRepoKey, currentWorktreePath));
    const selected = scopedTask(candidates, explicitTaskId);
    return selected && taskWorktree(selected, git?.worktrees ?? [], managedWorktrees) ? selected : undefined;
  }, [activeContextTasks, currentWorktreePath, explicitTaskId, git?.worktrees, managedWorktrees, stableRepoKey]);
  const activeTask = highlightedTask?.id === checkoutTask?.id ? checkoutTask : undefined;
  const roundContext = useMemo(() => {
    if (!api.reviewRound || !git || !currentWorktreePath) return;
    const task = checkoutTask;
    const ref = task?.externalRef;
    const linked = !activePrDiff || (ref && matchesRepoCoordinates(ref.host, ref.owner, ref.repo, activePrDiff)
      && (ref.kind === "pr" ? ref.number : ref.linkedPrNumber) === activePrDiff.number);
    return { api, projectKey: project.key, projectId: project.id, repoKey: stableRepoKey, path: currentWorktreePath,
      branch: git.branch, indexRevision: git.indexRevision, base: activePrDiff?.baseSha ?? branchView?.base,
      prKey: activePrDiff ? prReviewKey(project.key, activePrDiff) : undefined, prHead: activePrDiff?.headSha, prEvidence,
      taskId: linked ? task?.id : undefined, taskRevision: linked ? task?.revision : undefined, historical };
  }, [api, project, stableRepoKey, git, currentWorktreePath, checkoutTask, activePrDiff, prEvidence, branchView, historical]);

  const rangeBlocked = Boolean(changes.isError || editPending || worktreeBusy || gitBusy || !cleanRangeCheckout(changes.data));
  const deliveryWatchKey = useMemo(() => branchView || activePrDiff
    ? JSON.stringify([roundWatchKey, branchView?.base, visiblePrBase, prImpact?.mergeBaseSha, rangeBlocked]) : roundWatchKey,
    [activePrDiff, branchView, roundWatchKey, visiblePrBase, prImpact?.mergeBaseSha, rangeBlocked]);
  const delivery = useDeliverySamples(commentsReviewKey, deliveryWatchKey, git?.branch, roundContext?.taskId, roundContext?.taskRevision, roundContext?.base);
  const currentManagedWorktree = useMemo(() => {
    if (currentWorktree?.primary) return null;
    if (currentWorktreePath) {
      const byPath = managedWorktrees.filter(wt => worktreePathKey(wt.worktreePath) === worktreePathKey(currentWorktreePath));
      return byPath.length === 1 ? byPath[0] : null;
    }
    if (git?.branch && git.branch !== "HEAD") {
      return managedWorktrees.find((wt) => wt.branch === git.branch) ?? null;
    }
    return null;
  }, [currentWorktree?.primary, currentWorktreePath, git?.branch, managedWorktrees]);

  const primaryBranchName = useMemo(() => {
    const primary = git?.worktrees?.find((wt) => wt.primary)?.branch;
    if (primary && primary !== "HEAD") return primary;
    if (git?.branch && git.branch !== "HEAD") return git.branch;
    return "main";
  }, [git?.branch, git?.worktrees]);

  useEffect(() => {
    setPrFix(undefined);
  }, [selectedGitHubTask, project.id, repoBinding?.accountId, offlineMode]);
  const effectiveTaskAccountId = selectedGitHubTask?.binding?.accountId ?? repoBinding?.accountId ?? null;

  const selectedTaskRepoMatched = useMemo(() => {
    if (!selectedGitHubTask) return true;
    if (githubMetaLoadedProjectId !== project.id) return true;
    return gitRemotes.some((remote) =>
      matchesRepoCoordinates(remote.host, remote.owner, remote.repo, selectedGitHubTask.item),
    );
  }, [gitRemotes, githubMetaLoadedProjectId, project.id, selectedGitHubTask]);

  const resolveTaskRef = useCallback((ref: Parameters<typeof taskRefKey>[0]) => {
    const pool = activeContextTasks.length > 0 ? activeContextTasks : projectAgentTasks;
    return taskForExternalRef(ref, stableRepoKey, pool, managedWorktrees, explicitTaskId);
  }, [activeContextTasks, explicitTaskId, managedWorktrees, projectAgentTasks, stableRepoKey]);

  const findLocalTaskForRef = useCallback((ref: Parameters<typeof taskRefKey>[0]) => resolveTaskRef(ref).task, [resolveTaskRef]);
  const findManagedWorktreeForRef = useCallback((ref: Parameters<typeof taskRefKey>[0]) => resolveTaskRef(ref).managed, [resolveTaskRef]);
  const allowTaskRef = useCallback((item: GitHubTaskItem) => {
    if (!resolveTaskRef(item).ambiguous) return true;
    onGlobalNotice({ text: t("codeParallel.choose"), tone: "warning" });
    return false;
  }, [onGlobalNotice, resolveTaskRef, t]);

  const resolveAccountLogin = useCallback(
    (accountId: string | null | undefined, host: string): string | null => {
      if (accountId) {
        const byId = githubAccounts.find((acc) => acc.id === accountId);
        if (byId) return byId.login;
      }
      const byHost = githubAccounts.find((acc) => acc.host.toLowerCase() === host.toLowerCase());
      return byHost?.login ?? githubAccounts[0]?.login ?? null;
    },
    [githubAccounts],
  );

  const summaryEvidence = useMemo(() => {
    if (!reviewSummaryModalState) return null;
    const { detail: { item }, task } = reviewSummaryModalState;
    return collectPrSummaryInput(project.key, item, task);
  }, [reviewSummaryModalState, project.key]);

  const effectivePendingTaskUrl = localPendingTaskUrl ?? pendingTaskUrl ?? null;
  const handleConsumePendingTaskUrl = useCallback(() => {
    if (localPendingTaskUrl) {
      setLocalPendingTaskUrl(null);
    } else {
      onConsumePendingTaskUrl?.();
    }
  }, [localPendingTaskUrl, onConsumePendingTaskUrl]);

  const activatePendingTaskUrl = useEffectEvent(() => {
    setView("tasks");
    setSidebarOpen(true);
  });
  useEffect(() => {
    if (!pendingTaskUrl) return;
    const frame = requestAnimationFrame(() => activatePendingTaskUrl());
    return () => cancelAnimationFrame(frame);
  }, [pendingTaskUrl]);

  const handleCleanWorktree = useCallback(async (worktreePath: string) => {
    if (!worktreePath || cleaningWorktreesRef.current.has(worktreePath)) return;
    cleaningWorktreesRef.current.add(worktreePath);
    try {
      const report = await codeReviewInspectWorktreeSafety(project.id, worktreePath);
      if (report.isPrimary) {
        const msg = t("codeReview.tasks.worktreePrimaryCannotClean");
        onGlobalNotice({ text: msg, tone: "error" });
        return;
      }
      let force = false;
      if (report.exists && !report.safeToRemove) {
        const confirmed = window.confirm(
          t("codeReview.tasks.cleanWorktreeConfirmDirty", {
            dirty: report.dirtyFiles,
            untracked: report.untrackedFiles,
            unpushed: report.unpushedCommits,
          }),
        );
        if (!confirmed) return;
        force = true;
      }

      let removalProjectId = project.id;
      if (worktreePath === currentWorktreePath) {
        const primaryPath = git?.worktrees?.find((w) => w.primary)?.path;
        if (!primaryPath || !onSwitchWorktreeAsync) {
          const msg = t("codeReview.worktrees.failed");
          onGlobalNotice({ text: msg, tone: "error" });
          return;
        }
        const switched = await onSwitchWorktreeAsync(primaryPath);
        removalProjectId = switched.id;
        onSetActivePrDiff(null);
      }

      await codeReviewRemoveManagedWorktree(removalProjectId, worktreePath, force);
      await githubDeleteManagedWorktreeRecord(stableRepoKey, worktreePath);

      const tasks = await listAgentTasks(stableRepoKey).catch(() => projectAgentTasks);
      const matchingTasks = tasks.filter((task) => task.deviceWorktreePath === worktreePath);
      const now = new Date().toISOString();
      for (const matchingTask of matchingTasks) {
        await saveAgentTask({
          ...matchingTask,
          deviceWorktreePath: null,
          updatedAt: now,
        });
      }

      if (!workspaceDisposedRef.current) {
        setManagedWorktrees((prev) => prev.filter((wt) => wt.worktreePath !== worktreePath));
        refreshChanges();
      }
      onGlobalNotice({ text: t("codeReview.tasks.cleanWorktreeDone"), tone: "success" });
    } catch (err) {
      const msg = parseGitHubError(err).message || t("settings.github.unexpectedError");
      onGlobalNotice({ text: msg, tone: "error" });
    } finally {
      cleaningWorktreesRef.current.delete(worktreePath);
    }
  }, [currentWorktreePath, git?.worktrees, onGlobalNotice, onSetActivePrDiff, onSwitchWorktreeAsync, project.id, projectAgentTasks, refreshChanges, stableRepoKey, t]);

  const resolveTaskHeadBranch = useCallback(
    (task: AgentTaskRecord | null | undefined, detail?: GitHubTaskDetail | null): string => {
      if (task?.deviceWorktreePath) {
        const wtRecord = managedWorktrees.find((wt) => wt.worktreePath === task.deviceWorktreePath);
        if (wtRecord?.branch && wtRecord.branch !== "HEAD") return wtRecord.branch;
        const gitWt = git?.worktrees?.find((wt) => wt.path === task.deviceWorktreePath);
        if (gitWt?.branch && gitWt.branch !== "HEAD") return gitWt.branch;
      }
      if (detail) {
        const refWt = findManagedWorktreeForRef(detail.item);
        if (refWt?.branch && refWt.branch !== "HEAD") return refWt.branch;
      } else if (task?.externalRef) {
        const refWt = findManagedWorktreeForRef(task.externalRef);
        if (refWt?.branch && refWt.branch !== "HEAD") return refWt.branch;
      }
      if (git?.branch && git.branch !== "HEAD") return git.branch;
      if (detail?.item.headRef && detail.item.headRef !== "HEAD") return detail.item.headRef;
      return "";
    },
    [findManagedWorktreeForRef, git?.branch, git?.worktrees, managedWorktrees],
  );

  const openDraftPrForDetail = useCallback((detail: GitHubTaskDetail) => {
    const localTask = findLocalTaskForRef(detail.item);
    const matchingRemote = gitRemotes.find((r) => matchesRepoCoordinates(r.host, r.owner, r.repo, detail.item));
    const accountId = selectedGitHubTask?.binding?.accountId ?? repoBinding?.accountId ?? null;
    setDraftPrModalState({
      owner: detail.item.owner,
      repo: detail.item.repo,
      host: detail.item.host,
      remoteName: matchingRemote?.name ?? selectedGitHubTask?.binding?.remoteName ?? repoBinding?.remoteName ?? "origin",
      accountId,
      accountLogin: resolveAccountLogin(accountId, detail.item.host),
      defaultBaseBranch: detail.item.baseRef ?? primaryBranchName,
      defaultHeadBranch: resolveTaskHeadBranch(localTask, detail),
      task: localTask,
      detail,
    });
  }, [findLocalTaskForRef, gitRemotes, primaryBranchName, repoBinding?.accountId, repoBinding?.remoteName, resolveAccountLogin, resolveTaskHeadBranch, selectedGitHubTask?.binding?.accountId, selectedGitHubTask?.binding?.remoteName]);

  const openDraftPrForTask = useCallback((task: AgentTaskRecord, pipelineProof?: PipelineDraftPrProof) => {
    const ext = task.externalRef;
    const fallbackRemote = gitRemotes.find((r) => r.name === "origin") ?? gitRemotes[0];
    const host = ext?.host ?? repoBinding?.host ?? fallbackRemote?.host;
    const owner = ext?.owner ?? repoBinding?.owner ?? fallbackRemote?.owner;
    const repo = ext?.repo ?? repoBinding?.repo ?? fallbackRemote?.repo;
    if (!host || !owner || !repo) return;
    const matchingRemote = gitRemotes.find((r) => matchesRepoCoordinates(r.host, r.owner, r.repo, { host, owner, repo }));
    const accountId = repoBinding?.accountId ?? null;
    setDraftPrModalState({
      owner,
      repo,
      host,
      remoteName: matchingRemote?.name ?? repoBinding?.remoteName ?? "origin",
      accountId,
      accountLogin: resolveAccountLogin(accountId, host),
      defaultBaseBranch: primaryBranchName,
      defaultHeadBranch: pipelineProof?.branch ?? resolveTaskHeadBranch(task, null),
      task,
      detail: null,
      pipelineProof,
    });
  }, [gitRemotes, primaryBranchName, repoBinding?.accountId, repoBinding?.host, repoBinding?.owner, repoBinding?.remoteName, repoBinding?.repo, resolveAccountLogin, resolveTaskHeadBranch]);

  const openReviewSummaryForDetail = useCallback((detail: GitHubTaskDetail) => {
    const localTask = findLocalTaskForRef(detail.item);
    setReviewSummaryModalState({
      detail,
      localHeadSha: localTask?.externalRef?.headSha ?? null,
      task: localTask,
      accountId: effectiveTaskAccountId,
    });
  }, [effectiveTaskAccountId, findLocalTaskForRef]);

  const openReviewSummaryForTask = useCallback(async (task: AgentTaskRecord) => {
    const ext = task.externalRef;
    if (!ext) return;
    const seq = ++reviewSummarySeqRef.current;
    const accountId = repoBinding?.accountId ?? null;
    try {
      const detail = await githubGetTaskDetail({
        host: ext.host,
        owner: ext.owner,
        repo: ext.repo,
        kind: ext.kind,
        number: ext.number,
        accountId,
      });
      if (workspaceDisposedRef.current || seq !== reviewSummarySeqRef.current) return;
      setReviewSummaryModalState({
        detail,
        localHeadSha: ext.headSha ?? null,
        task,
        accountId,
      });
    } catch {
      if (workspaceDisposedRef.current || seq !== reviewSummarySeqRef.current) return;
      const fallbackDetail: GitHubTaskDetail = {
        item: {
          kind: ext.kind,
          number: ext.number,
          title: task.title.replace(/^#\d+\s+/, "") || `#${ext.number}`,
          state: "open",
          isDraft: false,
          author: "",
          authorAssociation: "NONE",
          assignees: [],
          requestedReviewers: [],
          checkState: null,
          linkedPrNumbers: ext.linkedPrNumber ? [ext.linkedPrNumber] : [],
          updatedAt: task.updatedAt,
          url: ext.url,
          baseRef: null,
          headRef: null,
          baseSha: ext.baseSha ?? null,
          headSha: ext.headSha ?? null,
          isFork: false,
          repoId: ext.repoId,
          host: ext.host,
          owner: ext.owner,
          repo: ext.repo,
        },
        body: task.goal,
        hasHiddenHtmlComments: false,
        comments: [],
        checks: [],
        linkedPrs: [],
        fetchedAt: new Date().toISOString(),
        fromCache: true,
      };
      setReviewSummaryModalState({
        detail: fallbackDetail,
        localHeadSha: ext.headSha ?? null,
        task,
        accountId,
      });
    }
  }, [repoBinding?.accountId]);

  const checkTaskBeforeBinding = useCallback(async (item: GitHubTaskItem) => {
    const shown = resolveTaskRef(item);
    const tasks = await listAgentTasks(stableRepoKey);
    const saved = taskForExternalRef(item, stableRepoKey, tasks, [], explicitTaskId);
    if (shown.ambiguous || saved.ambiguous) throw new Error(t("codeParallel.choose"));
    if (workspaceDisposedRef.current || saved.task?.id !== shown.task?.id || saved.task?.revision !== shown.task?.revision
      || saved.task?.updatedAt !== shown.task?.updatedAt
      || saved.task?.deviceWorktreePath !== shown.task?.deviceWorktreePath) throw new Error(t("codeParallel.stale"));
  }, [explicitTaskId, resolveTaskRef, stableRepoKey, t]);

  const verifyTaskCheckout = useCallback(async (task: AgentTaskRecord) => {
    const seq = accountsEventSeqRef.current;
    const result = await Promise.all([
      listAgentTasks(stableRepoKey), api.changes(project.id), githubListManagedWorktrees(stableRepoKey),
    ]).catch(() => null);
    if (workspaceDisposedRef.current || seq !== accountsEventSeqRef.current) return null;
    if (result) {
      const [tasks, changes, records] = result;
      const saved = tasks.find(item => item.id === task.id && item.repoKey === stableRepoKey);
      if (saved && sameTaskBinding(saved, task) && saved.stage === task.stage && saved.interactionMode === task.interactionMode
        && (saved.externalRef ? taskRefKey(saved.externalRef) : "") === (task.externalRef ? taskRefKey(task.externalRef) : "")) {
        const tree = taskWorktree(saved, changes.git?.worktrees ?? [], records);
        if (tree) return { saved, tree };
      }
    }
    onGlobalNotice({ text: t("codeParallel.stale"), tone: "error" });
    return null;
  }, [api, onGlobalNotice, project.id, stableRepoKey, t]);

  const revealTask = useCallback(async (path: string | null, task?: AgentTaskRecord | null) => {
    let activeProjectId = project.id;
    if (path && worktreePathKey(path) !== worktreePathKey(currentWorktreePath ?? "")) {
      if (!onSwitchWorktreeAsync) {
        onGlobalNotice({ text: t("codeReview.worktrees.failed"), tone: "error" });
        return null;
      }
      // The existing mutation prompts about unsaved files and reports cancellation.
      try { activeProjectId = (await onSwitchWorktreeAsync(path, true)).id; } catch { return null; }
    } else {
      onSetActivePrDiff(null);
      onChangesView("local");
      setPreviousReview(false);
    }
    // Keep worktree selection and task selection consistent even after a cancelled switch.
    if (task) setActiveTaskId(task.id);
    return activeProjectId;
  }, [currentWorktreePath, onChangesView, onGlobalNotice, onSetActivePrDiff, onSwitchWorktreeAsync, project.id, setActiveTaskId, t]);

  const handleContinueTaskWork = useCallback(async (task: AgentTaskRecord) => {
    const verified = await verifyTaskCheckout(task);
    if (!verified || !await revealTask(verified.tree.path, verified.saved)) return;
    if (canCompare && !workspaceDisposedRef.current) {
      setView("changes");
      setSelectedGitHubTask(null);
    }
  }, [canCompare, revealTask, setView, verifyTaskCheckout]);

  const preparePrWorktreeForDetail = useCallback(async (
    detail: GitHubTaskDetail,
    options?: { openChanges?: boolean; switchWorktree?: boolean },
  ): Promise<{ worktreePath: string | null; task: AgentTaskRecord }> => {
    const { item } = detail;
    await checkTaskBeforeBinding(item);
    const remoteName = selectedGitHubTask?.binding?.remoteName ?? repoBinding?.remoteName ?? "origin";
    let targetSha = item.headSha;
    let createdWorktreePath: string | null = null;
    let createdHeadSha: string | null = targetSha;

    let wt: Awaited<ReturnType<typeof codeReviewCreateManagedWorktree>>;
    try {
      if (!targetSha) throw new Error("git_ref_not_found::Missing PR head");
      wt = await codeReviewCreateManagedWorktree(project.id, {
        detached: true,
        targetSha,
        baseRef: item.baseRef ?? undefined,
        worktreeName: `pr-${item.number}-review`,
      });
    } catch (firstErr) {
      const firstMsg = firstErr instanceof Error
        ? firstErr.message
        : typeof firstErr === "string"
          ? firstErr
          : "";
      const isMissingRef = firstMsg.startsWith("git_ref_not_found::")
        || firstMsg.includes("git_ref_not_found");
      if (isMissingRef && !offlineMode && gitNetworkCliAvailable !== false) {
        const fetchedSha = await codeReviewGitFetchRef(project.id, remoteName, `pull/${item.number}/head`);
        if (targetSha && fetchedSha !== targetSha) {
          throw new Error(t("codeReview.tasks.prHeadChanged"), { cause: firstErr });
        }
        targetSha = fetchedSha;
        if (item.baseRef) {
          await codeReviewGitFetchRef(project.id, remoteName, `refs/heads/${item.baseRef}`).catch(() => {});
        }
        wt = await codeReviewCreateManagedWorktree(project.id, {
          detached: true,
          targetSha,
          baseRef: item.baseRef ?? undefined,
          worktreeName: `pr-${item.number}-review`,
        });
      } else {
        throw firstErr;
      }
    }

    if (wt) {
      createdWorktreePath = wt.path;
      createdHeadSha = wt.head ?? targetSha;
      const now = new Date().toISOString();
      const externalKey = githubExternalKey(item.host, item.owner, item.repo, "pr", item.number);
      await githubRecordManagedWorktree({
        repoKey: stableRepoKey,
        externalKey,
        worktreePath: wt.path,
        branch: wt.branch,
        purpose: "review",
        headSha: createdHeadSha,
        updatedAt: now,
      });
      void githubListManagedWorktrees(stableRepoKey).then(setManagedWorktrees).catch(() => {});
    }

    const now = new Date().toISOString();
    const existing = findLocalTaskForRef(item);
    const externalRef: GitHubExternalRef = {
      provider: "github",
      host: item.host,
      repoId: item.repoId,
      owner: item.owner,
      repo: item.repo,
      kind: "pr",
      number: item.number,
      url: item.url,
      baseSha: item.baseSha,
      headSha: createdHeadSha ?? item.headSha,
      linkedPrNumber: item.number,
      linkedPrUrl: item.url,
    };

    const task: AgentTaskRecord = existing
      ? {
          ...existing,
          deviceWorktreePath: createdWorktreePath ?? existing.deviceWorktreePath,
          baseCommit: item.baseSha ?? existing.baseCommit,
          targetCommit: createdHeadSha ?? item.headSha ?? existing.targetCommit,
          externalRef,
          interactionMode: "review",
          stage: existing.stage === "done" ? "review" : existing.stage,
          revision: existing.revision + 1,
          updatedAt: now,
        }
      : {
          id: generateAgentRecordId("task"),
          repoKey: stableRepoKey,
          title: `#${item.number} ${item.title}`,
          goal: detail.body.trim() || item.title,
          acceptanceCriteria: "",
          stage: "review",
          revision: 1,
          deviceWorktreePath: createdWorktreePath,
          baseCommit: item.baseSha,
          targetCommit: createdHeadSha ?? item.headSha,
          isWorktreeSnapshot: false,
          diffFingerprint: null,
          contextPaths: [],
          externalRef,
          interactionMode: "review",
          attachedEvidence: null,
          createdAt: now,
          updatedAt: now,
        };

    await checkTaskBeforeBinding(item);
    await saveAgentTask(task);
    if (options?.switchWorktree === false) return { worktreePath: createdWorktreePath, task };
    const activeProjectId = await revealTask(createdWorktreePath, task);
    if (!activeProjectId) return { worktreePath: createdWorktreePath, task };

    const diffBaseSha = item.baseSha;
    const diffHeadSha = createdHeadSha ?? item.headSha;
    if (diffBaseSha && diffHeadSha) {
      onSetActivePrDiff({
        host: item.host,
        owner: item.owner,
        repo: item.repo,
        number: item.number,
        baseSha: diffBaseSha,
        headSha: diffHeadSha,
        title: item.title,
      });
      void client.prefetchQuery({
        queryKey: ["code-review", "pr-diff-files", activeProjectId, diffBaseSha, diffHeadSha],
        queryFn: () => codeReviewPrDiffFiles(activeProjectId, diffBaseSha, diffHeadSha),
      });
    }

    if (options?.openChanges && !workspaceDisposedRef.current) {
      if (canCompare) {
        setView("changes");
      }
      setSelectedGitHubTask(null);
    }

    return { worktreePath: createdWorktreePath, task };
  }, [canCompare, client, findLocalTaskForRef, checkTaskBeforeBinding, gitNetworkCliAvailable, offlineMode, onSetActivePrDiff, project.id, repoBinding?.remoteName, selectedGitHubTask?.binding?.remoteName, revealTask, setView, stableRepoKey, t]);

  const prepareIssueWorktreeForDispatch = useCallback(async ({
    detail,
    baseRef,
    branchName,
  }: {
    detail: GitHubTaskDetail;
    baseRef: string;
    branchName: string;
  }): Promise<{ worktreePath: string; task: AgentTaskRecord }> => {
    const { item, linkedPrs } = detail;
    await checkTaskBeforeBinding(item);
    const sanitized = branchName
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    const worktreeName = sanitized ? `task-${item.number}-${sanitized}` : `task-${item.number}`;
    const wt = await codeReviewCreateManagedWorktree(project.id, {
      branchName: branchName.trim(),
      baseRef: baseRef.trim(),
      detached: false,
      worktreeName,
    });

    const now = new Date().toISOString();
    const externalKey = githubExternalKey(item.host, item.owner, item.repo, item.kind, item.number);
    await githubRecordManagedWorktree({
      repoKey: stableRepoKey,
      externalKey,
      worktreePath: wt.path,
      branch: wt.branch ?? branchName.trim(),
      purpose: "develop",
      headSha: wt.head ?? item.headSha,
      updatedAt: now,
    });
    void githubListManagedWorktrees(stableRepoKey).then(setManagedWorktrees).catch(() => {});

    const existing = findLocalTaskForRef(item);
    const externalRef: GitHubExternalRef = {
      provider: "github",
      host: item.host,
      repoId: item.repoId,
      owner: item.owner,
      repo: item.repo,
      kind: item.kind,
      number: item.number,
      url: item.url,
      baseSha: item.baseSha,
      headSha: wt.head ?? item.headSha,
      linkedPrNumber: existing?.externalRef?.linkedPrNumber ?? linkedPrs[0]?.number ?? null,
      linkedPrUrl: existing?.externalRef?.linkedPrUrl ?? linkedPrs[0]?.url ?? null,
    };

    const task: AgentTaskRecord = existing
      ? {
          ...existing,
          deviceWorktreePath: wt.path,
          baseCommit: wt.head ?? existing.baseCommit,
          externalRef,
          interactionMode: "develop",
          stage: existing.stage === "done" ? "develop" : existing.stage,
          revision: existing.revision + 1,
          updatedAt: now,
        }
      : {
          id: generateAgentRecordId("task"),
          repoKey: stableRepoKey,
          title: `#${item.number} ${item.title}`,
          goal: detail.body.trim() || item.title,
          acceptanceCriteria: "",
          stage: "develop",
          revision: 1,
          deviceWorktreePath: wt.path,
          baseCommit: wt.head,
          targetCommit: null,
          isWorktreeSnapshot: false,
          diffFingerprint: null,
          contextPaths: [],
          externalRef,
          interactionMode: "develop",
          attachedEvidence: null,
          createdAt: now,
          updatedAt: now,
        };

    await checkTaskBeforeBinding(item);
    await saveAgentTask(task);
    return { worktreePath: wt.path, task };
  }, [findLocalTaskForRef, checkTaskBeforeBinding, project.id, stableRepoKey]);

  const handleReviewPrInCode = useCallback(async (detail: GitHubTaskDetail) => {
    if (reviewPrBusyRef.current) return;
    reviewPrBusyRef.current = true;
    setReviewPrBusy(true);
    try {
      await preparePrWorktreeForDetail(detail, { openChanges: true });
    } catch (err) {
      const msg = parseGitHubError(err).message || t("settings.github.unexpectedError");
      onGlobalNotice({ text: msg, tone: "error" });
    } finally {
      reviewPrBusyRef.current = false;
      if (!workspaceDisposedRef.current) {
        setReviewPrBusy(false);
      }
    }
  }, [onGlobalNotice, preparePrWorktreeForDetail, t]);

  const dispatchTaskToAgent = useCallback(async (payload: {
    prompt: string;
    mode: "develop" | "review";
    detail: GitHubTaskDetail;
    task?: AgentTaskRecord | null;
    worktreePath?: string | null;
    autoStart?: boolean;
    background?: boolean;
    reveal?: boolean;
  }) => {
    const { prompt, mode, detail, autoStart = false } = payload;
    if (!payload.task && !allowTaskRef(detail.item)) return false;
    const localTask = payload.task ?? findLocalTaskForRef(detail.item);
    const managedWt = findManagedWorktreeForRef(detail.item);
    const resolvedWorktreePath = localTask ? localTask.deviceWorktreePath
      : payload.worktreePath ?? managedWt?.worktreePath ?? currentWorktreePath;
    if (localTask) {
      if (!onSendGitHubTaskToAgent || !resolvedWorktreePath || !localTask.externalRef
        || taskRefKey(localTask.externalRef) !== taskRefKey(detail.item)
        || (payload.worktreePath && worktreePathKey(payload.worktreePath) !== worktreePathKey(resolvedWorktreePath))) {
        onGlobalNotice({ text: t("codeParallel.stale"), tone: "error" });
        return false;
      }
      if (!await verifyTaskCheckout(localTask)) return false;
    } else if (managedWt && !git?.worktrees?.some(tree => worktreePathKey(tree.path) === worktreePathKey(managedWt.worktreePath)
      && (!managedWt.branch || tree.branch === managedWt.branch))) {
      onGlobalNotice({ text: t("codeParallel.stale"), tone: "error" });
      return false;
    }
    const reveal = Boolean(payload.reveal && !payload.background);
    if (reveal && resolvedWorktreePath && worktreePathKey(resolvedWorktreePath) !== worktreePathKey(currentWorktreePath ?? "")
      && (pendingCodeWork() || worktreeBusy)) {
      onGlobalNotice({ text: t("codeReview.edit.pending"), tone: "error" });
      return false;
    }
    const sessionLabel = `#${detail.item.number} ${detail.item.title}`;
    const externalRef: GitHubExternalRef = {
      ...localTask?.externalRef,
      provider: "github",
      host: detail.item.host,
      repoId: detail.item.repoId,
      owner: detail.item.owner,
      repo: detail.item.repo,
      kind: detail.item.kind,
      number: detail.item.number,
      url: detail.item.url,
      baseSha: detail.item.baseSha,
      headSha: detail.item.headSha ?? localTask?.externalRef?.headSha ?? null,
      linkedPrNumber: detail.item.kind === "pr" ? detail.item.number : localTask?.externalRef?.linkedPrNumber ?? null,
      linkedPrUrl: detail.item.kind === "pr" ? detail.item.url : localTask?.externalRef?.linkedPrUrl ?? null,
    };
    if (onSendGitHubTaskToAgent) {
      const accepted = onSendGitHubTaskToAgent({
        prompt,
        notice: sessionLabel,
        taskId: localTask?.id,
        taskRevision: localTask?.revision,
        interactionMode: mode,
        externalRef,
        sessionLabel,
        worktreePath: resolvedWorktreePath,
        autoStart,
        ...(payload.background ? { background: true, switchToWorkspace: false } : {}),
      });
      if (accepted === false) return false;
    } else {
      onSendToAgent?.(prompt, sessionLabel);
    }
    if (reveal) await revealTask(resolvedWorktreePath, localTask);
    return true;
  }, [allowTaskRef, currentWorktreePath, findLocalTaskForRef, findManagedWorktreeForRef, git?.worktrees, onGlobalNotice,
    onSendGitHubTaskToAgent, onSendToAgent, revealTask, t, verifyTaskCheckout, worktreeBusy]);

  const preparePrWorktreeForDispatch = useCallback(async (detail: GitHubTaskDetail) => {
    if (!offlineMode) {
      const { host, owner, repo, number, headSha } = detail.item;
      const latest = await githubGetTaskDetail({
        host,
        owner,
        repo,
        number,
        kind: "pr",
        accountId: selectedGitHubTask?.binding?.accountId ?? repoBinding?.accountId,
        forceRefresh: true,
      });
      if (latest.item.headSha !== headSha) {
        setDispatchModalState((current) => current?.detail === detail ? { ...current, detail: latest } : current);
        throw new Error(t("codeReview.tasks.prHeadChanged"));
      }
    }
    return preparePrWorktreeForDetail(detail, { openChanges: false, switchWorktree: false });
  }, [offlineMode, preparePrWorktreeForDetail, repoBinding?.accountId, selectedGitHubTask?.binding?.accountId, t]);

  const handleSendTaskToAgent = useCallback((prompt: string, mode: "develop" | "review", detail: GitHubTaskDetail) => {
    if (detail.item.kind !== "pr") {
      void dispatchTaskToAgent({ prompt, mode, detail, autoStart: false });
      return;
    }
    const accountsSeq = accountsEventSeqRef.current;
    void preparePrWorktreeForDispatch(detail)
      .then((prepared) => {
        if (workspaceDisposedRef.current || accountsSeq !== accountsEventSeqRef.current) return;
        void dispatchTaskToAgent({ prompt, mode, detail, ...prepared, autoStart: false });
      })
      .catch((error) => {
        if (workspaceDisposedRef.current || accountsSeq !== accountsEventSeqRef.current) return;
        setEditorNotice(typeof error === "string" ? error : error instanceof Error ? error.message : t("settings.github.unexpectedError"), "error");
      });
  }, [dispatchTaskToAgent, preparePrWorktreeForDispatch, setEditorNotice, t]);

  const handleOpenDispatchFromItem = useCallback(async (
    item: GitHubTaskItem,
    binding: GitHubRepoBinding | null,
  ) => {
    if (binding) setRepoBinding(binding);
    const repoMatches =
      githubMetaLoadedProjectId !== project.id ||
      gitRemotes.some((remote) => matchesRepoCoordinates(remote.host, remote.owner, remote.repo, item));
    if (!repoMatches) {
      setSelectedGitHubTask({ item, binding });
      return;
    }
    const seq = ++dispatchFetchSeqRef.current;
    const accountId = binding?.accountId ?? repoBinding?.accountId ?? null;
    try {
      const fetched = await githubGetTaskDetail({
        host: item.host,
        owner: item.owner,
        repo: item.repo,
        kind: item.kind,
        number: item.number,
        accountId,
      });
      if (workspaceDisposedRef.current || seq !== dispatchFetchSeqRef.current) return;
      setSelectedGitHubTask({ item: fetched.item, binding });
      if (!allowTaskRef(fetched.item)) return;
      setDispatchModalState({
        detail: fetched,
        mode: fetched.item.kind === "pr" ? "review" : "develop",
        selectedCommentKeys: defaultSelectedCommentKeys(fetched.comments),
      });
    } catch (err) {
      if (workspaceDisposedRef.current || seq !== dispatchFetchSeqRef.current) return;
      const msg = parseGitHubError(err).message || t("settings.github.unexpectedError");
      onGlobalNotice({ text: msg, tone: "error" });
    }
  }, [allowTaskRef, gitRemotes, githubMetaLoadedProjectId, onGlobalNotice, project.id, repoBinding?.accountId, t]);

  const lastExternalModalNonceRef = useRef<number | null>(null);
  const processExternalModalRequest = useEffectEvent((request: NonNullable<CodeGitHubTasksProps["externalModalRequest"]>) => {
    if (lastExternalModalNonceRef.current === request.nonce) return;
    lastExternalModalNonceRef.current = request.nonce;
    const { kind, task, worktree, pipelineProof } = request;
    const ext = task?.externalRef;
    if (kind === "changes") {
      if (canCompare) setView("changes");
      setSidebarOpen(true);
      setSelectedGitHubTask(null);
    } else if (kind === "worktreeChanges" && worktree?.repoKey === stableRepoKey) {
      if (canCompare) {
        setSidebarOpen(true);
        setSelectedGitHubTask(null);
        onSetActivePrDiff(null);
        setView("changes");
        setGitScope("all");
        setFilter("");
        setStatusFilters(new Map());
        setPreviousReview(false);
        onChangesView(worktree.view === "auto" ? { autoPath: worktree.path } : worktree.view);
        if (worktree.path !== currentWorktreePath) {
          void onSwitchWorktreeAsync?.(worktree.path).catch(() => {
            onGlobalNotice({ text: t("agentsWorkspace.worktreeOpenFailed"), tone: "error" });
          });
        }
      }
    } else if (kind === "brief" && task && ext) {
      setView("tasks");
      setSidebarOpen(true);
      const synthesized: GitHubTaskItem = {
        kind: ext.kind,
        number: ext.number,
        title: task.title.replace(/^#\d+\s+/, "") || `#${ext.number}`,
        state: "open",
        isDraft: false,
        author: "",
        authorAssociation: "NONE",
        assignees: [],
        requestedReviewers: [],
        checkState: null,
        linkedPrNumbers: ext.linkedPrNumber ? [ext.linkedPrNumber] : [],
        updatedAt: task.updatedAt,
        url: ext.url,
        baseRef: null,
        headRef: null,
        baseSha: ext.baseSha ?? null,
        headSha: ext.headSha ?? null,
        isFork: false,
        repoId: ext.repoId,
        host: ext.host,
        owner: ext.owner,
        repo: ext.repo,
      };
      setSelectedGitHubTask({ item: synthesized, binding: repoBinding });
    } else if (kind === "draftPr" && task) {
      openDraftPrForTask(task, pipelineProof);
    } else if (kind === "reviewSummary" && task) {
      void openReviewSummaryForTask(task);
    } else if (kind === "cleanWorktree" && task) {
      const wtPath = task.deviceWorktreePath
        ?? (ext ? findManagedWorktreeForRef(ext)?.worktreePath : undefined);
      if (wtPath) {
        void handleCleanWorktree(wtPath);
      } else {
        const msg = t("codeReview.tasks.worktreeNotFoundToClean");
        onGlobalNotice({ text: msg, tone: "error" });
      }
    }
    onConsumeExternalModalRequest?.();
  });

  useEffect(() => {
    if (!externalModalRequest) return;
    const needsMeta = externalModalRequest.kind === "brief"
      || externalModalRequest.kind === "draftPr"
      || externalModalRequest.kind === "reviewSummary"
      || externalModalRequest.kind === "cleanWorktree";
    if (needsMeta && (githubMetaLoadedProjectId !== project.id || changes.isPending)) return;
    const frame = requestAnimationFrame(() => processExternalModalRequest(externalModalRequest));
    return () => cancelAnimationFrame(frame);
  }, [changes.isPending, externalModalRequest, githubMetaLoadedProjectId, project.id]);

  const refreshButton = <IconButton icon="refresh" className="code-review-tool" label={t(changesBusy ? "codeReview.refreshing" : "codeReview.refresh")}
    disabled={changesBusy} aria-busy={changesBusy || undefined} onClick={refreshProject} />;
  const viewLabels = {
    projects: t("codeReview.projects.title"),
    tasks: t("codeReview.tasks.nav"),
    files: t("codeReview.files"), search: t("codeReview.searchResults"),
    changes: t("codeReview.changesLabel"), comments: t("codeReview.commentsPanel.title"),
    extensions: t("codeReview.extensions.title"),
  };
  const activitiesAvailable: { view: ProjectView; icon: ActionIconName }[] = [];
  activitiesAvailable.push({ view: "files", icon: "folder" });
  if (canSearchContent) activitiesAvailable.push({ view: "search", icon: "search" });
  if (canCompare) activitiesAvailable.push({ view: "changes", icon: "git" });
  activitiesAvailable.push({ view: "tasks", icon: "taskCheck" });
  activitiesAvailable.push({ view: "comments", icon: "comment" });
  if (extensionsApi) activitiesAvailable.push({ view: "extensions", icon: "extensions" });
  const activityNavigation = useNavigationReorder("code", "vertical", activitiesAvailable.map(({ view }) => view));
  const activities: ExtensionActivity[] = [];
  if (syntaxActivity && syntaxActivity.path === active) activities.push(syntaxActivity.activity);
  if (checkRun?.extension && checkRun.status !== "cancelled") {
    activities.push({
      id: checkRun.extension.id,
      state: checkRun.status === "running" ? "running" : checkRun.files.some((file) => file.status === "checked") ? "ran" : "failed",
      detail: checkRun.extensionError,
    });
  }
  const baselineCommit = git ? modernChanges && !historical ? git.head : git.baseline : project.baseline;
  const baseline = branchView ? t("codeReview.worktrees.branchRange", { base: branchView.base.slice(0, 10), head: branchView.head.slice(0, 10) })
    : baselineCommit ? t("codeReview.compareBase", { commit: baselineCommit.slice(0, 10) }) : t(`codeReview.git.${project.git}`);
  const alternateScope = stagedVersion && unstagedVersion;
  const diffControls = (current: boolean, hunks: CodeReviewDocument["stageHunks"]) => git && active && change?.comparison && readingMode === "diff" ? <div className="code-review-git-diff-actions">
    {alternateScope && <Segmented label={t("codeReview.gitReview.fileComparison")} value={change.comparison}
      options={[
        { value: "unstaged", label: t("codeReview.gitReview.unstaged") },
        { value: "staged", label: t("codeReview.gitReview.staged") },
      ]} onChange={(scope) => selectComparison(active, scope)} />}
    {api.stageHunks && hunks && !historical && !branchView && !activePrDiff && change.comparison === "unstaged" && (
      <CodeStageHunks key={JSON.stringify([projectId, change.path, change.evidence, git.indexRevision])}
        path={change.path} hunks={hunks} disabled={!current || !indexAllowed(change)}
        onStage={(hunkIds) => {
          if (!current || !indexAllowed(change) || !change.evidence || !api.stageHunks) return;
          indexMutation.mutate({
            path: change.path, comparison: "unstaged", evidence: change.evidence, indexRevision: git.indexRevision, hunkIds,
          });
        }} />
    )}
    {change.kind === "conflict" && api.conflicts && !historical && !branchView && !activePrDiff
      ? <Button size="small" onClick={event => { event.currentTarget.focus(); setConflictPath(change.path); }}>
        {t("codeConflict.title")}
      </Button> : api.changeIndex && !historical && <Button size="small" disabled={!current || !indexAllowed(change)} onClick={() => updateIndex(change)}>
      {t(change.comparison === "staged" ? "codeReview.gitReview.unstage" : "codeReview.gitReview.stage")}
    </Button>}
  </div> : undefined;
  return <>
    {changesFailed && !changes.data && <p className="code-review-notice" role="alert">{t("codeReview.refreshFailed")}</p>}
    <CodeWorkspaceFrame layoutStore={layoutStore} sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}
      onKeyDownCapture={(event) => {
        if (!active || selectedGitHubTask || isKeyboardComposing(event.nativeEvent)) return;
        const saveCopy = activeDraft ? !activeDraft.file : localSource && event.shiftKey && edits.has(active);
        if (!localSource && !saveCopy) return;
        if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
          event.preventDefault();
          event.stopPropagation();
          if (saveCopy) void protection.saveAs?.(active);
          else if (!event.shiftKey) void saveEdit(active);
        }
      }}>
      {(rail) => <>
        <nav ref={activityBar} className="code-review-activity" aria-label={t("codeReview.navigatorMode")} onKeyDown={navigateActivityBar}
          {...activityNavigation.reorderProps}>
          {activityNavigation.order.map((target) => {
            const { icon } = activitiesAvailable.find(({ view: item }) => item === target)!;
            const isActive = sidebarOpen && (view === target || (target === "files" && view === "projects"));
            const count = target === "changes" && changes.data ? allScoped.length
              : target === "comments" && totalCommentsCount > 0 ? totalCommentsCount
              : target === "tasks" && tasksLiveStatus.actionableCount > 0 ? tasksLiveStatus.actionableCount
              : undefined;
            const showTasksLiveDot = target === "tasks"
              && (tasksLiveStatus.syncing || (!isActive && tasksLiveStatus.unreadUpdatesCount > 0));
            const shortcut = target === "files" ? CODE_SHORTCUTS.files : target === "search" ? CODE_SHORTCUTS["project-search"]
              : target === "changes" ? CODE_SHORTCUTS.changes : target === "extensions" ? CODE_SHORTCUTS.extensions : undefined;
            const buttonLabel = target === "changes" && count !== undefined
              ? t("codeReview.changes", { count })
              : target === "comments" && count !== undefined
                ? t("codeReview.commentsPanel.countLabel", { count })
                : viewLabels[target];
            return <IconButton key={target} className="code-review-tool code-review-activity-button" icon={icon} iconFilled={isActive}
              data-navigation-item={target}
              label={buttonLabel}
              description={[
                target === "tasks" && tasksLiveStatus.unreadUpdatesCount > 0
                  ? t("codeReview.tasks.liveUpdatesActivityHint", { count: tasksLiveStatus.unreadUpdatesCount })
                  : undefined,
                shortcut && formatCommandShortcut(shortcut),
                activitiesAvailable.length > 1 && t("navigation.reorderHelp", {
                  shortcut: `${formatCommandShortcut("Alt+Shift+ArrowUp")} / ${formatCommandShortcut("Alt+Shift+ArrowDown")}`,
                }),
              ].filter(Boolean).join(" · ") || undefined}
              aria-pressed={isActive} aria-controls={sidebarId} onClick={() => {
                if (target !== "files" || isActive) clearInlineEntry();
                if (target === "files" && view === "projects" && sidebarOpen) {
                  setSidebarOpen(false);
                  return;
                }
                setView(target);
                setSidebarOpen(!isActive);
              }}>
              {count !== undefined && count > 0 && <span className="code-review-activity-count" aria-hidden="true">{count > 99 ? "99+" : count}</span>}
              {showTasksLiveDot && (
                <span
                  className="code-review-activity-live-dot"
                  data-syncing={tasksLiveStatus.syncing || undefined}
                  aria-hidden="true"
                />
              )}
            </IconButton>;
          })}
        </nav>
        <SampleProvider value={delivery.sink}>
        <aside ref={sidebar} id={sidebarId} className="code-review-sidebar"
          aria-label={view === "files" ? t("codeReview.projectFiles") : viewLabels[view]} hidden={!sidebarOpen}
          aria-keyshortcuts={view === "files" && pasteFinderFiles ? "Meta+C Meta+V Meta+A" : undefined}
          onKeyDown={receiveFinderPaste} onPaste={receiveFinderPaste}>
          {reviewing && roundContext && <CodeRoundAccess context={roundContext} tasks={activeContextTasks}
            projectPath={savedProjectPath ?? roundContext.path} onSend={onSendAttachmentToAgent}
            watchKey={roundWatchKey} onCopy={copy} />}
          {visible && sidebarOpen && view === "tasks" && git && (
            <CodeParallelTasks tasks={activeContextTasks} repoKey={stableRepoKey}
              projectPath={savedProjectPath ?? currentWorktreePath ?? ""} worktrees={git.worktrees ?? []} managed={managedWorktrees}
              selected={explicitTaskId} busy={worktreeBusy} queueAvailable={gitNetworkCliAvailable} onOpen={handleContinueTaskWork} />
          )}
          <CodeTasksPanel
            projectId={project.id}
            repoKey={stableRepoKey}
            visible={sidebarOpen && view === "tasks"}
            offlineMode={offlineMode}
            isMasBuild={gitNetworkCliAvailable === false || !allowDefinitions}
            selectedTaskRef={selectedGitHubTask ? {
              kind: selectedGitHubTask.item.kind,
              number: selectedGitHubTask.item.number,
              host: selectedGitHubTask.item.host,
              owner: selectedGitHubTask.item.owner,
              repo: selectedGitHubTask.item.repo,
            } : null}
            pendingUrlRef={effectivePendingTaskUrl}
            onConsumePendingUrl={handleConsumePendingTaskUrl}
            onSelectTask={(item, binding) => {
              setSelectedGitHubTask({ item, binding });
              if (binding) setRepoBinding(binding);
            }}
            onTaskItemUpdated={(updatedItem, updatedBinding) => {
              setSelectedGitHubTask((prev) => {
                if (
                  !prev
                  || prev.item.kind !== updatedItem.kind
                  || prev.item.number !== updatedItem.number
                  || prev.item.host.toLowerCase() !== updatedItem.host.toLowerCase()
                  || prev.item.owner.toLowerCase() !== updatedItem.owner.toLowerCase()
                  || prev.item.repo.toLowerCase() !== updatedItem.repo.toLowerCase()
                ) {
                  return prev;
                }
                return { item: updatedItem, binding: updatedBinding ?? prev.binding };
              });
            }}
            onTasksStatusChange={setTasksLiveStatus}
            onDispatchToAgent={
              onSendGitHubTaskToAgent || onSendToAgent
                ? (item, binding) => {
                    void handleOpenDispatchFromItem(item, binding);
                  }
                : undefined
            }
            onOpenSettings={() => onOpenGitHubSettings?.()}
            onOpenExternalUrl={onOpenExternalUrl}
            onCleanWorktree={(worktreePath) => {
              void handleCleanWorktree(worktreePath);
            }} />
          {view === "projects" ? projectsPanel
          : view === "tasks" ? null
          : view === "comments" ? <CodeReviewCommentsPanel
            key={commentsReviewKey}
            reviewKey={commentsReviewKey}
            roundContext={roundContext}
            legacyComments={legacyComments}
            reviewNotes={projectReviewNotes}
            lineCommentsByPath={projectLineComments}
            worktreePath={currentWorktreePath}
            changesView={activePrDiff ? "pr" : branchView ? "branch" : "local"}
            originLabel={activePrDiff ? `#${activePrDiff.number}` : branchView ? `${git?.branch ?? "HEAD"} → ${branchView.target}` : undefined}
            headSha={activePrDiff?.headSha ?? branchView?.head ?? git?.head ?? null}
            editStore={!activePrDiff && !branchView ? editStore : undefined}
            readLines={async (path) => {
              if (activePrDiff) {
                const entry = prDiffEntryByPath.get(path);
                if (!entry) return;
                const doc = await codeReviewPrDiffFileContent(project.id, activePrDiff.baseSha, activePrDiff.headSha, path, entry.previousPath);
                return doc.binary ? undefined : normalizeReviewText(doc.after).split("\n");
              }
              if (branchView) {
                const change = branchView.files.find(item => item.path === path);
                if (!change || !api.branchFile) return;
                const doc = await api.branchFile(project.id, path);
                return doc.evidence === change.evidence && doc.after.state === "text" ? normalizeReviewText(doc.after.text).split("\n") : undefined;
              }
              const doc = await api.file(project.id, path, false);
              return doc.after.state === "text" ? normalizeReviewText(doc.after.text).split("\n") : undefined;
            }}
            onOpenLineComment={(path, line, comment) => {
              if (activePrDiff) prRange.showFull();
              setMarkdownViews((current) => current.get(path) === "source" ? current : new Map(current).set(path, "source"));
              setArrival({ key: path, destination: { position: { line: line - 1, character: 0 }, comment } });
              open(path, activePrDiff ? "diff" : "source");
            }}
            onOpenReviewNote={(path) => {
              if (activePrDiff) prRange.showFull();
              const entry = (activePrDiff ? prDiffChanges : branchView?.files ?? allScoped).find((item) => item.path === path);
              open(path, entry ? "diff" : "source", entry?.comparison);
              setDock("note");
            }}
            onOpenFile={(path) => {
              if (activePrDiff) prRange.showFull();
              const entry = (activePrDiff ? prDiffChanges : branchView?.files ?? allScoped).find((item) => item.path === path);
              open(path, entry ? "diff" : "source", entry?.comparison);
            }}
            onCopy={copy}
            onSendToAgent={onSendToAgent}
            onSendAttachmentToAgent={onSendAttachmentToAgent} />
          : view === "extensions" && extensionsApi ? <CodeReviewExtensions api={extensionsApi} projectId={project.id} items={extensions}
            loading={extensionList.isPending} loadError={extensionList.isError} retry={() => { void extensionList.refetch(); }}
            refreshing={extensionList.isFetching}
            markdownPreviewEnabled={markdownPreviewEnabled} onToggleMarkdownPreview={toggleMarkdownPreview}
            yamlPreviewEnabled={yamlPreviewEnabled} onToggleYamlPreview={toggleYamlPreview}
            activities={activities} loadPaths={api.paths} offline={extensionsOffline} syntaxOnly={syntaxExtensionsOnly} active={sidebarOpen} onUpdate={(id, item) => {
              if (!item?.enabled || extensions.some((installed) => installed.id === id && installed.sha256 !== item.sha256)) {
                checks.clearExtension(id);
                setSyntaxActivity((current) => current?.activity.id === id ? undefined : current);
              }
              client.setQueryData<CodeExtension[]>(extensionsKey, (current = []) =>
                [...current.filter((extension) => extension.id !== id), ...(item ? [item] : [])]
                  .sort((a, b) => a.id.localeCompare(b.id)));
            }} />
          : view === "search" ? <CodeContentSearch api={api} projectId={project.id} query={contentQuery}
            searchVersion={searchVersion} paused={Boolean(quickOpen)}
            onQuery={setContentQuery} onRevealInFinder={revealEntry} onHit={(path, match) => { void locateSearchHit(path, match); }} />
          : <div className="code-review-sidebar-pane" data-transition={view === "files" && animateFilesIn ? "from-right" : undefined}>
          <header className="code-review-header" onContextMenu={view === "files" ? (event) => folderMenu(event, "") : undefined}
            onKeyDown={view === "files" ? (event) => { if (isCodeContextMenuKey(event)) folderMenu(event, ""); } : undefined}>
            {view === "files" && <>
              {projectSwitcher ?? <h2 className="code-review-project-name" title={project.name}>{project.name}</h2>}
              {!projectSwitcher && choose}
            </>}
            {view === "changes" && (
              onSwitchWorktree && worktrees ? (
                <CodeWorktreeSwitcher worktrees={worktrees}
                  busy={worktreeBusy || gitBusy}
                  switching={worktreeBusy || gitSyncAction === "branch"}
                  localBranches={git?.localBranches}
                  onSwitch={onSwitchWorktree}
                  onSwitchBranch={api.gitSwitchBranch ? (branchName, create) => { void handleGitSwitchBranch(branchName, create); } : undefined}
                  onRevealInFinder={revealInFinder ? (path) => revealInFinder({ kind: "worktree", projectId: project.id, path }) : undefined} />
              ) : git && modernChanges ? (
                <span className="code-review-git-header-branch" title={git.branch ?? undefined}>
                  <ActionIcon name="git" />
                  <strong>{git.branch ?? t("codeReview.gitReview.detached")}</strong>
                </span>
              ) : null
            )}
            <div className="code-review-header-actions" role="group" aria-label={t("codeReview.panelActions", { name: viewLabels[view] })}>
              {view === "files" ? <>
                <FileToolbarActions refreshing={filesRefreshing || (canCompare && changesBusy)} onRefresh={refreshFiles}
                  onCreate={api.createEntry ? (kind, trigger) => startInlineEntry("", kind, trigger) : undefined} />
                {sidebarOpen && <FileViewOptions compactFolders={compactFolders} showHidden={showHidden}
                  wordWrap={wordWrap} toggleWordWrap={toggleWordWrap}
                  autoSave={autoSave} toggleAutoSave={api.saveEdit ? toggleAutoSave : undefined}
                  hideGitIgnored={hideGitIgnored} toggleHideGitIgnored={() => {
                    setReveal(undefined);
                    toggleHideGitIgnored();
                  }}
                  toggleCompactFolders={toggleCompactFolders} toggleHidden={() => setShowHidden((visible) => !visible)} confirmPaste={finderPastePreference} />}
              </> : <>
                <IconButton icon="refresh" className="code-review-tool"
                  data-spinning={changesBusy ? "true" : undefined}
                  label={t("codeReview.refreshChanges")}
                  disabled={changesBusy || worktreeBusy} onClick={() => {
                    refreshChanges();
                    if (canRemoteGitSync && api.gitFetch) void handleGitFetch(true);
                  }} />
                {currentManagedWorktree && (
                  <IconButton
                    icon="trash"
                    className="code-review-tool code-review-worktree-clean"
                    label={t("codeReview.tasks.cleanWorktree")}
                    floatingTooltip={t("codeReview.tasks.cleanWorktree")}
                    disabled={worktreeBusy}
                    onClick={() => {
                      void handleCleanWorktree(currentManagedWorktree.worktreePath);
                    }}
                  />
                )}
              </>}
            </div>
          </header>
          {view === "changes" && activePrDiff && (
            <div className="code-pr-diff-context" role="region" aria-label={`#${activePrDiff.number}`}>
              <div>
                <ActionIcon name="pullRequest" />
                <span>
                  {t("codeReview.tasks.prDiffBanner", {
                    number: activePrDiff.number,
                    base: (visiblePrBase ?? activePrDiff.baseSha).slice(0, 7),
                    head: activePrDiff.headSha.slice(0, 7),
                  })}
                </span>
              </div>
              <Button size="small" variant="ghost" onClick={() => onSetActivePrDiff(null)}>
                {t("codeReview.tasks.exitPrDiff")}
              </Button>
            </div>
          )}
          {view === "changes" && prRange.controls}
          {view === "changes" && activePrDiff && prDiffFilesQuery.data?.limited && (
            <div className="code-tasks-banner code-pr-diff-banner" data-tone="warning" role="status">
              {t("codeReview.tasks.prDiffLimited", {
                shown: prDiffChanges.length,
                total: prDiffFilesQuery.data.totalFiles ?? prDiffChanges.length,
              })}
            </div>
          )}
          {visible && sidebarOpen && view === "changes" && !historical && git && roundContext &&
            <CodeDeliveryCheck key={"delivery-" + commentsReviewKey} context={roundContext} reviewKey={commentsReviewKey}
              watchKey={deliveryWatchKey} rangeBase={prImpact?.mergeBaseSha} rangeHead={branchView?.head} incremental={prRange.incremental}
              projectPath={savedProjectPath ?? roundContext.path} tasks={activeContextTasks} git={git} staged={git.stagedCount ?? byScope.staged.size}
              incomplete={Boolean(changes.isError || git.stagedLimited || editPending || worktreeBusy || gitBusy || refreshingChanges
                || (activePrDiff ? !prImpact || prDiffFilesQuery.isError || prImpact.limited : displayedLimited))}
              comments={totalCommentsCount} notesKey={noteRevision + "/" + lineCommentRevision} onComments={() => setView("comments")}
              onInspectPr={item => { setView("tasks"); setSelectedGitHubTask({ item, binding: repoBinding }); }}
              offline={offlineMode} pr={activePrDiff} accountId={effectiveTaskAccountId} sample={delivery.sample} onRefresh={refreshChanges} />}
          {visible && view === "changes" && !activePrDiff && !historical && currentWorktreePath && !worktreeBusy &&
            <CodeTaskAcceptance key={JSON.stringify([stableRepoKey, currentWorktreePath])}
              repoKey={stableRepoKey} path={currentWorktreePath} projectPath={savedProjectPath ?? currentWorktreePath}
              tasks={activeContextTasks} explicitTaskId={explicitTaskId} onSelectTask={setActiveTaskId} onReview={onReviewFailure} />}
          {view === "changes" && activeTask?.externalRef && inCheckout(activeTask, stableRepoKey, currentWorktreePath) && (
            <div className="code-tasks-header" role="region" aria-label={t("activeTask.label")}>
              <span className="code-tasks-header-title" title={activeTask.title}>
                <ActionIcon name={activeTask.externalRef.kind === "pr" ? "pullRequest" : "issueOpen"} />
                <span>{`#${activeTask.externalRef.number}`}</span>
              </span>
              <div className="code-tasks-header-actions">
                {activeTask.externalRef.kind === "issue" && !activeTask.externalRef.linkedPrNumber && (
                  <Button size="small" variant="ghost" onClick={() => openDraftPrForTask(activeTask)}>
                    <ActionIcon name="pullRequest" />
                    <span>{t("activeTask.publishPr")}</span>
                  </Button>
                )}
                {activeTask.externalRef.kind === "pr" && (
                  <Button size="small" variant="ghost" onClick={() => { void openReviewSummaryForTask(activeTask); }}>
                    <ActionIcon name="taskCheck" />
                    <span>{t("activeTask.reviewSummary")}</span>
                  </Button>
                )}
              </div>
            </div>
          )}
          {view === "changes" && !activePrDiff && modernChanges && <CodeChangesNavigation view={branchView ? "branch" : "local"} branch={branch} head={git?.head}
            behindMain={git?.behindMain ?? 0}
            localCount={allScoped.length} localLimited={Boolean(changes.data?.localLimited)} previous={historical} onView={selectChangesView}
            worktrees={worktrees} changesList={list} worktreeBusy={worktreeBusy || gitBusy}
            onSwitchWorktree={onSwitchWorktree}
            onRevealWorktreeInFinder={revealInFinder ? (path) => revealInFinder({ kind: "worktree", projectId: project.id, path }) : undefined} />}
          {view === "changes" && !activePrDiff && git && <CodeGitReviewControls git={git} scope={gitScope} filter={reviewFilter} counts={reviewStates}
            canAdvance={Boolean(nextReviewEntry)} canUpdateBaseline={Boolean(api.updateBaseline)} busy={gitBusy}
            showNavigation={!modernChanges} previous={historical}
            fileFilter={filter}
            showFileFilter={scoped.length > 0}
            onFileFilterChange={(nextValue) => {
              setRestoreSelection(undefined);
              setFilter(nextValue);
            }}
            onPrevious={previousAvailable && !branchView ? () => {
              setRestoreSelection(undefined);
              setPreviousReview(true);
              setFilter("");
              const entry = previousChanges.find((item) => item.path === active) ?? previousChanges[0];
              if (entry) open(entry.path, "diff", entry.comparison ?? null);
            } : undefined}
            onScope={changeScope} onFilter={(next) => {
              setRestoreSelection(undefined);
              setReviewFilter(next);
            }} onNext={() => {
              if (nextReviewEntry) {
                setRestoreSelection(undefined);
                setReviewFilter("all");
                setFilter("");
                pendingFocus.current = "tab";
                open(nextReviewEntry.path, "diff", nextReviewEntry.comparison, { preview: true });
              }
            }} onUpdateBaseline={() => baselineMutation.mutate()} />}
          {view === "changes" && (activePrDiff ? visiblePrChanges.length > 0 : (!git && scoped.length > 0)) && <div className="code-review-sidebar-controls">
            <div className="code-review-filter">
              <ActionIcon name="search" />
              <input type="search" value={filter} onChange={(event) => {
                setRestoreSelection(undefined);
                setFilter(event.target.value);
              }} placeholder={t("codeReview.filter")} aria-label={t("codeReview.filter")} />
            </div>
          </div>}
          {view === "changes" && (branchView || prImpact) && <CodeRangeImpact
            api={api} projectId={project.id} git={git} activePath={active} target={branchView?.target}
            sourceKey={commentsReviewKey} baseSha={branchView?.base ?? prImpact!.mergeBaseSha}
            headSha={branchView?.head ?? prImpact!.headSha} limited={Boolean(branchView?.limited ?? prImpact?.limited)}
            blocked={rangeBlocked} />}
          {view === "changes" && !activePrDiff && changesView === "local" && !historical && gitScope === "all" && (codeGraphSourceId ?? activeDatabaseSourceId) && project.id && codeGraph ? (
            <CodeReviewCrossLayerImpact
              worktreeRevision={impactRevision}
              referenceOrigin={git && api.reviewRound && !changesFailed && !editPending ? {
                api, projectId: project.id, path: active && combinedChange && !dependency ? active : undefined,
                key: roundWatchKey, head: git.head, indexRevision: git.indexRevision, branch: git.branch,
              } : undefined}
              limited={Boolean(displayedLimited || changesFailed || editPending)}
              codeGraph={codeGraph}
              projectId={project.id}
              git={git}
              sourceId={codeGraphSourceId ?? activeDatabaseSourceId}
              snapshotId={codeGraphSnapshotId ?? activeDatabaseSnapshotId ?? null}
              onOpenLocation={(path, line) => {
                setArrival(
                  line !== null && line !== undefined && Number.isFinite(line)
                    ? { key: path, destination: { position: { line: Math.max(0, Math.floor(line) - 1), character: 0 } } }
                    : undefined,
                );
                learnFileAccess(path);
                open(path, "source");
              }}
            />
          ) : null}
          <div className="code-review-file-list" ref={list} {...treeMove} aria-busy={view === "changes" && changesBusy || undefined}
            tabIndex={view === "files" ? -1 : undefined}
            onFocusCapture={() => { selectedPasteFolder.current = null; }}
            onClickCapture={(event) => {
              treeMove.onClickCapture?.(event);
              if (view === "files") treeSelection.click(event);
            }}
            onDoubleClickCapture={(event) => {
              if (view === "files" && (event.shiftKey || event.ctrlKey || event.metaKey)) event.stopPropagation();
            }}
            onClick={(event) => {
              if (view !== "files" || !(event.target instanceof Element) || event.target.closest("button, input")) return;
              treeSelection.single("");
              event.currentTarget.focus({ preventScroll: true });
            }}
            onContextMenu={(event) => { if (view === "files" && event.target === event.currentTarget) folderMenu(event, ""); }}
            onCopy={receiveFinderCopy}
            onKeyDown={(event) => {
              if (view !== "files") return void navigateFiles(event);
              receiveFinderCopy(event);
              treeSelection.navigate(event);
            }}>
            {view === "files" ? <>
              {changes.data?.limited && <p role="status">{t("codeReview.limited")}</p>}
              <DirectoryTree api={api} projectId={project.id} path="" active={active} multiSelect selection={treeSelection.selected} movable={movable} dropFolders={canDrop}
                onPickPasteFolder={pasteFinderFiles ? (row, path) => { selectedPasteFolder.current = { row, path }; } : undefined}
                onOpen={(path, mode, options) => { learnFileAccess(path); open(path, mode, undefined, options); }} onFileMenu={fileMenu}
                onFolderMenu={finderMenu || api.createEntry || api.entryAbsolutePath || api.renameEntry || api.deleteEntry || api.moveEntry ? folderMenu : undefined} reveal={reveal} showHidden={showHidden}
                hideGitIgnored={hideGitIgnored} compact={compactFolders ? showHidden ? "all" : "visible" : undefined}
                changedPaths={changedPaths} expanded={expanded} onToggle={(paths) => setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(paths[0])) next.delete(paths[0]);
                  else paths.forEach((path) => next.add(path));
                  return next;
                })} inlineEdit={inlineEdit} />
              {(movable || canDrop) && <div data-tree-root-drop="" aria-hidden="true">
                <ActionIcon name="folder" />{t("codeReview.tabs.rootFolder")} · {project.name}
              </div>}
            </>
              : activePrDiff ? (
                prDiffFilesQuery.isPending ? <p role="status">{t("codeReview.loadingChanges")}</p>
                : prDiffFilesQuery.isError ? (
                  <div className="code-tasks-banner code-pr-diff-banner" data-tone="danger" role="alert">
                    <ActionIcon name="warning" />
                    <div className="code-tasks-banner-body">
                      <span>{parseGitHubError(prDiffFilesQuery.error).message || t("settings.github.unexpectedError")}</span>
                    </div>
                  </div>
                )
                : !visiblePrChanges.length && !prDiffFilesQuery.data?.limited ? <p role="status">{t(prRange.incremental ? "codeRange.empty" : "codeReview.noChanges")}</p>
                : <ul>
                    {visiblePrChanges
                      .filter((entry) => entry.path.toLocaleLowerCase().includes(query) || entry.previousPath?.toLocaleLowerCase().includes(query))
                      .map((entry) => {
                        const filename = basename(entry.path);
                        const folder = entry.previousPath ? `${entry.previousPath} → ${entry.path}` : folderName(entry.path);
                        const kindLabel = t(`codeReview.kind.${entry.kind}`);
                        const isSelected = entry.path === active;
                        return (
                          <li key={entry.path} className="code-review-change-row">
                            <button
                              type="button"
                              className="code-review-change"
                              data-code-row=""
                              data-change-path={entry.path}
                              aria-label={[filename, kindLabel, folder].filter(Boolean).join(" · ")}
                              aria-current={isSelected ? "true" : undefined}
                              title={entry.previousPath ? folder : entry.path}
                              onClick={() => open(entry.path, "diff")}
                            >
                              <CodeFileIcon path={entry.path} />
                              <span className="code-review-change-label">
                                <span className="code-review-filename">{filename}</span>
                                {folder && <span className="code-review-path">{folder}</span>}
                              </span>
                              <span className="code-review-change-marks" aria-hidden="true">
                                <span className="code-review-kind" data-kind={entry.kind} title={kindLabel}>
                                  {changeMarks[entry.kind]}
                                </span>
                              </span>
                            </button>
                          </li>
                        );
                      })}
                  </ul>
              )
              : changes.isPending ? <p role="status">{t("codeReview.loadingChanges")}</p>
              : <>
                {displayedLimited && <p role="status">{t("codeReview.limited")}</p>}
                {!hasMatches && !changesFailed && !clean && (git || query) && <p role="status">{t("codeReview.noMatches")}</p>}
                {clean && active && <p role="status">{t(emptyChangesLabel)}</p>}
                {grouped ? groups.filter(({ entries }) => entries.length > 0).map(({ scope, entries }) => {
                  const pending = entries.filter(({ status }) => status === "pending").length;
                  const pendingLabel = pending > 0 ? t("codeReview.gitReview.groupPending", { count: formatNumber(pending) }) : undefined;
                  const count = formatNumber(entries.length);
                  const countLabel = t(entries.length === 1 ? "codeReview.contentSingleFile" : "codeReview.contentFiles", { count });
                  const label = t(`codeReview.gitReview.${scope}`);
                  return <details key={scope} className="code-changes-group" data-scope={scope} open>
                    <summary aria-label={[label, countLabel, pendingLabel].filter(Boolean).join(" · ")}>
                      <ActionIcon name="chevronDown" className="code-changes-group-chevron" />
                      <span className="code-changes-group-dot" aria-hidden="true" />
                      {label}
                      {pendingLabel && <span className="code-changes-group-pending" title={pendingLabel}>{pendingLabel}</span>}
                      <span className="code-changes-group-count">{count}</span>
                      {api.changeAllIndex && git && <IconButton className="code-review-row-action"
                        icon={scope === "unstaged" ? "add" : "remove"}
                        busy={Boolean(indexPending && indexInput && "all" in indexInput && indexInput.comparison === scope)}
                        label={t(scope === "unstaged" ? "codeReview.gitReview.stageAll" : "codeReview.gitReview.unstageAll")}
                        disabled={gitBusy || worktreeBusy}
                        onClick={(event) => {
                          event.preventDefault();
                          indexRowAction.current = null;
                          setEditorNotice("");
                          indexMutation.mutate({ all: true, comparison: scope, indexRevision: git.indexRevision });
                        }}
                      />}
                    </summary>
                    <ul>{entries.map(renderChange)}</ul>
                  </details>;
                })
                  : <ul>{shown.map(renderChange)}</ul>}
              </>}
          </div>
          {view === "changes" && !activePrDiff && git && (
            <CodeChangesGitFooter
              key={"commit-" + projectId}
              git={git.stagedLimited === undefined ? { ...git, stagedLimited: Boolean(changes.data?.localLimited ?? changes.data?.limited) } : git}
              canRemote={canRemoteGitSync}
              canCommit={Boolean(!branchView && !historical && typeof api.gitCommit === "function")}
              canPush={Boolean(canRemoteGitSync && git.branch && typeof api.gitPush === "function")}
              stagedCount={git.stagedCount ?? byScope.staged.size}
              hiddenStagedCount={Math.max(0, (git.stagedCount ?? 0) - byScope.staged.size)}
              uncertainCommit={uncertainCommit}
              onDismissUncertain={() => setUncertainCommit(false)}
              commitMessage={commitMessage}
              onCommitMessageChange={setCommitMessage}
              busy={gitBusy || worktreeBusy || uncertainCommit}
              syncAction={gitSyncAction}
              divergedNotice={gitDivergedNotice}
              onDismissDiverged={() => setGitDivergedNotice(null)}
              onCommit={handleGitCommit}
              onFetch={api.gitFetch ? () => { void handleGitFetch(false); } : undefined}
              onPull={api.gitPull ? (strategy) => { void handleGitPull(strategy); } : undefined}
              onPush={api.gitPush ? () => { void handleGitPush(); } : undefined}
              onOpenTerminal={onOpenInTerminal ? () => onOpenInTerminal({ cwd: currentWorktreePath ?? undefined }) : undefined}
              moreOpen={Boolean(gitMoreMenuAnchor)}
              onToggleMore={
                ((canRemoteGitSync && (
                  typeof api.gitFetch === "function"
                  || (git.branch && (typeof api.gitPull === "function" || (git.head && typeof api.gitPush === "function")))
                )) || (!branchView && !historical && Boolean(git.head) && typeof api.gitUndoCommit === "function") || onOpenInTerminal)
                  ? (anchor) => setGitMoreMenuAnchor((current) => (current ? undefined : anchor))
                  : undefined
              }
            />
          )}
          {gitMoreMenuAnchor && view === "changes" && (
            <SchemaObjectMenu
              anchor={gitMoreMenuAnchor}
              name={t("codeReview.gitSync.moreActions")}
              showName={false}
              actions={[
                ...(canRemoteGitSync && api.gitFetch ? [{
                  label: t("codeReview.gitSync.fetch"),
                  leading: <ActionIcon name="gitFetch" />,
                  run: () => { void handleGitFetch(false); },
                }] : []),
                ...(canRemoteGitSync && git?.branch && api.gitPull ? [
                  {
                    label: t("codeReview.gitSync.pull"),
                    leading: <ActionIcon name="gitPull" />,
                    run: () => { void handleGitPull("ff_only"); },
                  },
                  {
                    label: t("codeReview.gitSync.pullRebase"),
                    leading: <ActionIcon name="gitPull" />,
                    run: () => { void handleGitPull("rebase"); },
                  },
                ] : []),
                ...(canRemoteGitSync && git?.branch && git?.head && api.gitPush ? [{
                  label: !git.upstream ? t("codeReview.gitSync.publish") : t("codeReview.gitSync.push"),
                  leading: <ActionIcon name="gitPush" />,
                  run: () => { void handleGitPush(); },
                }] : []),
                ...(!branchView && !historical && git?.head && api.gitUndoCommit ? [{
                  label: t("codeReview.gitSync.undoLastCommit"),
                  leading: <ActionIcon name="undo" />,
                  separatorBefore: Boolean(
                    canRemoteGitSync && (
                      typeof api.gitFetch === "function"
                      || (git.branch && (typeof api.gitPull === "function" || typeof api.gitPush === "function"))
                    ),
                  ),
                  run: () => { void handleGitUndoCommit(); },
                }] : []),
                ...(onOpenInTerminal ? [{
                  label: t("codeReview.gitSync.openTerminal"),
                  leading: <ActionIcon name="terminal" />,
                  separatorBefore: Boolean(
                    (canRemoteGitSync && (
                      typeof api.gitFetch === "function"
                      || (git?.branch && (typeof api.gitPull === "function" || (git?.head && typeof api.gitPush === "function")))
                    )) || (!branchView && !historical && Boolean(git?.head) && typeof api.gitUndoCommit === "function"),
                  ),
                  run: () => onOpenInTerminal({ cwd: currentWorktreePath ?? undefined }),
                }] : []),
              ]}
              onClose={(restoreFocus) => {
                const invoker = gitMoreMenuAnchor;
                setGitMoreMenuAnchor(undefined);
                if (restoreFocus && invoker.isConnected) invoker.focus({ preventScroll: true });
              }}
            />
          )}
          {view === "files" && git && (
            <CodeFilesGitFooter
              git={git}
              worktrees={worktrees}
              canRemote={canRemoteGitSync && !uncertainCommit}
              busy={gitBusy || worktreeBusy || uncertainCommit}
              switching={worktreeBusy}
              syncAction={gitSyncAction}
              divergedNotice={uncertainCommit ? t("codeReview.gitSync.unknownResult") : gitDivergedNotice}
              onDismissDiverged={() => uncertainCommit ? setUncertainCommit(false) : setGitDivergedNotice(null)}
              onSwitchBranch={api.gitSwitchBranch ? (branchName, create) => { void handleGitSwitchBranch(branchName, create); } : undefined}
              onSwitchWorktree={onSwitchWorktree}
              onRevealWorktreeInFinder={revealInFinder ? (path) => revealInFinder({ kind: "worktree", projectId: project.id, path }) : undefined}
              onFetch={api.gitFetch ? () => { void handleGitFetch(false); } : undefined}
              onPull={api.gitPull ? (strategy) => { void handleGitPull(strategy); } : undefined}
              onPush={api.gitPush ? () => { void handleGitPush(); } : undefined}
              onOpenTerminal={onOpenInTerminal ? () => onOpenInTerminal({ cwd: currentWorktreePath ?? undefined }) : undefined}
            />
          )}
          </div>}
        </aside>
        </SampleProvider>
        {rail}
        {prFix && selectedGitHubTask && visible && onSendAttachmentToAgent && !offlineMode &&
          taskRefKey(prFix.item) === taskRefKey(selectedGitHubTask.item) &&
          <CodePrFix request={prFix} context={roundContext} watchKey={deliveryWatchKey}
            available={!rangeBlocked && !gitBusy && git?.head === prFix.item.headSha &&
              githubMetaLoadedProjectId === project.id && selectedTaskRepoMatched &&
              (!effectiveTaskAccountId || effectiveTaskAccountId === prFix.accountId) &&
              currentManagedWorktree?.purpose !== "review" && (!checkoutTask ||
                (matchesDevelopmentTask(checkoutTask, prFix.item) && roundContext?.taskId === checkoutTask.id))}
            onCancel={() => setPrFix(undefined)}
            onDraft={payload => {
              setPrFix(undefined);
              onSetActivePrDiff(null);
              setView("changes");
              onSendAttachmentToAgent(payload);
            }} />}
        <div className="code-review-detail" ref={detail}>
          <ReviewDraftBoundary>
          {selectedGitHubTask && (
            <CodeTaskDetail
              key={`${selectedGitHubTask.item.host}/${selectedGitHubTask.item.owner}/${selectedGitHubTask.item.repo}#${selectedGitHubTask.item.kind}:${selectedGitHubTask.item.number}`}
              projectId={project.id}
              repoKey={project.key}
              item={selectedGitHubTask.item}
              accountId={effectiveTaskAccountId}
              offline={offlineMode}
              onRequestFix={onSendAttachmentToAgent && !offlineMode ? (item, feedback, account) => {
                setPrFix({ item, feedback, accountId: account ?? effectiveTaskAccountId });
              } : undefined}
              isRepoMatched={selectedTaskRepoMatched}
              reviewPrBusy={reviewPrBusy}
              existingLocalTask={findLocalTaskForRef(selectedGitHubTask.item)}
              renderCloseout={item => {
                const primary = git?.worktrees?.find(tree => tree.primary);
                const remote = selectedGitHubTask.binding?.remoteName ?? repoBinding?.remoteName
                  ?? gitRemotes.find(entry => matchesRepoCoordinates(entry.host, entry.owner, entry.repo, item))?.name ?? "origin";
                return <CodePrCloseout
                  key={JSON.stringify([project.id, stableRepoKey, effectiveTaskAccountId, item.host, item.owner, item.repo,
                    item.number, item.headSha, item.baseRef, item.headRef, remote, offlineMode, gitNetworkCliAvailable, primary?.path, primary?.current])}
                  projectId={project.id} repoKey={stableRepoKey} item={item} accountId={effectiveTaskAccountId}
                  offline={offlineMode} unavailable={!gitNetworkCliAvailable || !primary} remote={remote}
                  primaryPath={primary?.path} inPrimary={Boolean(primary?.current)} busy={gitBusy || worktreeBusy}
                  pendingEdits={editPending || hasPendingCodeEdits(api)} onReturn={primary && onSwitchWorktreeAsync ? () => void revealTask(primary.path) : undefined}
                  onRefresh={() => {
                    if (workspaceDisposedRef.current) return;
                    refreshChanges();
                    window.dispatchEvent(new Event(AGENT_RECORDS_CHANGED_EVENT));
                  }} />;
              }}
              managedWorktree={findManagedWorktreeForRef(selectedGitHubTask.item)}
              onBackToFiles={() => setSelectedGitHubTask(null)}
              onStartWork={(detailData) => { if (allowTaskRef(detailData.item)) setStartWorkDetail(detailData); }}
              onContinueWork={(task) => void handleContinueTaskWork(task)}
              onReviewPrInCode={(detailData) => handleReviewPrInCode(detailData)}
              onSendToAgent={handleSendTaskToAgent}
              onOpenAgentDispatch={
                onSendGitHubTaskToAgent || onSendToAgent
                  ? (mode, detailData, selectedKeys) => {
                      if (!allowTaskRef(detailData.item)) return;
                      setDispatchModalState({
                        detail: detailData,
                        mode,
                        selectedCommentKeys: selectedKeys,
                      });
                    }
                  : undefined
              }
              onOpenDraftPr={openDraftPrForDetail}
              onOpenReviewSummary={openReviewSummaryForDetail}
              onOpenFileAtLine={(path, line) => {
                setSelectedGitHubTask(null);
                setView("files");
                setSidebarOpen(true);
                if (line && line >= 1) {
                  setArrival({ key: path, destination: { position: { line: line - 1, character: 0 } } });
                }
                open(path, "source");
              }}
              onOpenFolder={onOpenFolder}
              onOpenExternalUrl={onOpenExternalUrl}
              onCleanWorktree={(worktreePath) => { void handleCleanWorktree(worktreePath); }}
            />
          )}
          </ReviewDraftBoundary>
          {!selectedGitHubTask && <>
          {protection.status}
          {protection.dialog}
          <header className="code-review-editor-bar" ref={toolbar} tabIndex={-1}>
            {!sidebarOpen && <div className="code-review-header-actions">{refreshButton}{choose}</div>}
            {returnPoints.length > 0 && <IconButton icon="chevronLeft" className="code-review-tool" label={t("codeReview.definitionBack")} onClick={back} />}
            <CodeTabBar
              tabState={currentTabState}
              active={active}
              displayPathFor={(key) => {
                const draft = drafts.get(key);
                return draft ? draftTitle(t, draft) : externalFiles.get(key)?.path ?? key;
              }}
              statusFor={(key) => tabStatusByPath.get(key)}
              dirtyFor={(key) => Boolean(edits.get(key)?.dirty || pendingDraft(drafts.get(key)))}
              statusLabelFor={(key) => edits.get(key)?.dirty || pendingDraft(drafts.get(key)) ? t("codeReview.edit.unsaved") : undefined}
              onSelectTab={(key) => open(key, edits.has(key) ? "source" : undefined)}
              {...fileTabs.bar}
              onTabContextMenu={(event, key) => fileMenu(event, key, "tab")}
            />
            {pythonApi && <IconButton icon="play" className="code-review-tool" label={t("codeReview.debug.title")}
              description={formatCommandShortcut(CODE_SHORTCUTS["debug-panel"])}
              data-review-dock-toggle="debug" aria-expanded={dock === "debug"} aria-controls={dock === "debug" ? dockId : undefined}
              onClick={() => {
                if (dock === "debug") closeDock();
                else showDebugPanel();
              }} />}
            <IconButton icon="add" className="code-review-tool" label={t("codeReview.newDraft")}
              description={formatCommandShortcut(CODE_SHORTCUTS["new-draft"])}
              aria-keyshortcuts={usesAppleKeyboard() ? "Meta+N" : "Control+N"} onClick={newDraft} />
          </header>
          {active && activeDraft ? <SessionReader key={active} draft={activeDraft} draftKey={active} protection={protection} wrap={wordWrap}
            onEdit={(draft) => setDrafts((current) => new Map(current).set(active, draft))}
            outline={renderOutline()} readerRef={readerRef} dock={renderDock()} footer={renderStatus()} onCopy={copy} />
          : active && activePrDiff && activePrDiffEntry ? (
            prDiffContentQuery.isPending ? (
              <><div className="code-review-reader-body">
                <EmptyState className="code-review-placeholder" title={<span role="status">{t("navigation.loadingWorkspace")}</span>} />
                {renderOutline()}
              </div>{renderDock()}<div className="code-review-reading-status">{renderStatus()}</div></>
            ) : prDiffContentQuery.isError || !prDiffContentQuery.data ? (
              <><div className="code-review-reader-body">
                <div className="code-review-status code-review-placeholder" role="alert">
                  <p>{parseGitHubError(prDiffContentQuery.error).message || t("codeReview.fileFailed")}</p>
                  <Button size="small" onClick={() => { void prDiffContentQuery.refetch(); }}>{t("codeReview.refresh")}</Button>
                </div>
                {renderOutline()}
              </div>{renderDock()}<div className="code-review-reading-status">{renderStatus()}</div></>
            ) : prDiffContentQuery.data.binary ? (
              <><div className="code-review-reader-body">
                <EmptyState className="code-review-placeholder" icon={<ActionIcon name="codeDocument" />}
                  title={basename(activePrDiffEntry.path)}
                  description={t("codeReview.file.binary")} />
                {renderOutline()}
              </div>{renderDock()}<div className="code-review-reading-status">{renderStatus()}</div></>
            ) : (
              <CodeReviewReader
                key={`pr-diff:${commentsReviewKey}:${visiblePrBase}:${activePrDiffEntry.path}`}
                path={activePrDiffEntry.path}
                text={prDiffContentQuery.data.after}
                original={prDiffContentQuery.data.before}
                onCopy={copy}
                heading={
                  <div className="code-review-document-heading">
                    <CodeDocumentBreadcrumb
                      displayPath={activePrDiffEntry.path}
                      onRevealFolderInTree={revealFolder}
                      onRevealFileInTree={revealFile}
                      onRevealInFinder={revealFileInFinder(activePrDiffEntry.path, undefined)}
                      onRevealFolderInFinder={revealEntry}
                    />
                  </div>
                }
                comparison={t("codeReview.tasks.prDiffBanner", {
                  number: activePrDiff.number,
                  base: (visiblePrBase ?? activePrDiff.baseSha).slice(0, 7),
                  head: activePrDiff.headSha.slice(0, 7),
                })}
                readPosition={() => readPosition(`pr:${commentsReviewKey}:${visiblePrBase}:${activePrDiffEntry.path}`)}
                onPosition={(position) => savePosition(`pr:${commentsReviewKey}:${visiblePrBase}:${activePrDiffEntry.path}`, position)}
                arrival={arrival?.key === activePrDiffEntry.path ? arrival.destination : undefined}
                lineCommentsEnabled={!prRange.incremental}
                commentScopeKind="pr"
                onArrival={(found) => {
                  setArrival(undefined);
                  if (found === false) setEditorNotice(t("codeReview.contentStale"));
                }}
                outline={renderOutline()}
                dock={renderDock()}
                footer={renderStatus()}
                projectId={project.id}
                reviewKey={commentsReviewKey}
                extensionsApi={extensionsApi}
                extensions={extensions}
                onSyntaxActivity={onSyntaxActivity}
                readerRef={readerRef}
                wrap={wordWrap}
              />
            )
          )
          : activePrDiff && reviewing ? <div className="code-review-reader-body">
              <EmptyState className="code-review-placeholder" title={t(prDiffFilesQuery.isPending ? "codeReview.loadingChanges"
                : prDiffFilesQuery.isError ? "codeReview.fileFailed" : prRange.incremental && !visiblePrEntries.length
                  ? "codeRange.empty" : "codeReview.selectFileHelp")} />
            </div>
          : active ? <FileReview key={JSON.stringify([active, reloadId])}
            editStore={localSource ? editStore : undefined}
            onSaveForTools={() => { void saveEdit(active); }}
            onRevert={() => setDiscardEdit(active)}
            onCompareDisk={(text) => protection.compare(active, text)}
            onSaveAs={protection.saveAs ? () => void protection.saveAs?.(active) : undefined}
            onFirstEdit={() => {
              setTabState((prev) => promotePreviewTab(prev ?? currentTabState, active));
              setReadingMode(active, "source");
            }}
            api={api} project={project} path={active} dependency={dependency} change={change} mode={readingMode}
            markdownPreviewEnabled={markdownPreviewEnabled}
            yamlPreviewEnabled={yamlPreviewEnabled}
            markdownView={markdownViews.get(active) ?? (api.saveEdit ? "source" : "preview")}
            onMarkdownViewChange={(next) => setMarkdownViews((current) => {
              if (current.get(active) === next) return current;
              return new Map(current).set(active, next);
            })}
            branchReviewKey={change ? branchReviewKey : undefined} previousReview={historical && Boolean(change)}
            onRevealInFinder={revealFileInFinder(active, dependency)} onRevealFolderInFinder={dependency ? undefined : revealEntry}
            onRevealFolderInTree={dependency ? undefined : revealFolder}
            onRevealFileInTree={dependency ? undefined : revealFile}
            allowLanguageTools={allowDefinitions} eslintAvailability={eslintAvailability}
            showOutline={outlineOpen} renderOutline={renderOutline} renderDock={renderDock} renderStatus={renderStatus}
            checkFiles={checkRun?.status === "running" ? undefined : checkRun?.files}
            extensionsApi={extensionsApi} extensions={extensions} onSyntaxActivity={onSyntaxActivity}
            readerRef={readerRef}
            wrap={wordWrap}
            debugSource={debugSource}
            locateOutline={(position) => {
              setArrival({ key: active, destination: { position } });
              setReadingMode(active, "source");
            }}
            baseline={baseline} baselineCommit={baselineCommit} gitControls={diffControls} readPosition={readPosition} savePosition={savePosition} onModeChange={(mode) => {
              definitionVersion.current += 1;
              setDefinitionDialog(undefined);
              setEditorNotice("");
              setReadingMode(active, mode);
            }}
            onSaved={() => {
              setNoteRevision((current) => current + 1);
              if (active) setTabState((prev) => promotePreviewTab(prev ?? currentTabState, active));
            }} onRefresh={refreshProject} onCopy={copy}
            arrival={arrival?.key === active ? arrival.destination : undefined} onArrival={(found) => {
              setArrival(undefined);
              if (found === false) setEditorNotice(t("codeReview.contentStale"));
            }} onBack={back}
            onDefinition={api.definition ? (gesture, mode) => {
              const origin = dependency?.sourceId
                ? { kind: "dependency" as const, id: dependency.sourceId }
                : { kind: "workspace" as const, path: active };
              void lookUpDefinition({ key: active, mode, viewport: gesture.viewport }, { origin, text: gesture.text, position: gesture.position, enable: false });
            } : undefined} />
            : <><div className="code-review-reader-body">
              <EmptyState className="code-review-placeholder" icon={<ActionIcon name={view === "changes" && clean ? "check" : "codeDocument"} />}
                title={t(view === "changes" && clean ? emptyChangesLabel : "codeReview.selectFile")}
                description={branchView && clean ? undefined : t(view === "changes" && clean ? "codeReview.cleanHelp" : "codeReview.selectFileHelp")}
                actions={view === "changes" || !sidebarOpen ? <Button onClick={browseFiles}>{t("codeReview.browseFiles")}</Button> : undefined} />
              {renderOutline()}
            </div>{renderDock()}<div className="code-review-reading-status">{renderStatus()}<span>{baseline}</span></div></>}
          </>}
        </div>
      </>}
    </CodeWorkspaceFrame>
    {contextMenu.surface}
    {renameEntry && api.renameEntry && <CodeRenameEntryDialog
      currentName={basename(renameEntry)}
      path={renameEntry}
      rename={(nextName) => api.renameEntry!(project.id, renameEntry, nextName)}
      onDismiss={() => setRenameEntry(undefined)}
      onRenamed={(nextPath) => {
        setRenameEntry(undefined);
        finishRename(renameEntry, nextPath);
      }} />}
    {deleteEntry && api.deleteEntry && <ModalSurface label={t("codeReview.files.deleteTitle")} onDismiss={() => { if (!deleteBusy) setDeleteEntry(undefined); }}>
      <div className="code-definition-dialog ds-surface">
        <h2>{t("codeReview.files.deleteTitle")}</h2>
        <p>{t("codeReview.files.deleteDetail", { path: deleteEntry })}</p>
        {deleteError && <p role="alert">{t("codeReview.files.deleteFailed")}</p>}
        <div className="code-review-note-actions">
          <Button data-modal-focus disabled={deleteBusy} onClick={() => setDeleteEntry(undefined)}>{t("codeReview.cancel")}</Button>
          <Button variant="danger" busy={deleteBusy} onClick={() => {
            const targetPath = deleteEntry;
            if (editStore.protects(targetPath)) {
              setDeleteEntry(undefined);
              setEditorNotice(t("codeReview.edit.pending"));
              return;
            }
            setDeleteBusy(true);
            setDeleteError(false);
            void api.deleteEntry!(project.id, targetPath)
              .then(() => {
                setDeleteEntry(undefined);
                if (cutEntry && (cutEntry === targetPath || cutEntry.startsWith(`${targetPath}/`))) setCutEntry(undefined);
                closeTabs(openTabs.filter((tabPath) => tabPath === targetPath || tabPath.startsWith(`${targetPath}/`)), false);
                refreshAfterLocalMutation([folderName(targetPath)], [targetPath], [targetPath]);
              })
              .catch(() => setDeleteError(true))
              .finally(() => setDeleteBusy(false));
          }}>{t("codeReview.files.deleteConfirm")}</Button>
        </div>
      </div>
    </ModalSurface>}
    {(api.paths || canSearchContent) && <CodeQuickOpen api={api} projectId={project.id} repoKey={project.key} visible={Boolean(quickOpen)}
      initialMode={quickOpen?.mode ?? "files"} openRequestId={quickOpen?.requestId ?? 0} anchor={searchAnchor}
      searchVersion={searchVersion}
      workingSetScores={workingSetFiles}
      contentQuery={contentQuery} onContentQuery={setContentQuery}
      onRevealInFinder={revealEntry}
      recent={quickOpenRecent} untracked={quickOpenUntracked} unavailable={quickOpenUnavailable}
      onOpen={(path, position) => {
        learnFileAccess(path);
        if (position) setArrival({ key: path, destination: { position } });
        else pendingFocus.current = "tab";
        open(path, "source");
      }}
      onHit={(path, match) => void locateSearchHit(path, match)}
      onOpenGitHubUrl={(ref) => {
        setQuickOpen(undefined);
        setLocalPendingTaskUrl(ref);
        setView("tasks");
        setSidebarOpen(true);
      }}
      onFind={quickOpen?.findInFile ? () => {
        requestAnimationFrame(() => {
          if (readerRef.current) readerRef.current.openFind();
          else detail.current?.querySelector<HTMLButtonElement>("[data-code-find]")?.click();
        });
      } : undefined}
      onDismiss={() => setQuickOpen(undefined)} />}
    {conflictPath && api.conflicts && <CodeConflictResolver key={JSON.stringify([projectId, conflictPath])}
      api={api.conflicts} path={conflictPath} projectId={projectId} indexRevision={git?.indexRevision}
      onPendingChange={setPendingConflict}
      pendingEdits={editPending} busy={gitBusy || worktreeBusy || !visible || changesFailed}
      onClose={() => setConflictPath(undefined)}
      onResolved={() => {
        setConflictPath(undefined);
        if (!editStore.protects(conflictPath)) finishEdit(conflictPath);
        selectComparison(conflictPath, "staged");
        refreshProject();
        onProjectNotice({ text: t("codeConflict.done", { path: conflictPath }), tone: "success" });
      }} />}
    {discardEdit && <ModalSurface label={t("codeReview.edit.confirm")} onDismiss={() => setDiscardEdit(undefined)}>
      <div className="code-definition-dialog ds-surface">
        <h2>{t("codeReview.edit.confirm")}</h2>
        <p>{discardEdit}</p>
        <div className="code-review-note-actions">
          <Button data-modal-focus onClick={() => setDiscardEdit(undefined)}>{t("codeReview.cancel")}</Button>
          <Button variant="danger" onClick={() => { finishEdit(discardEdit); setDiscardEdit(undefined); }}>{t("codeReview.edit.discard")}</Button>
        </div>
      </div>
    </ModalSurface>}
    {discardTabs && <ModalSurface label={t(discardTabs.some((path) => edits.get(path)?.dirty) ? "codeReview.edit.closeConfirm" : "codeReview.discardDraft")} onDismiss={() => setDiscardTabs(undefined)}>
      <div className="code-definition-dialog ds-surface">
        {discardTabs.some((path) => edits.get(path)?.dirty) ? <>
          <h2>{t("codeReview.edit.closeConfirm")}</h2>
          <ul className="code-review-restore-paths">{discardTabs.map((path) => {
            const draft = drafts.get(path);
            return (edits.get(path)?.dirty || pendingDraft(draft)) && <li key={path}>{draft ? draftTitle(t, draft) : path}</li>;
          })}</ul>
        </> : <><h2>{t("codeReview.discardDraft")}</h2><p>{t("codeReview.discardDraftDetail")}</p></>}
        <div className="code-review-note-actions">
          <Button data-modal-focus onClick={() => setDiscardTabs(undefined)}>{t("codeReview.cancel")}</Button>
          <Button variant="danger" onClick={() => { closeTabs(discardTabs, true, { includePinned: true }); setDiscardTabs(undefined); }}>
            {t(discardTabs.some((path) => edits.get(path)?.dirty) ? "codeReview.edit.dontSave" : "codeReview.discardDraftConfirm")}
          </Button>
          {discardTabs.some((path) => edits.get(path)?.dirty) &&
            <Button variant="primary" onClick={() => { void saveAndClose(discardTabs.filter((path) => !pendingDraft(drafts.get(path)))); }}>
              {t(discardTabs.some((path) => pendingDraft(drafts.get(path))) ? "codeReview.edit.saveKeepDrafts" : "codeReview.edit.save")}
            </Button>}
        </div>
      </div>
    </ModalSurface>}
    {restoreRequest && <ModalSurface label={t("codeReview.gitReview.restoreTitle")} onDismiss={() => setRestoreRequest(undefined)}>
      <div className="code-definition-dialog ds-surface">
        <h2>{t("codeReview.gitReview.restoreTitle")}</h2>
        {restoreRequest.files.some(({ remove }) => !remove) && <p>{t("codeReview.gitReview.restoreDetail")}</p>}
        {restoreIncludesNewFiles && <p>{t("codeReview.gitReview.discardNewDetail")}</p>}
        <ul className="code-review-restore-paths">{restoreRequest.files.map(({ path, remove }) => (
          <li key={path}>
            <code>{path}</code>
            {restoreIncludesNewFiles && <span className="code-review-restore-disposition" data-remove={remove || undefined}>
              {t(remove ? "codeReview.gitReview.discardNewAction" : "codeReview.gitReview.restoreAction")}
            </span>}
          </li>
        ))}</ul>
        <div className="code-review-note-actions">
          <Button data-modal-focus onClick={() => setRestoreRequest(undefined)}>{t("codeReview.cancel")}</Button>
          <Button variant="danger" disabled={gitBusy || worktreeBusy} onClick={() => {
            setRestoreRequest(undefined);
            setEditorNotice("");
            restoreMutation.mutate({
              indexRevision: restoreRequest.indexRevision,
              files: restoreRequest.files.map(({ path, evidence }) => ({ path, evidence })),
            });
          }}>{t(restoreIncludesNewFiles ? "codeReview.gitReview.discardConfirm" : "codeReview.gitReview.restoreConfirm")}</Button>
        </div>
      </div>
    </ModalSurface>}
    {definitionDialog && definitionDialog.point.key === active && <CodeDefinitionPicker targets={definitionDialog.targets}
      onOpen={(target) => visitDefinition(target, definitionDialog.point)} onDismiss={() => setDefinitionDialog(undefined)} />}
    {startWorkDetail && (
      <CodeStartWorkModal
        key={`start-${startWorkDetail.item.host}/${startWorkDetail.item.owner}/${startWorkDetail.item.repo}#${startWorkDetail.item.kind}:${startWorkDetail.item.number}`}
        projectId={project.id}
        repoKey={stableRepoKey}
        detail={startWorkDetail}
        accountId={effectiveTaskAccountId}
        viewerLogin={resolveAccountLogin(effectiveTaskAccountId, startWorkDetail.item.host)}
        branchPattern={selectedGitHubTask?.binding?.branchPattern ?? repoBinding?.branchPattern ?? null}
        defaultBaseBranch={startWorkDetail.item.baseRef ?? primaryBranchName}
        existingLocalTask={findLocalTaskForRef(startWorkDetail.item)}
        onCheckBinding={checkTaskBeforeBinding}
        canLaunchAgent={Boolean(onSendGitHubTaskToAgent || onSendToAgent)}
        canQueue={Boolean(onSendGitHubTaskToAgent && gitNetworkCliAvailable && !offlineMode)}
        onStarted={(task, worktreePath, warning, launchAgent) => {
          const startedDetail = startWorkDetail;
          setStartWorkDetail(null);
          if (warning) {
            onGlobalNotice({ text: warning, tone: "warning" });
          }
          void githubListManagedWorktrees(stableRepoKey).then(setManagedWorktrees).catch(() => {});
          if (launchAgent && startedDetail) {
            const prompt = buildTaskBriefPrompt({
              detail: startedDetail,
              selectedCommentKeys: defaultSelectedCommentKeys(startedDetail.comments),
              mode: "develop",
              attachedEvidence: task.attachedEvidence ?? null,
            });
            void dispatchTaskToAgent({
              prompt,
              mode: "develop",
              detail: startedDetail,
              task,
              worktreePath,
              autoStart: true,
              background: launchAgent === "queue",
              reveal: launchAgent !== "queue",
            });
          } else {
            void verifyTaskCheckout(task).then(verified => verified && revealTask(verified.tree.path, verified.saved));
          }
        }}
        onDismiss={() => setStartWorkDetail(null)}
      />
    )}
    {dispatchModalState && (
      <CodeAgentDispatchModal
        key={`dispatch-${dispatchModalState.detail.item.host}/${dispatchModalState.detail.item.owner}/${dispatchModalState.detail.item.repo}#${dispatchModalState.detail.item.kind}:${dispatchModalState.detail.item.number}:${dispatchModalState.mode}`}
        detail={dispatchModalState.detail}
        mode={dispatchModalState.mode}
        selectedCommentKeys={dispatchModalState.selectedCommentKeys}
        existingLocalTask={findLocalTaskForRef(dispatchModalState.detail.item)}
        managedWorktree={findManagedWorktreeForRef(dispatchModalState.detail.item)}
        branchPattern={selectedGitHubTask?.binding?.branchPattern ?? repoBinding?.branchPattern ?? null}
        defaultBaseBranch={dispatchModalState.detail.item.baseRef ?? primaryBranchName}
        onPreparePrWorktree={preparePrWorktreeForDispatch}
        onPrepareIssueWorktree={prepareIssueWorktreeForDispatch}
        onDispatch={(payload) => {
          setDispatchModalState(null);
          void dispatchTaskToAgent({ ...payload, reveal: true });
        }}
        onDismiss={() => setDispatchModalState(null)}
      />
    )}
    {draftPrModalState && (
      <CodeDraftPrModal
        key={`draft-${draftPrModalState.host}/${draftPrModalState.owner}/${draftPrModalState.repo}:${draftPrModalState.task?.id ?? draftPrModalState.detail?.item.number ?? "new"}`}
        projectId={project.id}
        repoKey={stableRepoKey}
        owner={draftPrModalState.owner}
        repo={draftPrModalState.repo}
        host={draftPrModalState.host}
        remoteName={draftPrModalState.remoteName}
        accountId={draftPrModalState.accountId}
        accountLogin={draftPrModalState.accountLogin}
        defaultBaseBranch={draftPrModalState.defaultBaseBranch}
        defaultHeadBranch={draftPrModalState.defaultHeadBranch}
        task={draftPrModalState.task}
        detail={draftPrModalState.detail}
        pipelineProof={draftPrModalState.pipelineProof}
        gitNetworkCliAvailable={gitNetworkCliAvailable}
        onOpenExternalUrl={onOpenExternalUrl}
        onPublished={(_result, updatedTask) => {
          if (updatedTask) selectTask(updatedTask);
        }}
        onDismiss={() => setDraftPrModalState(null)}
      />
    )}
    {reviewSummaryModalState && summaryEvidence && (
      <CodeReviewSummaryModal
        key={`summary-${reviewSummaryModalState.detail.item.host}/${reviewSummaryModalState.detail.item.owner}/${reviewSummaryModalState.detail.item.repo}#${reviewSummaryModalState.detail.item.number}`}
        detail={reviewSummaryModalState.detail}
        localHeadSha={reviewSummaryModalState.localHeadSha}
        {...summaryEvidence}
        accountId={reviewSummaryModalState.accountId}
        onOpenExternalUrl={onOpenExternalUrl}
        onDismiss={() => setReviewSummaryModalState(null)}
      />
    )}
  </>;
}

function navigateActivityBar(event: KeyboardEvent<HTMLElement>) {
  const { key } = event;
  if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
  const buttons = [...event.currentTarget.querySelectorAll("button")];
  const index = buttons.findIndex((button) => button === event.target);
  if (index < 0) return;
  const next = key === "Home" ? 0 : key === "End" ? buttons.length - 1
    : (index + (key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[next].focus();
}
