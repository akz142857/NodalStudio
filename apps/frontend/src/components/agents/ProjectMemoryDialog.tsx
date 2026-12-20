import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useId, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { NATIVE_TOOL_LABELS } from "../../platform/agent-engine-registry";
import {
  PROJECT_MEMORY_KINDS,
  PROJECT_MEMORY_SOURCE_KINDS,
  SHARING_POLICY_ENGINES,
  SHARING_REDACTION_LEVELS,
  confirmProjectMemory,
  getProjectBrief,
  getProjectSharingPolicy,
  memoryApplies,
  revokeProjectMemory,
  saveProjectBrief,
  saveProjectMemory,
  saveProjectSharingPolicy,
  tryResolveProjectContext,
  type ProjectBrief,
  type ProjectMemoryEntry,
  type ProjectMemoryKind,
  type ProjectMemorySourceKind,
  type ProjectSharingPolicy,
  type ResolvedProjectContext,
} from "../../platform/project-memory";

interface Props {
  projectRoot: string;
  sourceSessionId?: string;
  paths: readonly string[];
  entries: readonly ProjectMemoryEntry[];
  engine?: string;
  repoKey?: string;
  onChange: () => Promise<unknown>;
  onDismiss: () => void;
}

type DialogTab = "decisions" | "context" | "sharing";

interface LoadSlot<T> {
  root: string;
  status: "loaded" | "error";
  value: T | null;
  error?: string;
}

