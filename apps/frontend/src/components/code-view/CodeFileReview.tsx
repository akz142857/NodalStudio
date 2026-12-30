import { workspaceGeneration } from "../../platform/workspace-storage";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { EmptyState } from "../../design-system/EmptyState";
import { useI18n } from "../../i18n";
import type {
  CodeChangeComparison, CodeDefinitionPosition, CodeDefinitionTarget, CodeExtension, CodeExtensionPlatform,
  CodeReviewChange, CodeReviewDocument, CodeReviewPlatform, CodeReviewProject, CodeReviewVersion,
} from "../../platform/code-review";
import type { CodeEditStore } from "./code-edit-store";
import { exceedsCodeToolLimit } from "./code-text-limits";
import { ActionIcon } from "../ActionIcon";
import { CodeFileContent, CodeFileViewSwitcher, type CodeFileView } from "./CodeFileContent";
import { CodeMediaPreview } from "./CodeMediaPreview";
import { type CodeReaderHandle, type DefinitionArrival, type DefinitionGesture, type ReadingPosition } from "./CodeReviewReader";
import { CodeReviewOutline } from "./CodeReviewOutline";
import type { ExtensionActivity } from "./CodeReviewExtensions";
import { checkTargetProblem, isEslintSource, normalizeReviewText, type EslintAvailability, type ReadingMode } from "./code-review-checks";
import type { CheckedFile, DisplayedCheckTarget } from "./use-code-review-checks";
import { codeTextPreview, previewableMediaKind, supportsCodeNavigation } from "./code-review-file-types";
import { reviewHistory, reviewNoteDraft, saveReviewDraft, saveReviewNote, type ReviewNote } from "./code-review-notes";
import { versionReviewStatus } from "./code-git-review";
import { codeReviewKeys } from "./code-review-query-keys";
import type { PythonDebugSource } from "./python-debug-source";
import { CodeDocumentBreadcrumb } from "./FileReaderToolbar";
import { CodeFileHistory } from "./CodeFileHistory";

const textFor = (version: CodeReviewVersion | null | undefined) => version?.state === "text" ? version.text : undefined;

function useRecentDiskBaseline(key: string, text: string | undefined) {
  const [snapshot, setSnapshot] = useState<{ key: string; text?: string; baseline?: string }>({ key, text });
  if (snapshot.key !== key || snapshot.text !== text) {
    setSnapshot({
      key,
      text,
      baseline: snapshot.key === key && text !== undefined ? snapshot.text : undefined,
    });
  }
  useEffect(() => {
    if (snapshot.baseline === undefined) return;
    const timer = window.setTimeout(() => {
      setSnapshot(current => current === snapshot ? { ...current, baseline: undefined } : current);
    }, 8_000);
    return () => window.clearTimeout(timer);
  }, [snapshot]);
  return snapshot.baseline;
}

export type NoteStatus = ReviewNote["status"] | "recheck" | "pending";
export type RenderDock = (current?: DisplayedCheckTarget, note?: { path: string; status: NoteStatus; body: ReactNode }) => ReactNode;
export type RenderStatus = (status?: NoteStatus) => ReactNode;

export function FileReview({ api, project, path, dependency, change, mode, baseline, baselineCommit, readPosition, savePosition, onModeChange, onSaved, onRefresh, onCopy, editStore, onFirstEdit, onSaveForTools, onRevert, onCompareDisk, onSaveAs, onRevealInFinder, onRevealFolderInFinder, onRevealFolderInTree, onRevealFileInTree, gitControls,
  onDefinition, allowLanguageTools, eslintAvailability, onBack, arrival, onArrival, showOutline, locateOutline, renderOutline, renderDock, renderStatus,
  checkFiles, extensionsApi, extensions, onSyntaxActivity, readerRef, debugSource, wrap, branchReviewKey, previousReview, markdownPreviewEnabled = true, yamlPreviewEnabled = true, markdownView: controlledMarkdownView, onMarkdownViewChange }: {
  api: CodeReviewPlatform;
  project: CodeReviewProject;
  path: string;
  dependency?: CodeDefinitionTarget;
  change?: CodeReviewChange;
  mode: ReadingMode;
  baseline: string;
  baselineCommit?: string | null;
  branchReviewKey?: string;
  previousReview?: boolean;
  markdownPreviewEnabled?: boolean;
  yamlPreviewEnabled?: boolean;
  markdownView?: "preview" | "source";
  onMarkdownViewChange?: (next: "preview" | "source") => void;
  gitControls?: (current: boolean, hunks: CodeReviewDocument["stageHunks"]) => ReactNode;
  readPosition: (key: string) => ReadingPosition | undefined;
  savePosition: (key: string, position: ReadingPosition) => void;
  onModeChange: (mode: ReadingMode) => void;
  onSaved: () => void;
  onRefresh: () => void;
  onCopy: (text: string) => void;
  editStore?: CodeEditStore;
  onFirstEdit?: () => void;
  onSaveForTools?: () => void;
  onRevert?: () => void;
  onCompareDisk?: (text: string) => void;
  onSaveAs?: () => void;
  onRevealInFinder?: () => void;
  onRevealFolderInFinder?: (path: string) => void;
  onRevealFolderInTree?: (folderPath: string) => void;
  onRevealFileInTree?: (filePath: string) => void;
  onDefinition?: (gesture: DefinitionGesture, mode: ReadingMode) => void;
  allowLanguageTools: boolean;
  eslintAvailability: EslintAvailability;
  locateOutline: (position: CodeDefinitionPosition) => void;
  showOutline: boolean;
  renderOutline: (outline?: ReactNode) => ReactNode;
  renderDock: RenderDock;
  renderStatus: RenderStatus;
  checkFiles?: readonly CheckedFile[];
  extensionsApi?: CodeExtensionPlatform;
  extensions: CodeExtension[];
  onSyntaxActivity: (path: string, activity: ExtensionActivity) => void;
  onBack?: () => void;
  arrival?: DefinitionArrival;
  onArrival: (found?: boolean) => void;
  readerRef?: Ref<CodeReaderHandle>;
  debugSource?: PythonDebugSource;
  wrap?: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const lastPosition = useRef<{ key: string; position: ReadingPosition } | undefined>(undefined);
  const [localMarkdownView, setLocalMarkdownView] = useState<"preview" | "source">("preview");
  const markdownView = controlledMarkdownView ?? localMarkdownView;
  const setMarkdownView = (next: "preview" | "source") => {
    setLocalMarkdownView(next);
    onMarkdownViewChange?.(next);
  };
  const compare = Boolean(change);
  const scope = change?.comparison;
  const readComparison = () => branchReviewKey && api.branchFile ? api.branchFile(project.id, path)
    : previousReview && compare ? api.file(project.id, path, compare, scope, true)
      : scope ? api.file(project.id, path, compare, scope) : api.file(project.id, path, compare);
  const file = useQuery({
    queryKey: [...codeReviewKeys.file(project.id, path, compare, change?.evidence, scope), ...(branchReviewKey ? [branchReviewKey] : previousReview ? ["previous"] : [])],
    queryFn: async (): Promise<CodeReviewDocument> => {
      if (dependency?.sourceId && api.definitionSource) {
        return { before: null, after: { state: "text", text: await api.definitionSource(project.id, dependency.sourceId) }, evidence: null, indexOnly: false };
      }
      const current = await readComparison();
      if ((scope || branchReviewKey) && current.evidence !== change?.evidence) throw new Error("codeReviewStale");
      return current;
    },
    placeholderData: keepPreviousData,
    retry: false,
    gcTime: 30_000,
  });
  const readWorkingTree = mode === "source" && compare && !branchReviewKey;
  const workingTree = useQuery({
    queryKey: codeReviewKeys.file(project.id, path, false),
    queryFn: () => api.file(project.id, path, false),
    enabled: readWorkingTree,
    retry: false,
    gcTime: 30_000,
  });
  const localSource = mode === "source" && !dependency && !branchReviewKey && !previousReview;
  const buffer = localSource ? editStore?.snapshot().get(path) : undefined;
  const raw = readWorkingTree ? workingTree.data : file.isPlaceholderData ? undefined : file.data;
  const largeSource = useMemo(() => {
    if (!localSource || raw?.after.state !== "text" || raw.editVersion || buffer) return false;
    return exceedsCodeToolLimit(raw.after.text);
  }, [buffer, localSource, raw]);
  const unsaved = buffer?.dirty || buffer?.saving;
  // Reuse the loaded text on first edit. Only flatten the retained base
  // when the cached disk document is missing or has a different version.
  const retainedBase = buffer && raw?.editVersion !== buffer.version ? buffer.base : undefined;
  const fallback = useMemo<CodeReviewDocument | undefined>(() => retainedBase ? {
    before: null, after: { state: "text", text: retainedBase.toString() }, evidence: null, indexOnly: false,
  } : undefined, [retainedBase]);
  const retained = buffer ? fallback ?? raw : undefined;
  const version = buffer?.version ?? raw?.editVersion;
  const diskVersion = !dependency && !branchReviewKey && !previousReview
    ? readWorkingTree ? workingTree.data?.after
      : scope !== "staged" && !file.data?.indexOnly ? file.data?.after : undefined
    : undefined;
  const diskBaseline = useRecentDiskBaseline(
    JSON.stringify([project.id, path, mode, scope]), textFor(diskVersion),
  );
  if (!retained && (file.isPending || (readWorkingTree && workingTree.isPending))) return <><div className="code-review-reader-body">
    <EmptyState className="code-review-placeholder" title={<span role="status">{t("navigation.loadingWorkspace")}</span>} />
    {renderOutline()}
  </div>{renderDock()}<div className="code-review-reading-status">{renderStatus()}</div></>;
  const document = file.data ?? raw ?? retained;
  const stale = (file.error instanceof Error ? file.error.message : String(file.error)) === "codeReviewStale";
  if (!document || (!retained && readWorkingTree && !workingTree.data)) return <><div className="code-review-reader-body">
    <div className="code-review-status code-review-placeholder" role="alert">
      <p>{t(dependency ? "codeReview.definitionSourceUnavailable" : stale ? "codeReview.stale" : "codeReview.fileFailed")}</p>
      <Button size="small" onClick={onRefresh}>{t("codeReview.refresh")}</Button>
    </div>
    {renderOutline()}
  </div>{renderDock()}<div className="code-review-reading-status">{renderStatus()}</div></>;

  const { before, after, evidence, indexOnly } = document;
  const original = textFor(before);
  const revised = textFor(after);
  const diffAvailable = Boolean(before && (original !== undefined || before.state === "missing")
    && (revised !== undefined || after.state === "missing"));
  const source = retained?.after ?? raw?.after ?? after;
  const showingOriginal = source.state === "missing" && original !== undefined;
  const fullText = textFor(source) ?? (showingOriginal ? original : undefined);
  const diff = diffAvailable && mode === "diff";
  const displayPath = dependency?.path ?? path;
  const mediaKind = !dependency && !branchReviewKey && !previousReview ? previewableMediaKind(displayPath) : undefined;
  const previewKind = largeSource || fullText === undefined ? undefined : codeTextPreview(displayPath,
    { markdown: markdownPreviewEnabled, yaml: yamlPreviewEnabled, svg: mediaKind === "image" });
  const isTextEncodedPdf = mediaKind === "pdf" && source.state === "text" && source.text.startsWith("%PDF-");
  const mediaSource = mediaKind && api.readMedia && !diff && (isTextEncodedPdf
    || (fullText === undefined && (source.state === "binary" || source.state === "encoding" || source.state === "tooLarge")))
    ? { projectId: project.id, path, readMedia: api.readMedia } : undefined;
  const filename = displayPath.replaceAll("\\", "/").split("/").filter(Boolean).pop() ?? displayPath;
  const positionKey = JSON.stringify([path, diff ? scope ?? "diff" : "source", ...(branchReviewKey ? [branchReviewKey] : previousReview && diff ? ["previous"] : [])]);
  const heading = <div className="code-review-document-heading">
    <CodeDocumentBreadcrumb
      displayPath={displayPath}
      onRevealFolderInTree={onRevealFolderInTree}
      onRevealFileInTree={onRevealFileInTree}
      onRevealInFinder={onRevealInFinder}
      onRevealFolderInFinder={onRevealFolderInFinder}
    />
    {api.fileHistory && project.git === "ready" && !dependency && !previousReview &&
      <CodeFileHistory key={JSON.stringify([project.id, path])} api={api.fileHistory}
        projectId={project.id} path={path} onCopy={onCopy} wrap={wrap} />}
    {gitControls?.(!file.isPlaceholderData && !file.isError, document.stageHunks)}
  </div>;
  const reviewKey = branchReviewKey ?? project.key;
  const noteHistory = change && evidence ? reviewHistory(reviewKey, path) : undefined;
  const noteStatus = noteHistory && evidence ? versionReviewStatus(noteHistory, evidence, scope) : undefined;
  const noteTarget = t(indexOnly ? "codeReview.index" : "codeReview.worktree");
  const noteComparison = branchReviewKey ? baseline
    : scope ? t(scope === "staged" ? "codeReview.gitReview.stagedDiff" : "codeReview.gitReview.unstagedDiff")
      : baselineCommit ? `${baselineCommit.slice(0, 10)} → ${noteTarget}` : noteTarget;
  const note = noteHistory && noteStatus ? {
    path,
    status: noteStatus,
    body: <ReviewNotes key={evidence} reviewKey={reviewKey} path={path} document={document} readComparison={readComparison}
      history={noteHistory} scope={scope} comparison={noteComparison} onSaved={onSaved} />,
  } : undefined;
  const comparison = dependency ? t("codeReview.definitionDependency")
    : diff && scope ? t(scope === "staged" ? "codeReview.gitReview.stagedDiff" : "codeReview.gitReview.unstagedDiff")
    : diff && indexOnly ? t("codeReview.index")
    : !diff && showingOriginal ? t("codeReview.originalVersion") : diff && change?.staged ? t("codeReview.hasStaged") : baseline;
  const readerText = diff ? (revised ?? "") : (fullText ?? "");
  const liveSource = !largeSource && !branchReviewKey && !showingOriginal && !(diff && indexOnly);
  const origin = dependency?.sourceId ? { kind: "dependency" as const, id: dependency.sourceId } : { kind: "workspace" as const, path };
  const savePrompt = <div className="code-review-status" role="status">
    {t("codeReview.checks.reason.unsaved")}
    {onSaveForTools && !buffer?.error && <Button size="small" disabled={buffer?.saving} onClick={onSaveForTools}>{t("codeReview.edit.save")}</Button>}
  </div>;
  const outline = showOutline && unsaved ? savePrompt : showOutline && allowLanguageTools && liveSource && fullText !== undefined && api.documentOutline && supportsCodeNavigation(displayPath)
    ? <CodeReviewOutline locate={locateOutline} onRefresh={onRefresh}
      queryKey={codeReviewKeys.outline(project.id, path, readWorkingTree ? workingTree.dataUpdatedAt : file.dataUpdatedAt, mode)}
      load={async (enable) => {
        const result = await api.documentOutline?.(project.id, { origin, enable, text: normalizeReviewText(readerText) });
        if (enable) void client.invalidateQueries({ queryKey: codeReviewKeys.languages(project.id) });
        return result ?? { state: "unavailable" };
      }} />
    : undefined;
  const checkTarget = { path, mode: diff ? "diff" as const : "source" as const, evidence: diff ? evidence : null, indexOnly: diff && indexOnly,
    ...(diff && scope ? { comparison: scope } : {}) };
  const checkProblem = unsaved ? "unsaved" : largeSource ? "tooLarge" : checkTargetProblem(checkTarget, diff ? after : source, Boolean(dependency))
    ?? (isEslintSource(path) && eslintAvailability !== "enabled" ? eslintAvailability : undefined);
  const matchesCheck = (target: DisplayedCheckTarget["target"]) => target.path === path && target.mode === checkTarget.mode
    && target.evidence === checkTarget.evidence && target.indexOnly === checkTarget.indexOnly && target.comparison === checkTarget.comparison;
  const checkResult = !checkProblem ? checkFiles?.find((item) => item.status === "checked" && matchesCheck(item.target)) : undefined;
  const safeArrival = arrival && "check" in arrival && (unsaved || !matchesCheck({ ...arrival.check, path })) ? undefined : arrival;
  const preview = !diff && !safeArrival && markdownView === "preview" ? previewKind : undefined;
  function changeView(next: CodeFileView) {
    if (next === "diff") onModeChange("diff");
    else {
      setMarkdownView(next);
      if (mode !== "source") onModeChange("source");
    }
  }
  const canDiff = diffAvailable || (readWorkingTree && file.isError);
  const viewSwitcher = (canDiff || previewKind) && <CodeFileViewSwitcher
    value={diff ? "diff" : preview ? "preview" : "source"} canDiff={canDiff} canPreview={Boolean(previewKind)} onChange={changeView} />;
  const inspector = renderOutline(outline);
  const dock = renderDock(branchReviewKey || previousReview ? undefined : { target: checkTarget, text: readerText, problem: checkProblem }, note);
  const status = renderStatus(noteStatus);
  return <>
    {largeSource && <div className="code-review-status" role="status">{t("codeReview.file.readOnlyLarge")}</div>}
    {buffer?.error && <div className="code-review-status" role="alert">
      {t(buffer.error === "conflict" ? "codeReview.edit.conflict" : buffer.error === "large" ? "codeReview.edit.large"
        : buffer.error === "displaced" ? "codeReview.edit.displaced" : "codeReview.edit.failed")}
      {onCompareDisk && <Button size="small" onClick={() => onCompareDisk(buffer.state.doc.toString())}>{t("codeReview.edit.compare")}</Button>}
      {onSaveAs && <Button size="small" onClick={onSaveAs}>{t("codeReview.edit.saveAs")}</Button>}
      <Button size="small" onClick={() => onCopy(buffer.state.doc.toString())}>{t("codeReview.edit.copy")}</Button>
      <Button size="small" onClick={onRevert}>{t("codeReview.edit.discard")}</Button>
    </div>}
    {change?.previousPath && <p className="code-review-status">{t("codeReview.renamedFrom", { path: change.previousPath })}</p>}
    {mode === "diff" && document.executableChangedTo !== undefined && <p className="code-review-status" role="status">
      {t(document.executableChangedTo ? "codeReview.gitReview.executable" : "codeReview.gitReview.nonExecutable")}
    </p>}
    {mediaSource && mediaKind ? <CodeMediaPreview source={mediaSource} filename={filename} kind={mediaKind}
      heading={heading} outline={inspector} dock={dock} footer={status}
      comparison={comparison} onRefresh={onRefresh} onRevealInFinder={onRevealInFinder} />
      : diff || fullText !== undefined ? <CodeFileContent path={displayPath} original={diff ? (original ?? "") : undefined}
      edit={localSource && editStore && version && source.state === "text" && !isTextEncodedPdf
        ? { store: editStore, version, onFirstChange: onFirstEdit } : undefined}
      preview={preview} onSwitchToSource={() => changeView("source")} onRefresh={onRefresh}
      sourceBaseline={!diff && change && !showingOriginal ? original : undefined}
      diskBaseline={diskBaseline}
      sourceFileChange={!diff && change ? showingOriginal ? "deleted" : before?.state === "missing" ? "added" : undefined : undefined}
      text={preview && buffer ? buffer.state.doc.toString() : readerText} onCopy={onCopy} onRevealInFinder={onRevealInFinder} viewSwitcher={viewSwitcher} heading={heading}
      fallbackCopy={after.state === "missing" && diff ? original : undefined} footer={status} dock={dock} comparison={comparison}
      reviewKey={reviewKey}
      commentScopeKind={branchReviewKey ? "branch" : undefined}
      readPosition={() => readPosition(positionKey) ?? (lastPosition.current?.key === positionKey ? lastPosition.current.position : undefined)}
      onPosition={(position) => {
        lastPosition.current = { key: positionKey, position };
        savePosition(positionKey, position);
      }}
      onDefinition={onDefinition && liveSource ? (gesture) => onDefinition(gesture, diff ? "diff" : "source") : undefined}
      onReferences={allowLanguageTools && liveSource && api.documentHighlights ? (position, text) => api.documentHighlights?.(project.id, { origin, position, text }) ?? Promise.resolve([]) : undefined}
      outline={inspector} checkResult={buffer?.dirty ? undefined : checkResult} readerRef={readerRef}
      debugSource={liveSource && !diff ? debugSource : undefined}
      wrap={wrap}
      extensionsApi={dependency || largeSource ? undefined : extensionsApi} extensions={extensions} projectId={project.id} onSyntaxActivity={onSyntaxActivity}
      onBack={onBack} arrival={safeArrival} onArrival={onArrival} />
      : <>{heading}<div className="code-review-reader-body">
        <EmptyState className="code-review-placeholder" icon={<ActionIcon name="document" />} title={t(`codeReview.file.${source.state}`)} />
        {mode === "diff" && source.state === "tooLarge" && !branchReviewKey && !previousReview && scope !== "staged" &&
          <Button size="small" onClick={() => changeView("source")}>{t("codeReview.file.openSource")}</Button>}
        {inspector}
      </div>{dock}<div className="code-review-reading-status">{status}</div></>}
    {change && !diffAvailable && fullText !== undefined && <p className="code-review-status" role="status">{t("codeReview.diffUnavailable")}</p>}
  </>;
}

function ReviewNotes({ reviewKey, path, document, history, scope, comparison, onSaved, readComparison }: {
  reviewKey: string;
  path: string;
  document: CodeReviewDocument;
  history: ReviewNote[];
  scope?: CodeChangeComparison;
  comparison: string;
  readComparison: () => Promise<CodeReviewDocument>;
  onSaved: () => void;
}) {
  const { t, formatDate } = useI18n();
  const [generation] = useState(workspaceGeneration);
  const noteId = useId();
  const comparisonId = `${noteId}-comparison`;
  const current = history.find((entry) => entry.evidence === document.evidence);
  const older = history.filter((entry) => entry.evidence !== document.evidence);
  const [note, setNote] = useState(() => reviewNoteDraft(reviewKey, path, document.evidence) ?? current?.note ?? "");
  const save = useMutation({
    mutationFn: async (status: ReviewNote["status"]) => {
      const latest = await readComparison();
      if (generation !== workspaceGeneration() || !latest.evidence || latest.evidence !== document.evidence) throw new Error("codeReviewStale");
      saveReviewNote(reviewKey, path, { evidence: latest.evidence, comparison: scope, status, note, at: new Date().toISOString() });
      saveReviewDraft(reviewKey, path, latest.evidence, "");
    },
    onSuccess: onSaved,
  });
  return <div className="code-review-notes-body">
    <div className="code-review-note-composer ds-composite-field" aria-busy={save.isPending}>
      <label className="visually-hidden" htmlFor={noteId}>{t("codeReview.noteField")}</label>
      <textarea id={noteId} aria-describedby={comparisonId} rows={2} maxLength={2000} value={note} readOnly={save.isPending}
        onChange={(event) => {
          setNote(event.target.value);
          saveReviewDraft(reviewKey, path, document.evidence, event.target.value, current?.note ?? "");
        }} placeholder={t("codeReview.notePlaceholder")} />
      <div className="code-review-note-footer">
        <span id={comparisonId} className="code-review-note-comparison" title={comparison}>{comparison}</span>
        <div className="code-review-note-actions">
          <Button size="small" variant="secondary" disabled={save.isPending} busy={save.isPending && save.variables === "needsChanges"}
            onClick={() => save.mutate("needsChanges")}>{t("codeReview.needsChanges")}</Button>
          <Button size="small" variant="primary" disabled={save.isPending} busy={save.isPending && save.variables === "reviewed"}
            onClick={() => save.mutate("reviewed")}>{t("codeReview.markReviewed")}</Button>
        </div>
      </div>
    </div>
    {save.isError && <p className="code-review-note-feedback" role="alert">{t(save.error.message === "codeReviewStale" || String(save.error) === "codeReviewStale"
      ? "codeReview.stale" : "codeReview.noteFailed")}</p>}
    {older.length > 0 && <details className="code-review-history">
      <summary>{t("codeReview.history")}</summary>
      <ul>{[...older].reverse().map((entry) => <li key={entry.evidence}>
        <div>
          <span data-status={entry.status}>{t(`codeReview.${entry.status}`)}</span>
          <time dateTime={entry.at}>{formatDate(entry.at, "local", { dateStyle: "medium", timeStyle: "short" })}</time>
        </div>
        {entry.note && <p>{entry.note}</p>}
      </li>)}</ul>
    </details>}
  </div>;
}