function formatLoadError(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function formatEngineLabel(engine: string): string {
  return (NATIVE_TOOL_LABELS as Record<string, string>)[engine] ?? engine;
}

export function ProjectMemoryDialog({
  projectRoot,
  sourceSessionId,
  paths,
  entries,
  engine = "codex",
  repoKey,
  onChange,
  onDismiss,
}: Props) {
  const { t } = useI18n();
  const title = useId();
  const [tab, setTab] = useState<DialogTab>("decisions");
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<string>();
  const [editingRevision, setEditingRevision] = useState<number>();
  const [kind, setKind] = useState<ProjectMemoryKind>("decision");
  const [sourceKind, setSourceKind] = useState<ProjectMemorySourceKind>(sourceSessionId ? "session" : "manual");
  const [sourceRef, setSourceRef] = useState("");
  const [text, setText] = useState("");
  const [path, setPath] = useState("");
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [refreshNonce, setRefreshNonce] = useState(0);

  // Project Brief state (independent of the 40-item / 6 KiB decision budget), keyed per projectRoot.
  const [briefSlot, setBriefSlot] = useState<LoadSlot<ProjectBrief> | null>(null);
  const [briefGoal, setBriefGoal] = useState("");
  const [briefPrinciples, setBriefPrinciples] = useState("");
  const [briefScope, setBriefScope] = useState("");
  const [briefExclusions, setBriefExclusions] = useState("");

  // Cross-engine sharing policy state (safe conservative defaults when unconfigured), keyed per projectRoot.
  const [policySlot, setPolicySlot] = useState<LoadSlot<ProjectSharingPolicy> | null>(null);
  const [allowedEngines, setAllowedEngines] = useState<string[]>([]);
  const [redactionLevel, setRedactionLevel] = useState<string>("strict");
  const [allowProjectDocs, setAllowProjectDocs] = useState(false);
  const [allowAbsolutePaths, setAllowAbsolutePaths] = useState(false);

  // Live resolved context & gaps preview, keyed per projectRoot.
  const [previewSlot, setPreviewSlot] = useState<LoadSlot<ResolvedProjectContext> | null>(null);

  const briefReady = briefSlot?.root === projectRoot && briefSlot.status === "loaded";
  const briefLoading = briefSlot?.root !== projectRoot;
  const briefLoadError = briefSlot?.root === projectRoot && briefSlot.status === "error"
    ? briefSlot.error
    : undefined;
  const brief = briefReady ? briefSlot.value : null;

  const policyReady = policySlot?.root === projectRoot && policySlot.status === "loaded";
  const policyLoading = policySlot?.root !== projectRoot;
  const policyLoadError = policySlot?.root === projectRoot && policySlot.status === "error"
    ? policySlot.error
    : undefined;
  const policy = policyReady ? policySlot.value : null;

  const previewReady = previewSlot?.root === projectRoot && previewSlot.status === "loaded";
  const previewLoading = previewSlot?.root !== projectRoot;
  const previewLoadError = previewSlot?.root === projectRoot && previewSlot.status === "error"
    ? previewSlot.error
    : undefined;
  const preview = previewReady ? previewSlot.value : null;

  const pathsKey = paths.join("\0");
  const entriesKey = entries
    .map(entry => `${entry.id}:${entry.status}:${entry.revision ?? 0}:${entry.verificationStatus ?? ""}`)
    .join("|");

  useEffect(() => {
    let cancelled = false;
    const focusPaths = pathsKey ? pathsKey.split("\0") : [];
    void Promise.allSettled([
      getProjectBrief(projectRoot),
      getProjectSharingPolicy(projectRoot),
      tryResolveProjectContext({
        projectRoot,
        repoKey,
        paths: focusPaths,
        purpose: "discussion",
        engine,
      }),
    ]).then(([briefResult, policyResult, previewResult]) => {
      if (cancelled) return;
      if (briefResult.status === "fulfilled") {
        const loadedBrief = briefResult.value;
        setBriefSlot({ root: projectRoot, status: "loaded", value: loadedBrief });
        setBriefGoal(loadedBrief?.goal ?? "");
        setBriefPrinciples(loadedBrief?.principles ?? "");
        setBriefScope(loadedBrief?.scopeSummary ?? "");
        setBriefExclusions(loadedBrief?.exclusions ?? "");
      } else {
        setBriefSlot({
          root: projectRoot,
          status: "error",
          value: null,
          error: formatLoadError(briefResult.reason),
        });
        setBriefGoal("");
        setBriefPrinciples("");
        setBriefScope("");
        setBriefExclusions("");
      }

      if (policyResult.status === "fulfilled" && policyResult.value) {
        const loadedPolicy = policyResult.value;
        const nextLevel = loadedPolicy.redactionLevel || "strict";
        setPolicySlot({ root: projectRoot, status: "loaded", value: loadedPolicy });
        setAllowedEngines(loadedPolicy.allowedEngines);
        setRedactionLevel(nextLevel);
        setAllowProjectDocs(loadedPolicy.allowProjectDocs);
        setAllowAbsolutePaths(nextLevel === "strict" ? false : loadedPolicy.allowAbsolutePaths);
      } else {
        setPolicySlot({
          root: projectRoot,
          status: "error",
          value: null,
          error: policyResult.status === "rejected"
            ? formatLoadError(policyResult.reason)
            : "Sharing policy response was empty.",
        });
        setAllowedEngines([]);
        setRedactionLevel("strict");
        setAllowProjectDocs(false);
        setAllowAbsolutePaths(false);
      }

      if (previewResult.status === "fulfilled") {
        setPreviewSlot({ root: projectRoot, status: "loaded", value: previewResult.value });
      } else {
        setPreviewSlot({
          root: projectRoot,
          status: "error",
          value: null,
          error: formatLoadError(previewResult.reason),
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [engine, entriesKey, pathsKey, projectRoot, refreshNonce, repoKey]);

  const matches = entries.filter(entry =>
    `${entry.text} ${entry.scopePath} ${entry.tags} ${entry.sourceRef ?? entry.sourceSessionId}`
      .toLowerCase()
      .includes(filter.trim().toLowerCase()),
  );

  const confirmedCount = entries.filter(entry =>
    entry.status === "active"
    && entry.originKind !== "model_suggestion"
    && (!entry.verificationStatus || entry.verificationStatus === "verified"),
  ).length;
  const needsReviewCount = entries.filter(entry =>
    entry.status === "active" && entry.verificationStatus === "needs_review",
  ).length;
  const candidateCount = entries.filter(entry =>
    entry.status === "active" && entry.originKind === "model_suggestion",
  ).length;

  function edit(entry?: ProjectMemoryEntry) {
    setEditing(entry?.id);
    setEditingRevision(entry?.revision);
    setKind(entry?.kind ?? "decision");
    const nextSourceKind: ProjectMemorySourceKind = entry?.sourceKind
      ?? (sourceSessionId ? "session" : "manual");
    setSourceKind(nextSourceKind === "session" && !sourceSessionId ? "manual" : nextSourceKind);
    setSourceRef(entry?.sourceKind && entry.sourceKind !== "session" ? (entry.sourceRef ?? "") : "");
    setText(entry?.text ?? "");
    setPath(entry?.scopePath ?? "");
    setTags(entry?.tags ?? "");
  }

  async function change(action: () => Promise<unknown>, successNotice?: string) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await action();
      await onChange();
      setRefreshNonce(current => current + 1);
      if (successNotice) setNotice(successNotice);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  const availableSourceKinds = sourceSessionId
    ? PROJECT_MEMORY_SOURCE_KINDS
    : PROJECT_MEMORY_SOURCE_KINDS.filter(item => item !== "session");

  return <ModalSurface labelledBy={title} onDismiss={() => { if (!busy) onDismiss(); }}>
    <div className="ds-surface agents-task-dialog agents-task-form">
      <h2 id={title}>{t("taskEvidence.memoryTitle")}</h2>
      <p className="agents-task-meta">{t("agentPipeline.memoryNotice")}</p>
      <p className="agents-task-meta">{t("taskEvidence.memoryDescription")}</p>
      <p className="agents-task-meta">
        {t("taskEvidence.memorySummaryCounts", {
          confirmed: confirmedCount,
          needsReview: needsReviewCount,
          candidates: candidateCount,
        })}
      </p>

      <div className="agents-task-actions" role="tablist" aria-label={t("taskEvidence.memoryTitle")}>
        <Button
          size="small"
          type="button"
          role="tab"
          aria-selected={tab === "decisions"}
          variant={tab === "decisions" ? "primary" : "ghost"}
          disabled={busy}
          onClick={() => setTab("decisions")}
        >
          {t("taskEvidence.memoryTabDecisions")}
        </Button>
        <Button
          size="small"
          type="button"
          role="tab"
          aria-selected={tab === "context"}
          variant={tab === "context" ? "primary" : "ghost"}
          disabled={busy}
          onClick={() => setTab("context")}
        >
          {t("taskEvidence.memoryTabContext")}
        </Button>
        <Button
          size="small"
          type="button"
          role="tab"
          aria-selected={tab === "sharing"}
          variant={tab === "sharing" ? "primary" : "ghost"}
          disabled={busy}
          onClick={() => setTab("sharing")}
        >
          {t("taskEvidence.memoryTabSharing")}
        </Button>
      </div>

      {tab === "decisions" && <>
        <label className="agents-task-field">{t("taskEvidence.memorySearch")}
          <input value={filter} data-modal-focus onChange={event => setFilter(event.target.value)} />
        </label>
        {matches.map(entry => {
          const entryOrigin = entry.originKind ?? "user_decision";
          const entryVerification = entry.verificationStatus ?? (entry.sourceAvailable ? "verified" : "missing");
          const entrySourceKind = entry.sourceKind ?? (entry.sourceSessionId ? "session" : "manual");
          const entrySourceRef = entry.sourceRef || entry.sourceSessionId || "manual";
          const canConfirm = entry.status === "active"
            && (entryOrigin === "model_suggestion" || entryVerification === "needs_review");
          return <section key={entry.id} className="agents-task-disclosure">
            <p>{entry.text}</p>
            <p className="agents-task-meta">
              {entry.scopePath || t("taskEvidence.memoryWholeProject")}
              {" · "}{t(`taskEvidence.memoryKind.${entry.kind}`)}
              {" · "}{t(`taskEvidence.memoryStatus.${entry.status}`)}
              {" · "}{t(`taskEvidence.memoryOrigin.${entryOrigin}`)}
              {" · "}{t(`taskEvidence.memoryVerification.${entryVerification}`)}
              {entry.revision ? ` · ${t("taskEvidence.memoryRevision", { revision: entry.revision })}` : ""}
              {memoryApplies(entry, paths) && ` · ${t("taskEvidence.memoryIncluded")}`}
            </p>
            {entry.supersedesId && (
              <p className="agents-task-meta">
                {t("taskEvidence.memorySupersedes", { id: entry.supersedesId })}
              </p>
            )}
            <details>
              <summary>{t(entry.sourceAvailable ? "taskEvidence.memorySource" : "taskEvidence.memorySourceMissing")}</summary>
              <p className="agents-task-meta">
                {t(`taskEvidence.memorySourceKind.${entrySourceKind}`)} · <code>{entrySourceRef}</code>
              </p>
              {entry.sourceDigest && (
                <p className="agents-task-meta">
                  {t("taskEvidence.memorySourceDigest", { digest: entry.sourceDigest.slice(0, 12) })}
                </p>
              )}
              {entry.sourceLocator && (
                <p className="agents-task-meta">
                  {t("taskEvidence.memorySourceLocator", { locator: entry.sourceLocator })}
                </p>
              )}
              {entry.verificationNote && (
                <p className="agents-task-meta">
                  {t("taskEvidence.memoryVerificationNote", { note: entry.verificationNote })}
                </p>
              )}
              {entry.tags && <p>{entry.tags}</p>}
            </details>
            {entry.status === "active" && <div className="agents-task-actions">
              {canConfirm && (
                <Button
                  size="small"
                  type="button"
                  variant="primary"
                  disabled={busy}
                  onClick={() => void change(() => confirmProjectMemory(projectRoot, entry.id, entry.revision))}
                >
                  {t(entryOrigin === "model_suggestion"
                    ? "taskEvidence.memoryPromoteCandidate"
                    : "taskEvidence.memoryReverify")}
                </Button>
              )}
              <Button size="small" type="button" variant="ghost" disabled={busy} onClick={() => edit(entry)}>
                {t("taskEvidence.memoryRevise")}
              </Button>
              <Button
                size="small"
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => void change(() => revokeProjectMemory(projectRoot, entry.id))}
              >
                {t("taskEvidence.memoryRevoke")}
              </Button>
            </div>}
          </section>;
        })}

        <form className="agents-task-form" onSubmit={event => {
          event.preventDefault();
          if (!text.trim()) return;
          void change(async () => {
            await saveProjectMemory({
              projectRoot,
              repoKey,
              sourceSessionId: sourceKind === "session" ? sourceSessionId : undefined,
              sourceKind,
              sourceRef: sourceKind === "session" ? undefined : (sourceRef.trim() || "manual"),
              originKind: "user_decision",
              kind,
              text,
              scopePath: path,
              tags,
              supersedesId: editing,
              expectedRevision: editingRevision,
            });
            edit();
          });
        }}>
          {editing && (
            <div className="agents-task-actions">
              <p className="agents-task-meta">
                {t("taskEvidence.memoryRevisingNotice", { id: editing, revision: editingRevision ?? 1 })}
              </p>
              <Button size="small" type="button" variant="ghost" disabled={busy} onClick={() => edit()}>
                {t("taskEvidence.memoryCancelRevision")}
              </Button>
            </div>
          )}
          <label className="agents-task-field">{t("taskEvidence.memoryKindLabel")}
            <select className="ds-select" value={kind} disabled={busy} onChange={event => setKind(event.target.value as ProjectMemoryKind)}>
              {PROJECT_MEMORY_KINDS.map(value => <option key={value} value={value}>{t(`taskEvidence.memoryKind.${value}`)}</option>)}
            </select>
          </label>
          <label className="agents-task-field">{t("taskEvidence.memorySourceKindLabel")}
            <select className="ds-select" value={sourceKind} disabled={busy} onChange={event => setSourceKind(event.target.value as ProjectMemorySourceKind)}>
              {availableSourceKinds.map(value => <option key={value} value={value}>{t(`taskEvidence.memorySourceKind.${value}`)}</option>)}
            </select>
          </label>
          {sourceKind !== "session" && (
            <label className="agents-task-field">{t("taskEvidence.memorySourceRefLabel")}
              <input
                value={sourceRef}
                maxLength={512}
                placeholder={t("taskEvidence.memorySourceRefPlaceholder")}
                disabled={busy}
                onChange={event => setSourceRef(event.target.value)}
              />
            </label>
          )}
          <label className="agents-task-field">{t("taskEvidence.memoryText")}
            <textarea rows={2} required maxLength={280} disabled={busy} value={text} onChange={event => setText(event.target.value)} />
          </label>
          <label className="agents-task-field">{t("taskEvidence.memoryPath")}
            <input value={path} maxLength={160} disabled={busy} onChange={event => setPath(event.target.value)} />
          </label>
          <label className="agents-task-field">{t("taskEvidence.memoryTags")}
            <input value={tags} maxLength={80} disabled={busy} onChange={event => setTags(event.target.value)} />
          </label>
          <div className="agents-task-actions">
            <Button type="button" variant="ghost" disabled={busy} onClick={onDismiss}>{t("codeReview.cancel")}</Button>
            <Button type="submit" variant="primary" busy={busy} disabled={!text.trim()}>
              {t(editing ? "taskEvidence.memorySaveRevision" : "taskEvidence.memoryConfirm")}
            </Button>
          </div>
        </form>
      </>}

      {tab === "context" && <>
        <form className="agents-task-form" onSubmit={event => {
          event.preventDefault();
          if (!briefReady) return;
          void change(async () => {
            const saved = await saveProjectBrief({
              projectRoot,
              repoKey,
              goal: briefGoal,
              principles: briefPrinciples,
              scopeSummary: briefScope,
              exclusions: briefExclusions,
              expectedRevision: brief?.revision,
            });
            setBriefSlot({ root: projectRoot, status: "loaded", value: saved });
          }, t("projectBrief.saved"));
        }}>
          <h3>{t("projectBrief.title")} {brief ? `· ${t("taskEvidence.memoryRevision", { revision: brief.revision })}` : ""}</h3>
          <p className="agents-task-meta">{t("projectBrief.description")}</p>
          {briefLoadError ? (
            <div className="agents-task-actions">
              <p role="alert" className="agents-task-error">
                {t("projectMemory.loadFailed", { section: t("projectMemory.sectionBrief"), reason: briefLoadError })}
              </p>
              <Button
                size="small"
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setRefreshNonce(current => current + 1)}
              >
                {t("projectMemory.retryLoad")}
              </Button>
            </div>
          ) : briefLoading ? (
            <p className="agents-task-meta">{t("projectMemory.loading")}</p>
          ) : <>
            <label className="agents-task-field">{t("projectBrief.goal")}
              <textarea rows={2} maxLength={2000} disabled={busy || !briefReady} value={briefGoal} onChange={event => setBriefGoal(event.target.value)} />
            </label>
            <label className="agents-task-field">{t("projectBrief.principles")}
              <textarea rows={2} maxLength={2000} disabled={busy || !briefReady} value={briefPrinciples} onChange={event => setBriefPrinciples(event.target.value)} />
            </label>
            <label className="agents-task-field">{t("projectBrief.scopeSummary")}
              <textarea rows={2} maxLength={2000} disabled={busy || !briefReady} value={briefScope} onChange={event => setBriefScope(event.target.value)} />
            </label>
            <label className="agents-task-field">{t("projectBrief.exclusions")}
              <textarea rows={2} maxLength={2000} disabled={busy || !briefReady} value={briefExclusions} onChange={event => setBriefExclusions(event.target.value)} />
            </label>
          </>}
          <div className="agents-task-actions">
            <Button type="button" variant="ghost" disabled={busy} onClick={onDismiss}>{t("codeReview.cancel")}</Button>
            <Button type="submit" variant="primary" busy={busy} disabled={busy || !briefReady}>{t("projectBrief.save")}</Button>
          </div>
        </form>

        <section className="agents-task-disclosure">
          <div className="agents-task-actions">
            <h3>{t("projectContext.previewTitle")}</h3>
            <Button
              size="small"
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => setRefreshNonce(current => current + 1)}
            >
              {t("projectContext.refresh")}
            </Button>
          </div>
          {previewLoadError ? (
            <div className="agents-task-actions">
              <p role="alert" className="agents-task-error">
                {t("projectMemory.loadFailed", { section: t("projectMemory.sectionPreview"), reason: previewLoadError })}
              </p>
              <Button
                size="small"
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setRefreshNonce(current => current + 1)}
              >
                {t("projectMemory.retryLoad")}
              </Button>
            </div>
          ) : previewLoading ? (
            <p className="agents-task-meta">{t("projectMemory.loading")}</p>
          ) : preview ? <>
            <p className="agents-task-meta">
              {t("projectContext.budget", { used: preview.estimatedBytes, limit: preview.budgetBytes })}
            </p>
            <details open>
              <summary>{t("projectContext.includedSources", { count: preview.includedSources.length })}</summary>
              {preview.includedSources.map(src => (
                <p key={`${src.kind}:${src.id}`} className="agents-task-meta">
                  <code>{src.kind}</code> · {src.sourceRef} · {src.scopePath || t("taskEvidence.memoryWholeProject")}
                  {src.locator ? ` · ${src.locator}` : ""}
                </p>
              ))}
            </details>
            <details open={preview.gaps.length > 0}>
              <summary>{t("projectContext.gapsTitle", { count: preview.gaps.length })}</summary>
              {preview.gaps.length === 0
                ? <p className="agents-task-meta">{t("projectContext.noGaps")}</p>
                : preview.gaps.map((gap, index) => (
                  <p key={`${gap.code}-${index}`} className="agents-task-meta" role={gap.severity === "critical" ? "alert" : undefined}>
                    <strong>{t(gap.severity === "critical" ? "projectContext.gapCritical" : "projectContext.gapAdvisory")}</strong>
                    {" · "}<code>{gap.code}</code>
                    {gap.sourceRef ? ` · ${gap.sourceRef}` : ""}: {gap.message}
                  </p>
                ))}
            </details>
          </> : previewReady && (
            <p className="agents-task-meta">{t("projectContext.previewUnavailable")}</p>
          )}
        </section>
      </>}

      {tab === "sharing" && (
        <form className="agents-task-form" onSubmit={event => {
          event.preventDefault();
          if (!policyReady) return;
          const effectiveAbsolutePaths = redactionLevel === "strict" ? false : allowAbsolutePaths;
          void change(async () => {
            const saved = await saveProjectSharingPolicy({
              projectRoot,
              repoKey,
              allowedEngines,
              redactionLevel,
              allowAbsolutePaths: effectiveAbsolutePaths,
              allowProjectDocs,
              expectedRevision: policy?.revision,
            });
            setPolicySlot({ root: projectRoot, status: "loaded", value: saved });
          }, t("sharingPolicy.saved"));
        }}>
          <h3>{t("sharingPolicy.title")} {policy ? `· ${t("taskEvidence.memoryRevision", { revision: policy.revision })}` : ""}</h3>
          <p className="agents-task-meta">{t("sharingPolicy.description")}</p>
          {policyLoadError ? (
            <div className="agents-task-actions">
              <p role="alert" className="agents-task-error">
                {t("projectMemory.loadFailed", { section: t("projectMemory.sectionPolicy"), reason: policyLoadError })}
              </p>
              <Button
                size="small"
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setRefreshNonce(current => current + 1)}
              >
                {t("projectMemory.retryLoad")}
              </Button>
            </div>
          ) : policyLoading ? (
            <p className="agents-task-meta">{t("projectMemory.loading")}</p>
          ) : <>
            {(!policy || policy.revision === 0) ? (
              <p className="agents-task-meta">{t("sharingPolicy.statusUnconfigured")}</p>
            ) : allowedEngines.length === 0 ? (
              <p role="alert" className="agents-task-meta">{t("sharingPolicy.statusAllRevoked")}</p>
            ) : null}
            <fieldset className="agents-task-field">
              <legend>{t("sharingPolicy.allowedEngines")}</legend>
              {SHARING_POLICY_ENGINES.map(item => {
                const checked = allowedEngines.includes(item);
                return <label key={item} className="agents-task-meta">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy || !policyReady}
                    onChange={event => {
                      setAllowedEngines(current =>
                        event.target.checked
                          ? [...current, item]
                          : current.filter(existing => existing !== item),
                      );
                    }}
                  />{" "}{formatEngineLabel(item)}
                </label>;
              })}
            </fieldset>
            <label className="agents-task-field">{t("sharingPolicy.redactionLevel")}
              <select
                className="ds-select"
                value={redactionLevel}
                disabled={busy || !policyReady}
                onChange={event => {
                  const next = event.target.value;
                  setRedactionLevel(next);
                  if (next === "strict") setAllowAbsolutePaths(false);
                }}
              >
                {SHARING_REDACTION_LEVELS.map(level => (
                  <option key={level} value={level}>{t(`sharingPolicy.redaction.${level}`)}</option>
                ))}
              </select>
            </label>
            <label className="agents-task-meta">
              <input type="checkbox" checked={allowProjectDocs} disabled={busy || !policyReady} onChange={event => setAllowProjectDocs(event.target.checked)} />
              {" "}{t("sharingPolicy.allowProjectDocs")}
            </label>
            <label className="agents-task-meta">
              <input
                type="checkbox"
                checked={redactionLevel !== "strict" && allowAbsolutePaths}
                disabled={busy || !policyReady || redactionLevel === "strict"}
                onChange={event => setAllowAbsolutePaths(event.target.checked)}
              />
              {" "}{t("sharingPolicy.allowAbsolutePaths")}
            </label>
            {redactionLevel === "strict" && (
              <p className="agents-task-meta">{t("sharingPolicy.strictPathsDisabled")}</p>
            )}
          </>}
          <div className="agents-task-actions">
            <Button type="button" variant="ghost" disabled={busy} onClick={onDismiss}>{t("codeReview.cancel")}</Button>
            <Button type="submit" variant="primary" busy={busy} disabled={busy || !policyReady}>{t("sharingPolicy.save")}</Button>
          </div>
        </form>
      )}

      {notice && <p role="status" className="agents-task-meta">{notice}</p>}
      {error && <p role="alert" className="agents-task-error">{error}</p>}
      <DialogGrip windowKey="project-memory" />
    </div>
  </ModalSurface>;
}
