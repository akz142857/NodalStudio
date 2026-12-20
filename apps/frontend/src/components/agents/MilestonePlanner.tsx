import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { NATIVE_TOOL_LABELS, type PipelineEngine } from "../../platform/agent-engine-registry";
import type { NativeAgentModelCatalog } from "../../platform/agent-tools";
import type { PipelinePolicy } from "../../platform/agent-pipeline";
import {
  authorizeAgentMilestone,
  buildInitialMilestoneDraft,
  generateMilestoneVersionDrafts,
  parseTaskAcceptanceCriteria,
  runMilestoneIntegration,
  runMilestoneIntegrationReview,
  saveAgentMilestoneDraft,
  updateAgentMilestone,
  type MilestoneCommitPolicy,
  type MilestoneDependencyInput,
  type MilestoneGraph,
  type MilestoneTaskInput,
} from "../../platform/agent-milestones";
import type { PipelineAssignment, PipelineCollaboration } from "../code-view/agents/agent-types";
import { ActionIcon } from "../ActionIcon";
import { DeliveryEvidencePanel } from "./DeliveryEvidencePanel";
import { getCatalogForTool } from "./model-picker/engine-capabilities";
import type { PipelineTeamChoices } from "./PipelineAssignments";
import {
  eligibleEnginesForRole,
  formatCollaborationSummary,
  suggestedAlternatives,
  validateTeamAssignment,
} from "./pipeline-team";
import "./milestone-planner.css";

export interface MilestoneInspectRequest {
  repoKey: string;
  milestoneId: string;
  nonce: number;
}

interface MilestonePlannerProps {
  projectPath: string;
  repoKey: string;
  parentTopic: string;
  goalHint: string;
  feedbackItems?: readonly string[];
  authorizedTurnId?: string | null;
  collaboration?: PipelineCollaboration | null;
  availableEngines?: readonly PipelineEngine[];
  teamChoices?: PipelineTeamChoices;
  defaultLevel?: "L1" | "L2" | "L3" | "L4";
  baseCommit?: string | null;
  policy?: PipelinePolicy;
  milestones: readonly MilestoneGraph[];
  requestedMilestone?: MilestoneInspectRequest | null;
  onConsumeRequestedMilestone?: (nonce: number) => void;
  onChanged?: () => void;
}

interface DraftFormState {
  id: string | null;
  expectedGraphRevision: number;
  versionLabel: string;
  title: string;
  userOutcome: string;
  scope: string;
  exclusions: string;
  predecessorMilestoneId: string;
  keyRisks: string;
  deliveryCriteria: string;
  commitPolicy: MilestoneCommitPolicy;
  requiresHumanExperience: boolean;
  tasks: MilestoneTaskInput[];
  dependencies: MilestoneDependencyInput[];
}

interface PendingAuthorization {
  milestoneId: string;
  versionLabel: string;
  graphRevision: number;
  taskKeys: string[] | null;
  taskCount: number;
  level: "L1" | "L2" | "L3" | "L4";
  budget: number;
  policyRevision: number;
  collaborationJson: string | null;
  teamSummary: string | null;
  teamValid: boolean;
  teamBlockingReason: string | null;
  baseCommit: string | null;
  commitPolicy: MilestoneCommitPolicy;
  declaredNewFiles: string;
  authorizedTurnId: string | null;
}

function assignmentOptionKey(item: PipelineAssignment): string {
  return JSON.stringify([item.engine, item.model]);
}

function parseAuthorizedCollaboration(raw: string | null | undefined): PipelineCollaboration | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "developer" in parsed &&
      "reviewer" in parsed
    ) {
      const candidate = parsed as Partial<PipelineCollaboration>;
      if (candidate.developer?.engine && candidate.reviewer?.engine) {
        return {
          developer: {
            engine: candidate.developer.engine,
            model: candidate.developer.model ?? null,
          },
          reviewer: {
            engine: candidate.reviewer.engine,
            model: candidate.reviewer.model ?? null,
          },
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function resolveDefaultMilestoneTeam(
  explicit: PipelineCollaboration | null | undefined,
  engines: readonly PipelineEngine[],
  catalogs: Partial<Record<PipelineEngine, NativeAgentModelCatalog>>,
): PipelineCollaboration | null {
  if (explicit) {
    const checkEngines =
      engines.length > 0 ? engines : [explicit.developer.engine, explicit.reviewer.engine];
    if (validateTeamAssignment(explicit, checkEngines).ok) {
      return explicit;
    }
  }
  const crossEngine = suggestedAlternatives(engines)[0];
  if (crossEngine && validateTeamAssignment(crossEngine, engines).ok) {
    return crossEngine;
  }
  const developers = eligibleEnginesForRole("developer", engines);
  const reviewers = eligibleEnginesForRole("code_reviewer", engines);
  for (const engine of reviewers) {
    if (!developers.includes(engine)) continue;
    const models = getCatalogForTool(catalogs, engine).models;
    if (models.length >= 2) {
      const candidate: PipelineCollaboration = {
        developer: { engine, model: models[0].id },
        reviewer: { engine, model: models[1].id },
      };
      if (validateTeamAssignment(candidate, engines).ok) {
        return candidate;
      }
    }
  }
  return null;
}

function collectDeclaredNewFiles(graph: MilestoneGraph, taskKeys: readonly string[] | null): string {
  const targetTasks = taskKeys
    ? graph.tasks.filter(task => taskKeys.includes(task.taskKey))
    : graph.tasks;
  return targetTasks
    .map(task => task.scope.trim())
    .filter(Boolean)
    .join(", ");
}

function formFromGraph(graph: MilestoneGraph): DraftFormState {
  return {
    id: graph.milestone.id,
    expectedGraphRevision: graph.milestone.graphRevision,
    versionLabel: graph.milestone.versionLabel,
    title: graph.milestone.title,
    userOutcome: graph.milestone.userOutcome,
    scope: graph.milestone.scope,
    exclusions: graph.milestone.exclusions,
    predecessorMilestoneId: graph.milestone.predecessorMilestoneId ?? "",
    keyRisks: graph.milestone.keyRisks,
    deliveryCriteria: graph.milestone.deliveryCriteria,
    commitPolicy: graph.milestone.commitPolicy,
    requiresHumanExperience: graph.milestone.requiresHumanExperience,
    tasks: graph.tasks.map(task => ({
      taskKey: task.taskKey,
      title: task.title,
      goal: task.goal,
      scope: task.scope,
      exclusions: task.exclusions,
      acceptanceCriteria: parseTaskAcceptanceCriteria(task.acceptanceCriteriaJson),
      required: task.required,
      orderIndex: task.orderIndex,
    })),
    dependencies: graph.dependencies.map(dep => ({
      fromTaskKey: dep.fromTaskKey,
      toTaskKey: dep.toTaskKey,
      kind: dep.kind,
      requiredCondition: dep.requiredCondition,
      repoKey: dep.repoKey,
    })),
  };
}

function nextVersionLabel(existing: readonly MilestoneGraph[]): string {
  const labels = new Set(existing.map(item => item.milestone.versionLabel));
  for (let minor = 1; minor < 100; minor += 1) {
    const candidate = `V1.${minor}`;
    if (!labels.has(candidate)) return candidate;
  }
  return `V1.${existing.length + 1}`;
}

export function MilestonePlanner({
  projectPath,
  repoKey,
  parentTopic,
  goalHint,
  feedbackItems,
  authorizedTurnId,
  collaboration,
  availableEngines,
  teamChoices,
  defaultLevel,
  baseCommit,
  policy,
  milestones,
  requestedMilestone,
  onConsumeRequestedMilestone,
  onChanged,
}: MilestonePlannerProps) {
  const { t, locale } = useI18n();
  const plannerRef = useRef<HTMLElement>(null);
  const initialRequestedTarget =
    requestedMilestone &&
    requestedMilestone.repoKey === repoKey &&
    milestones.some(
      item =>
        item.milestone.id === requestedMilestone.milestoneId &&
        item.milestone.repoKey === repoKey,
    )
      ? requestedMilestone.milestoneId
      : null;
  const [trackedRepoKey, setTrackedRepoKey] = useState(repoKey);
  const [handledRequestKey, setHandledRequestKey] = useState<string | null>(null);
  const [scrollTargetNonce, setScrollTargetNonce] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialRequestedTarget ?? milestones[0]?.milestone.id ?? null,
  );
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<DraftFormState | null>(null);
  const [pendingSwitchTarget, setPendingSwitchTarget] = useState<{
    id: string;
    versionLabel: string;
  } | null>(null);
  const [authLevel, setAuthLevel] = useState<"L1" | "L2" | "L3" | "L4">(defaultLevel ?? "L2");
  const [authBudget, setAuthBudget] = useState(2);
  const [customTeam, setCustomTeam] = useState<PipelineCollaboration | null>(null);
  const [pendingAuth, setPendingAuth] = useState<PendingAuthorization | null>(null);
  const [experienceNote, setExperienceNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [depFrom, setDepFrom] = useState("");
  const [depTo, setDepTo] = useState("");
  const [depKind, setDepKind] = useState<"artifact_ready" | "evidence_ready">("artifact_ready");

  if (trackedRepoKey !== repoKey) {
    setTrackedRepoKey(repoKey);
    setHandledRequestKey(null);
    setScrollTargetNonce(null);
    setSelectedId(initialRequestedTarget ?? milestones[0]?.milestone.id ?? null);
    setEditing(false);
    setForm(null);
    setPendingSwitchTarget(null);
    setPendingAuth(null);
    setCustomTeam(null);
    setError(null);
    setNotice(null);
  }

  const activeRequestKey =
    requestedMilestone && requestedMilestone.repoKey === repoKey
      ? `${requestedMilestone.repoKey}:${requestedMilestone.milestoneId}:${requestedMilestone.nonce}`
      : null;

  if (activeRequestKey && requestedMilestone && handledRequestKey !== activeRequestKey) {
    setHandledRequestKey(activeRequestKey);
    const target = milestones.find(
      item =>
        item.milestone.id === requestedMilestone.milestoneId &&
        item.milestone.repoKey === repoKey,
    );
    if (!target) {
      setNotice(t("leadUx.milestone.targetMissing"));
    } else if (editing && form) {
      setPendingSwitchTarget({
        id: target.milestone.id,
        versionLabel: target.milestone.versionLabel,
      });
      setNotice(t("leadUx.milestone.unsavedFormGuard", { version: target.milestone.versionLabel }));
      setScrollTargetNonce(requestedMilestone.nonce);
    } else {
      setSelectedId(target.milestone.id);
      setPendingSwitchTarget(null);
      setPendingAuth(null);
      setCustomTeam(null);
      setError(null);
      setNotice(null);
      setScrollTargetNonce(requestedMilestone.nonce);
    }
  }

  useEffect(() => {
    if (!requestedMilestone || requestedMilestone.repoKey !== repoKey) return;
    onConsumeRequestedMilestone?.(requestedMilestone.nonce);
  }, [onConsumeRequestedMilestone, repoKey, requestedMilestone]);

  useEffect(() => {
    if (scrollTargetNonce === null) return;
    plannerRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [scrollTargetNonce]);

  const engines = useMemo(
    () => teamChoices?.engines ?? availableEngines ?? [],
    [teamChoices?.engines, availableEngines],
  );
  const catalogs = useMemo(() => teamChoices?.catalogs ?? {}, [teamChoices?.catalogs]);
  const loadCatalog = teamChoices?.load;
  useEffect(() => {
    if (!loadCatalog) return;
    for (const engine of engines) {
      loadCatalog(engine);
    }
  }, [engines, loadCatalog]);

  const activeGraph = useMemo(
    () => milestones.find(item => item.milestone.id === selectedId) ?? milestones[0] ?? null,
    [milestones, selectedId],
  );

  const activePendingAuth =
    pendingAuth && activeGraph && pendingAuth.milestoneId === activeGraph.milestone.id
      ? pendingAuth
      : null;

  const lockedAuthorizedTeam = useMemo(
    () =>
      activeGraph?.milestone.authorizedRevision != null
        ? parseAuthorizedCollaboration(activeGraph.milestone.authorizedCollaborationJson)
        : null,
    [activeGraph],
  );

  const defaultResolvedTeam = useMemo(
    () => resolveDefaultMilestoneTeam(collaboration, engines, catalogs),
    [collaboration, engines, catalogs],
  );

  const isMilestoneAuthorized = activeGraph?.milestone.authorizedRevision != null;
  const effectiveTeam: PipelineCollaboration | null = isMilestoneAuthorized
    ? lockedAuthorizedTeam
    : (customTeam ?? defaultResolvedTeam);

  const teamValidation = useMemo(() => {
    if (!effectiveTeam) {
      return {
        valid: false,
        reason: t("milestone.team.unavailableReason"),
      };
    }
    const validationEngines =
      engines.length > 0 ? engines : [effectiveTeam.developer.engine, effectiveTeam.reviewer.engine];
    const check = validateTeamAssignment(effectiveTeam, validationEngines);
    if (check.ok) {
      return { valid: true, reason: null };
    }
    let detail: string;
    if (check.reason === "reviewer_unsupported" && check.invalidEngine) {
      const alternatives = check.alternatives.map(formatCollaborationSummary).join(" / ");
      detail = t("agentPipeline.pair.invalidReviewer", {
        engine: NATIVE_TOOL_LABELS[check.invalidEngine],
        alternatives: alternatives || t("agentPipeline.pair.chooseOther"),
      });
    } else if (check.reason === "same_engine_same_model") {
      detail = t("agentPipeline.pair.distinct");
    } else {
      detail = t("agentPipeline.pair.unavailable");
    }
    return {
      valid: false,
      reason: t("milestone.team.invalidPair", { reason: detail }),
    };
  }, [effectiveTeam, engines, t]);

  const effectiveTeamSummary = useMemo(
    () => (effectiveTeam ? formatCollaborationSummary(effectiveTeam) : null),
    [effectiveTeam],
  );

  const effectiveTeamJson = useMemo(() => {
    if (isMilestoneAuthorized) {
      return activeGraph?.milestone.authorizedCollaborationJson ?? null;
    }
    return effectiveTeam ? JSON.stringify(effectiveTeam) : null;
  }, [isMilestoneAuthorized, activeGraph, effectiveTeam]);

  const developerEngines = useMemo(() => eligibleEnginesForRole("developer", engines), [engines]);
  const reviewerEngines = useMemo(() => eligibleEnginesForRole("code_reviewer", engines), [engines]);

  function startNewVersionDraft() {
    const label = nextVersionLabel(milestones);
    const acceptedPredecessor = milestones.find(item => item.summary.status === "accepted");
    const draft = buildInitialMilestoneDraft({
      repoKey,
      parentTopic: parentTopic || "milestone-root",
      versionLabel: label,
      goalText: goalHint,
      feedbackItems,
      baseCommit,
      predecessorMilestoneId: acceptedPredecessor?.milestone.id ?? null,
      locale,
    });
    setForm({
      id: null,
      expectedGraphRevision: 0,
      versionLabel: draft.versionLabel,
      title: draft.title,
      userOutcome: draft.userOutcome,
      scope: draft.scope,
      exclusions: draft.exclusions,
      predecessorMilestoneId: draft.predecessorMilestoneId ?? "",
      keyRisks: draft.keyRisks,
      deliveryCriteria: draft.deliveryCriteria,
      commitPolicy: draft.commitPolicy,
      requiresHumanExperience: draft.requiresHumanExperience,
      tasks: draft.tasks,
      dependencies: draft.dependencies,
    });
    setEditing(true);
    setPendingAuth(null);
    setError(null);
    setNotice(null);
  }

  async function handleGenerateRoadmap() {
    setBusy(true);
    setError(null);
    setNotice(null);
    setPendingAuth(null);
    try {
      const acceptedPredecessor = milestones.find(item => item.summary.status === "accepted");
      const drafts = generateMilestoneVersionDrafts({
        repoKey,
        parentTopic: parentTopic || "milestone-root",
        goalText: goalHint,
        feedbackItems,
        baseCommit,
        existingLabels: milestones.map(m => m.milestone.versionLabel),
        acceptedPredecessorId: acceptedPredecessor?.milestone.id ?? null,
        locale,
        versionCount: 2,
      });
      let firstSavedId: string | null = null;
      for (const draft of drafts) {
        const saved = await saveAgentMilestoneDraft(projectPath, repoKey, draft);
        if (!firstSavedId) firstSavedId = saved.milestone.id;
      }
      if (firstSavedId) setSelectedId(firstSavedId);
      setEditing(false);
      setForm(null);
      setNotice(t("milestone.roadmapGenerated", { count: drafts.length }));
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function startEditActive() {
    if (!activeGraph || activeGraph.milestone.authorizedRevision != null) return;
    setForm(formFromGraph(activeGraph));
    setEditing(true);
    setPendingAuth(null);
    setError(null);
    setNotice(null);
  }

  function startCloneToNewDraft() {
    if (!activeGraph) return;
    const base = formFromGraph(activeGraph);
    const label = nextVersionLabel(milestones);
    setForm({
      ...base,
      id: null,
      expectedGraphRevision: 0,
      versionLabel: label,
      predecessorMilestoneId:
        activeGraph.summary.status === "accepted" ? activeGraph.milestone.id : base.predecessorMilestoneId,
    });
    setEditing(true);
    setPendingAuth(null);
    setError(null);
    setNotice(null);
  }

  async function handleSaveDraft() {
    if (!form) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await saveAgentMilestoneDraft(projectPath, repoKey, {
        id: form.id,
        repoKey,
        parentTopic: parentTopic || activeGraph?.milestone.parentTopic || "milestone-root",
        versionLabel: form.versionLabel,
        title: form.title,
        userOutcome: form.userOutcome,
        scope: form.scope,
        exclusions: form.exclusions,
        predecessorMilestoneId: form.predecessorMilestoneId || null,
        keyRisks: form.keyRisks,
        deliveryCriteria: form.deliveryCriteria,
        baseCommit: baseCommit ?? activeGraph?.milestone.baseCommit ?? null,
        commitPolicy: form.commitPolicy,
        requiresHumanExperience: form.requiresHumanExperience,
        expectedGraphRevision: form.expectedGraphRevision,
        tasks: form.tasks,
        dependencies: form.dependencies,
      });
      setSelectedId(saved.milestone.id);
      setEditing(false);
      setForm(null);
      setNotice(t("milestone.saved", { version: saved.milestone.versionLabel }));
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function requestAuthorization(taskKeys?: string[]) {
    if (!activeGraph) return;
    if (taskKeys && taskKeys.length === 0) return;
    const normalizedKeys = taskKeys ? [...taskKeys] : null;
    const effectiveLevel =
      activeGraph.milestone.authorizedRevision != null &&
      (activeGraph.milestone.authorizedLevel === "L1" ||
        activeGraph.milestone.authorizedLevel === "L2" ||
        activeGraph.milestone.authorizedLevel === "L3" ||
        activeGraph.milestone.authorizedLevel === "L4")
        ? activeGraph.milestone.authorizedLevel
        : authLevel;
    const effectiveBudget =
      activeGraph.milestone.authorizedRevision != null && activeGraph.milestone.authorizedBudget != null
        ? activeGraph.milestone.authorizedBudget
        : authBudget;
    const effectivePolicyRev =
      activeGraph.milestone.authorizedRevision != null &&
      activeGraph.milestone.authorizedPolicyRevision != null
        ? activeGraph.milestone.authorizedPolicyRevision
        : (policy?.revision ?? 0);
    const effectiveCollabJson = effectiveTeamJson;
    const effectiveBase =
      activeGraph.milestone.authorizedRevision != null
        ? activeGraph.milestone.baseCommit
        : (baseCommit ?? activeGraph.milestone.baseCommit ?? null);
    setPendingAuth({
      milestoneId: activeGraph.milestone.id,
      versionLabel: activeGraph.milestone.versionLabel,
      graphRevision: activeGraph.milestone.graphRevision,
      taskKeys: normalizedKeys,
      taskCount: normalizedKeys ? normalizedKeys.length : activeGraph.tasks.length,
      level: effectiveLevel,
      budget: effectiveBudget,
      policyRevision: effectivePolicyRev,
      collaborationJson: effectiveCollabJson,
      teamSummary: effectiveTeamSummary,
      teamValid: teamValidation.valid && Boolean(effectiveCollabJson),
      teamBlockingReason: teamValidation.reason,
      baseCommit: effectiveBase,
      commitPolicy: activeGraph.milestone.commitPolicy,
      declaredNewFiles: collectDeclaredNewFiles(activeGraph, normalizedKeys),
      authorizedTurnId: authorizedTurnId ?? null,
    });
    setError(null);
    setNotice(null);
  }

  const pendingAuthDrifted = useMemo(() => {
    if (!activePendingAuth || !activeGraph) return false;
    const currentCollabJson = effectiveTeamJson;
    const currentBase =
      activeGraph.milestone.authorizedRevision != null
        ? activeGraph.milestone.baseCommit
        : (baseCommit ?? activeGraph.milestone.baseCommit ?? null);
    const currentLevel =
      activeGraph.milestone.authorizedRevision != null && activeGraph.milestone.authorizedLevel
        ? activeGraph.milestone.authorizedLevel
        : authLevel;
    const currentBudget =
      activeGraph.milestone.authorizedRevision != null && activeGraph.milestone.authorizedBudget != null
        ? activeGraph.milestone.authorizedBudget
        : authBudget;
    const currentPolicyRev =
      activeGraph.milestone.authorizedRevision != null &&
      activeGraph.milestone.authorizedPolicyRevision != null
        ? activeGraph.milestone.authorizedPolicyRevision
        : (policy?.revision ?? 0);
    const currentDeclared = collectDeclaredNewFiles(activeGraph, activePendingAuth.taskKeys);
    return (
      activeGraph.milestone.graphRevision !== activePendingAuth.graphRevision ||
      activeGraph.milestone.commitPolicy !== activePendingAuth.commitPolicy ||
      currentLevel !== activePendingAuth.level ||
      currentBudget !== activePendingAuth.budget ||
      currentPolicyRev !== activePendingAuth.policyRevision ||
      currentCollabJson !== activePendingAuth.collaborationJson ||
      teamValidation.valid !== activePendingAuth.teamValid ||
      currentBase !== activePendingAuth.baseCommit ||
      currentDeclared !== activePendingAuth.declaredNewFiles ||
      (authorizedTurnId ?? null) !== activePendingAuth.authorizedTurnId
    );
  }, [
    activePendingAuth,
    activeGraph,
    effectiveTeamJson,
    teamValidation.valid,
    baseCommit,
    authLevel,
    authBudget,
    policy?.revision,
    authorizedTurnId,
  ]);

  async function confirmAuthorization() {
    if (
      !activeGraph ||
      !activePendingAuth ||
      pendingAuthDrifted ||
      !activePendingAuth.teamValid ||
      !activePendingAuth.collaborationJson
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const resp = await authorizeAgentMilestone(projectPath, repoKey, {
        repoKey,
        milestoneId: activePendingAuth.milestoneId,
        expectedGraphRevision: activePendingAuth.graphRevision,
        authorizedTurnId: activePendingAuth.authorizedTurnId,
        level: activePendingAuth.level,
        policyRevision: activePendingAuth.policyRevision,
        budget: activePendingAuth.budget,
        collaborationJson: activePendingAuth.collaborationJson,
        baseCommit: activePendingAuth.baseCommit,
        commitPolicy: activePendingAuth.commitPolicy,
        crossEngineRecovery: false,
        onlineDependencies: false,
        taskKeys: activePendingAuth.taskKeys,
      });
      setPendingAuth(null);
      setNotice(
        t("milestone.authorized", {
          version: resp.graph.milestone.versionLabel,
          count: resp.authorizedTasks.length,
        }),
      );
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleAction(
    kind:
      | "pause"
      | "resume"
      | "cancel"
      | "freeze"
      | "integrate"
      | "independent_review"
      | "accept_experience"
      | "request_changes",
  ) {
    if (!activeGraph) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const id = activeGraph.milestone.id;
      if (kind === "integrate") {
        const outcome = await runMilestoneIntegration(projectPath, repoKey, id);
        setNotice(
          t("milestone.integrationDone", {
            status: t(`milestone.status.${outcome.graph.summary.status}`),
          }),
        );
      } else if (kind === "independent_review") {
        const reviewed = await runMilestoneIntegrationReview(projectPath, repoKey, id);
        setNotice(
          t("milestone.reviewDone", {
            verdict: reviewed.latestIntegration?.reviewVerdict ?? reviewed.summary.qualityVerdict,
          }),
        );
      } else if (kind === "accept_experience") {
        const integ = activeGraph.latestIntegration;
        const authRev = activeGraph.milestone.authorizedRevision;
        if (!integ || authRev == null) return;
        await updateAgentMilestone(projectPath, repoKey, {
          kind: "record_human_experience",
          milestoneId: id,
          status: "accepted",
          note: experienceNote.trim(),
          integrationId: integ.id,
          buildId: integ.buildId,
          candidateDigest: integ.candidateDigest,
          milestoneRevision: authRev,
        });
        setExperienceNote("");
        setNotice(t("milestone.experienceAccepted"));
      } else if (kind === "request_changes") {
        const integ = activeGraph.latestIntegration;
        const authRev = activeGraph.milestone.authorizedRevision;
        if (!integ || authRev == null) return;
        await updateAgentMilestone(projectPath, repoKey, {
          kind: "record_human_experience",
          milestoneId: id,
          status: "changes_requested",
          note: experienceNote.trim() || null,
          integrationId: integ.id,
          buildId: integ.buildId,
          candidateDigest: integ.candidateDigest,
          milestoneRevision: authRev,
        });
        setExperienceNote("");
        setNotice(t("milestone.experienceChangesRequested"));
      } else {
        await updateAgentMilestone(projectPath, repoKey, { kind, milestoneId: id });
        setNotice(t("milestone.updated"));
      }
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function addTaskRow() {
    if (!form) return;
    const nextIdx = form.tasks.length + 1;
    const key = `T${nextIdx}`;
    setForm({
      ...form,
      tasks: [
        ...form.tasks,
        {
          taskKey: key,
          title: `Task ${nextIdx}`,
          goal: "",
          scope: "",
          exclusions: "",
          acceptanceCriteria: [{ id: `AC-0${nextIdx}`, text: "" }],
          required: true,
          orderIndex: nextIdx,
        },
      ],
    });
  }

  function addDependencyEdge() {
    if (!form || !depFrom || !depTo || depFrom === depTo) return;
    if (form.dependencies.some(d => d.fromTaskKey === depFrom && d.toTaskKey === depTo)) return;
    setForm({
      ...form,
      dependencies: [
        ...form.dependencies,
        {
          fromTaskKey: depFrom,
          toTaskKey: depTo,
          kind: depKind,
          requiredCondition: `${depFrom} verified`,
          repoKey,
        },
      ],
    });
  }

  const canRunIndependentReview =
    activeGraph?.milestone.authorizedRevision != null &&
    !activeGraph.milestone.paused &&
    !activeGraph.milestone.cancelled &&
    !activeGraph.milestone.frozen &&
    activeGraph.latestIntegration?.status === "reviewing" &&
    activeGraph.latestIntegration.testStatus === "passed";

  const trimmedExperienceNote = experienceNote.trim();
  const canAcceptExperience =
    trimmedExperienceNote.length >= 8 &&
    activeGraph?.latestIntegration != null &&
    activeGraph.milestone.authorizedRevision != null;

  return (
    <section
      ref={plannerRef}
      className="milestone-planner"
      aria-label={t("milestone.title")}
      data-milestone-id={activeGraph?.milestone.id}
    >
      <div className="milestone-planner-bar">
        <div className="milestone-version-tabs" role="group" aria-label={t("milestone.versions")}>
          <strong>{t("milestone.title")}</strong>
          {milestones.map(item => (
            <button
              key={item.milestone.id}
              type="button"
              className="milestone-version-tab"
              aria-label={`${item.milestone.versionLabel} ${t(`milestone.status.${item.summary.status}`)}`}
              aria-pressed={!editing && activeGraph?.milestone.id === item.milestone.id}
              onClick={() => {
                if (editing && form) {
                  setPendingSwitchTarget({
                    id: item.milestone.id,
                    versionLabel: item.milestone.versionLabel,
                  });
                  setNotice(
                    t("leadUx.milestone.unsavedFormGuard", {
                      version: item.milestone.versionLabel,
                    }),
                  );
                  return;
                }
                setSelectedId(item.milestone.id);
                setPendingSwitchTarget(null);
                setEditing(false);
                setPendingAuth(null);
                setCustomTeam(null);
                setError(null);
                setNotice(null);
              }}
            >
              <span>{item.milestone.versionLabel}</span>
              <span className="milestone-badge" data-status={item.summary.status}>
                {t(`milestone.status.${item.summary.status}`)}
              </span>
            </button>
          ))}
        </div>
        <div className="milestone-actions">
          <Button
            size="small"
            variant="ghost"
            disabled={busy}
            onClick={() => void handleGenerateRoadmap()}
          >
            <ActionIcon name="add" />
            {t("milestone.planMultiVersion")}
          </Button>
          <Button size="small" variant="ghost" disabled={busy} onClick={startNewVersionDraft}>
            {t("milestone.newVersion")}
          </Button>
          {activeGraph && !editing && !activeGraph.milestone.cancelled && !activeGraph.milestone.frozen && (
            activeGraph.milestone.authorizedRevision == null ? (
              <Button size="small" variant="ghost" disabled={busy} onClick={startEditActive}>
                {t("milestone.editDraft")}
              </Button>
            ) : (
              <Button size="small" variant="ghost" disabled={busy} onClick={startCloneToNewDraft}>
                {t("milestone.cloneToNewDraft")}
              </Button>
            )
          )}
        </div>
      </div>

      {error && (
        <p role="alert" className="agents-task-error">
          {error}
        </p>
      )}
      {notice && (
        <div role="status" className="milestone-actions">
          <span>{notice}</span>
          {editing && pendingSwitchTarget && (
            <>
              <Button
                size="small"
                variant="secondary"
                onClick={() => {
                  setSelectedId(pendingSwitchTarget.id);
                  setEditing(false);
                  setForm(null);
                  setPendingSwitchTarget(null);
                  setPendingAuth(null);
                  setCustomTeam(null);
                  setError(null);
                  setNotice(null);
                }}
              >
                {t("leadUx.milestone.discardAndSwitch", {
                  version: pendingSwitchTarget.versionLabel,
                })}
              </Button>
              <Button
                size="small"
                variant="ghost"
                onClick={() => {
                  setPendingSwitchTarget(null);
                  setNotice(null);
                }}
              >
                {t("leadUx.milestone.keepEditing")}
              </Button>
            </>
          )}
        </div>
      )}

      {!editing && !activeGraph && <small>{t("milestone.emptyHint")}</small>}

      {editing && form && (
        <div className="milestone-task-list">
          <div className="milestone-form-grid">
            <label className="milestone-field">
              <span>{t("milestone.field.version")}</span>
              <input
                value={form.versionLabel}
                onChange={e => setForm({ ...form, versionLabel: e.target.value })}
              />
            </label>
            <label className="milestone-field">
              <span>{t("milestone.field.title")}</span>
              <input
                value={form.title}
                onChange={e => setForm({ ...form, title: e.target.value })}
              />
            </label>
            <label className="milestone-field">
              <span>{t("milestone.field.commitPolicy")}</span>
              <select
                value={form.commitPolicy}
                onChange={e =>
                  setForm({ ...form, commitPolicy: e.target.value as MilestoneCommitPolicy })
                }
              >
                <option value="no_commit">{t("milestone.commitPolicy.no_commit")}</option>
                <option value="allow_commit">{t("milestone.commitPolicy.allow_commit")}</option>
              </select>
            </label>
            <label className="milestone-field">
              <span>{t("milestone.field.predecessor")}</span>
              <select
                value={form.predecessorMilestoneId}
                onChange={e => setForm({ ...form, predecessorMilestoneId: e.target.value })}
              >
                <option value="">{t("milestone.predecessorNone")}</option>
                {milestones
                  .filter(m => m.milestone.id !== form.id)
                  .map(m => (
                    <option key={m.milestone.id} value={m.milestone.id}>
                      {m.milestone.versionLabel} ({t(`milestone.status.${m.summary.status}`)})
                    </option>
                  ))}
              </select>
            </label>
          </div>
          <div className="milestone-form-grid">
            <label className="milestone-field">
              <span>{t("milestone.field.outcome")}</span>
              <textarea
                rows={2}
                value={form.userOutcome}
                onChange={e => setForm({ ...form, userOutcome: e.target.value })}
              />
            </label>
            <label className="milestone-field">
              <span>{t("milestone.field.scope")}</span>
              <textarea
                rows={2}
                value={form.scope}
                onChange={e => setForm({ ...form, scope: e.target.value })}
              />
            </label>
            <label className="milestone-field">
              <span>{t("milestone.field.exclusions")}</span>
              <textarea
                rows={2}
                value={form.exclusions}
                onChange={e => setForm({ ...form, exclusions: e.target.value })}
              />
            </label>
            <label className="milestone-field">
              <span>{t("milestone.field.deliveryCriteria")}</span>
              <textarea
                rows={2}
                value={form.deliveryCriteria}
                onChange={e => setForm({ ...form, deliveryCriteria: e.target.value })}
              />
            </label>
          </div>

          <div className="milestone-task-list">
            <div className="milestone-task-row-head">
              <strong>{t("milestone.tasksHeading")}</strong>
              <Button size="small" variant="ghost" onClick={addTaskRow}>
                <ActionIcon name="add" />
                {t("milestone.addTask")}
              </Button>
            </div>
            {form.tasks.map((task, idx) => (
              <div key={`${task.taskKey}-${idx}`} className="milestone-task-row">
                <div className="milestone-form-grid">
                  <label className="milestone-field">
                    <span>{t("milestone.field.taskKey")}</span>
                    <input
                      value={task.taskKey}
                      onChange={e => {
                        const tasks = [...form.tasks];
                        tasks[idx] = { ...task, taskKey: e.target.value };
                        setForm({ ...form, tasks });
                      }}
                    />
                  </label>
                  <label className="milestone-field">
                    <span>{t("milestone.field.taskTitle")}</span>
                    <input
                      value={task.title}
                      onChange={e => {
                        const tasks = [...form.tasks];
                        tasks[idx] = { ...task, title: e.target.value };
                        setForm({ ...form, tasks });
                      }}
                    />
                  </label>
                  <label className="milestone-field">
                    <span>{t("milestone.field.taskGoal")}</span>
                    <input
                      value={task.goal}
                      onChange={e => {
                        const tasks = [...form.tasks];
                        tasks[idx] = { ...task, goal: e.target.value };
                        setForm({ ...form, tasks });
                      }}
                    />
                  </label>
                  <label className="milestone-field">
                    <span>{t("milestone.field.taskAllowedNewFiles")}</span>
                    <input
                      value={task.scope}
                      placeholder={t("milestone.field.taskAllowedNewFilesPlaceholder")}
                      onChange={e => {
                        const tasks = [...form.tasks];
                        tasks[idx] = { ...task, scope: e.target.value };
                        setForm({ ...form, tasks });
                      }}
                    />
                  </label>
                  <label className="milestone-field">
                    <span>{t("milestone.field.acceptance")}</span>
                    <input
                      value={task.acceptanceCriteria.map(ac => `${ac.id}: ${ac.text}`).join("; ")}
                      onChange={e => {
                        const parts = e.target.value
                          .split(";")
                          .map(part => part.trim())
                          .filter(Boolean)
                          .map((part, acIdx) => {
                            const match = /^([A-Za-z]+-\d+)\s*:\s*(.*)$/.exec(part);
                            return match
                              ? { id: match[1], text: match[2] }
                              : { id: `AC-0${acIdx + 1}`, text: part };
                          });
                        const tasks = [...form.tasks];
                        tasks[idx] = { ...task, acceptanceCriteria: parts };
                        setForm({ ...form, tasks });
                      }}
                    />
                  </label>
                </div>
                <div className="milestone-task-row-head">
                  <label>
                    <input
                      type="checkbox"
                      checked={task.required}
                      onChange={e => {
                        const tasks = [...form.tasks];
                        tasks[idx] = { ...task, required: e.target.checked };
                        setForm({ ...form, tasks });
                      }}
                    />{" "}
                    {t("milestone.field.required")}
                  </label>
                  {form.tasks.length > 1 && (
                    <Button
                      size="small"
                      variant="ghost"
                      onClick={() =>
                        setForm({
                          ...form,
                          tasks: form.tasks.filter((_, i) => i !== idx),
                          dependencies: form.dependencies.filter(
                            d => d.fromTaskKey !== task.taskKey && d.toTaskKey !== task.taskKey,
                          ),
                        })
                      }
                    >
                      {t("milestone.removeTask")}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="milestone-dep-list">
            <strong>{t("milestone.dependenciesHeading")}</strong>
            {form.dependencies.map(dep => (
              <span key={`${dep.fromTaskKey}->${dep.toTaskKey}`} className="milestone-badge">
                {dep.fromTaskKey} → {dep.toTaskKey} ({dep.kind}){" "}
                <button
                  type="button"
                  onClick={() =>
                    setForm({
                      ...form,
                      dependencies: form.dependencies.filter(
                        item =>
                          !(
                            item.fromTaskKey === dep.fromTaskKey &&
                            item.toTaskKey === dep.toTaskKey
                          ),
                      ),
                    })
                  }
                >
                  ×
                </button>
              </span>
            ))}
            <select value={depFrom} onChange={e => setDepFrom(e.target.value)} aria-label={t("milestone.depFrom")}>
              <option value="">{t("milestone.depFrom")}</option>
              {form.tasks.map(task => (
                <option key={task.taskKey} value={task.taskKey}>
                  {task.taskKey}
                </option>
              ))}
            </select>
            <span>→</span>
            <select value={depTo} onChange={e => setDepTo(e.target.value)} aria-label={t("milestone.depTo")}>
              <option value="">{t("milestone.depTo")}</option>
              {form.tasks.map(task => (
                <option key={task.taskKey} value={task.taskKey}>
                  {task.taskKey}
                </option>
              ))}
            </select>
            <select
              value={depKind}
              onChange={e => setDepKind(e.target.value as "artifact_ready" | "evidence_ready")}
              aria-label={t("milestone.depKind")}
            >
              <option value="artifact_ready">{t("milestone.depKind.artifact_ready")}</option>
              <option value="evidence_ready">{t("milestone.depKind.evidence_ready")}</option>
            </select>
            <Button size="small" variant="ghost" onClick={addDependencyEdge}>
              {t("milestone.addDependency")}
            </Button>
          </div>

          <div className="milestone-actions">
            <Button size="small" variant="primary" disabled={busy} onClick={() => void handleSaveDraft()}>
              {t("milestone.saveDraft")}
            </Button>
            <Button
              size="small"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setForm(null);
              }}
            >
              {t("lead.confirmCard.cancel")}
            </Button>
          </div>
        </div>
      )}

      {!editing && activeGraph && (
        <>
          <div className="milestone-summary-strip">
            <strong>
              {activeGraph.milestone.versionLabel} · {activeGraph.milestone.title}
            </strong>
            <span className="milestone-badge" data-status={activeGraph.summary.status}>
              {t(`milestone.status.${activeGraph.summary.status}`)}
            </span>
            <span>
              {t("milestone.requiredProgress", {
                done: activeGraph.summary.requiredCompleted,
                total: activeGraph.summary.requiredTotal,
              })}
            </span>
            <span>
              {t("milestone.qualityVerdictLabel", {
                verdict: t(`milestone.quality.${activeGraph.summary.qualityVerdict}`),
              })}
            </span>
            <span>
              {t("milestone.commitPolicyLabel", {
                policy: t(`milestone.commitPolicy.${activeGraph.milestone.commitPolicy}`),
              })}
            </span>
            <span>
              {t("milestone.nextActionLabel", { action: activeGraph.summary.nextAction })}
            </span>
          </div>

          {activeGraph.summary.blockers.length > 0 && (
            <div className="milestone-blockers" role="alert">
              <strong>{t("milestone.blockersHeading")}</strong>
              {activeGraph.summary.blockers.map((blocker, idx) => (
                <div key={`${blocker.code}-${idx}`} className="milestone-blocker-item">
                  <span>
                    {blocker.taskKey ? `[${blocker.taskKey}] ` : ""}
                    {blocker.reason}
                  </span>
                  {blocker.conflictPaths.length > 0 && (
                    <small>
                      {t("milestone.conflictPaths", { paths: blocker.conflictPaths.join(", ") })}
                    </small>
                  )}
                  <small>{t("milestone.nextActionLabel", { action: blocker.nextStep })}</small>
                </div>
              ))}
            </div>
          )}

          {activePendingAuth && (
            <section
              className="milestone-confirm-card"
              aria-label={t("milestone.confirmAuth.title")}
            >
              <strong>{t("milestone.confirmAuth.title")}</strong>
              <div className="milestone-confirm-meta">
                <span>
                  {t("milestone.confirmAuth.scope", {
                    version: activePendingAuth.versionLabel,
                    revision: activePendingAuth.graphRevision,
                    tasks: activePendingAuth.taskCount,
                    policy: activePendingAuth.policyRevision,
                  })}
                </span>
                {activePendingAuth.teamSummary && activePendingAuth.teamValid ? (
                  <span>
                    {t("milestone.confirmAuth.team", { team: activePendingAuth.teamSummary })}
                  </span>
                ) : (
                  <span role="alert" className="agents-task-error">
                    {activePendingAuth.teamBlockingReason ?? t("milestone.team.unavailableReason")}
                  </span>
                )}
                <span>
                  {t("milestone.confirmAuth.controls", {
                    level: activePendingAuth.level,
                    budget: activePendingAuth.budget,
                    policy: t(`milestone.commitPolicy.${activePendingAuth.commitPolicy}`),
                  })}
                </span>
                {activePendingAuth.baseCommit && (
                  <span>
                    {t("milestone.confirmAuth.baseline", {
                      head: activePendingAuth.baseCommit.slice(0, 12),
                    })}
                  </span>
                )}
                <span>
                  {activePendingAuth.declaredNewFiles
                    ? t("milestone.confirmAuth.allowedNewFiles", {
                        files: activePendingAuth.declaredNewFiles,
                      })
                    : t("milestone.confirmAuth.allowedNewFilesNone")}
                </span>
              </div>
              {pendingAuthDrifted && (
                <p role="alert" className="agents-task-error">
                  {t("milestone.confirmAuth.drifted")}
                </p>
              )}
              <small>{t("milestone.confirmAuth.siblingSafe")}</small>
              <div className="milestone-actions">
                {pendingAuthDrifted ? (
                  <Button
                    size="small"
                    variant="primary"
                    disabled={busy}
                    onClick={() => requestAuthorization(activePendingAuth.taskKeys ?? undefined)}
                  >
                    {t("milestone.confirmAuth.repreview")}
                  </Button>
                ) : (
                  <Button
                    size="small"
                    variant="primary"
                    disabled={busy || !activePendingAuth.teamValid || !activePendingAuth.collaborationJson}
                    onClick={() => void confirmAuthorization()}
                  >
                    {t("milestone.confirmAuth.confirm")}
                  </Button>
                )}
                <Button
                  size="small"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setPendingAuth(null)}
                >
                  {t("lead.confirmCard.cancel")}
                </Button>
              </div>
            </section>
          )}

          <div className="milestone-task-list">
            {activeGraph.tasks.map(task => {
              const upstream = activeGraph.dependencies.filter(d => d.toTaskKey === task.taskKey);
              const acs = parseTaskAcceptanceCriteria(task.acceptanceCriteriaJson);
              return (
                <div key={task.taskKey} className="milestone-task-row">
                  <div className="milestone-task-row-head">
                    <span>
                      <strong>{task.taskKey}</strong> · {task.title}{" "}
                      <span className="milestone-badge">
                        {task.required ? t("milestone.requiredTag") : t("milestone.optionalTag")}
                      </span>{" "}
                      <span className="milestone-badge">{task.state}</span>
                    </span>
                    {!activeGraph.milestone.cancelled &&
                      !activeGraph.milestone.frozen &&
                      !task.taskId && (
                        <Button
                          size="small"
                          variant="ghost"
                          disabled={busy || !teamValidation.valid}
                          onClick={() => requestAuthorization([task.taskKey])}
                        >
                          {t("milestone.authorizeSingleTask")}
                        </Button>
                      )}
                  </div>
                  <small>{task.goal}</small>
                  {task.scope.trim() && (
                    <small>{t("milestone.allowedNewFilesLabel", { files: task.scope.trim() })}</small>
                  )}
                  {acs.length > 0 && (
                    <small>{acs.map(ac => `[${ac.id}] ${ac.text}`).join(" · ")}</small>
                  )}
                  {upstream.length > 0 && (
                    <small>
                      {t("milestone.dependsOn", {
                        deps: upstream.map(d => `${d.fromTaskKey} (${d.kind})`).join(", "),
                      })}
                    </small>
                  )}
                  {task.invalidatedReason && <small role="alert">{task.invalidatedReason}</small>}
                </div>
              );
            })}
          </div>

          {activeGraph.milestone.authorizedRevision == null &&
            !activeGraph.milestone.cancelled &&
            !activeGraph.milestone.frozen && (
              <>
                {engines.length > 0 && developerEngines.length > 0 && reviewerEngines.length > 0 && effectiveTeam && (
                  <div className="milestone-form-grid">
                    {(["developer", "reviewer"] as const).map(role => {
                      const selected = effectiveTeam[role];
                      const allowed = role === "developer" ? developerEngines : reviewerEngines;
                      const groups = allowed.map(engine => ({
                        engine,
                        models: getCatalogForTool(catalogs, engine).models,
                      }));
                      const options: PipelineAssignment[] = groups.flatMap(({ engine, models }) => [
                        { engine, model: null },
                        ...models.map(model => ({ engine, model: model.id })),
                      ]);
                      return (
                        <label key={role} className="milestone-field">
                          <span>
                            {t(
                              role === "developer"
                                ? "milestone.team.developerLabel"
                                : "milestone.team.reviewerLabel",
                            )}
                          </span>
                          <select
                            aria-label={t(
                              role === "developer"
                                ? "milestone.team.developerLabel"
                                : "milestone.team.reviewerLabel",
                            )}
                            value={assignmentOptionKey(selected)}
                            onChange={event => {
                              const picked = options.find(
                                item => assignmentOptionKey(item) === event.currentTarget.value,
                              );
                              if (picked) {
                                setCustomTeam({ ...effectiveTeam, [role]: picked });
                              }
                            }}
                          >
                            {(!allowed.includes(selected.engine) ||
                              (selected.model &&
                                !groups.some(
                                  group =>
                                    group.engine === selected.engine &&
                                    group.models.some(m => m.id === selected.model),
                                ))) && (
                              <option value={assignmentOptionKey(selected)}>
                                {NATIVE_TOOL_LABELS[selected.engine]} ·{" "}
                                {selected.model ?? t("agentsWorkspace.modelPicker.engineDefaultModel")}
                              </option>
                            )}
                            {groups.map(({ engine, models }) => (
                              <optgroup key={engine} label={NATIVE_TOOL_LABELS[engine]}>
                                <option value={assignmentOptionKey({ engine, model: null })}>
                                  {NATIVE_TOOL_LABELS[engine]} ·{" "}
                                  {t("agentsWorkspace.modelPicker.engineDefaultModel")}
                                </option>
                                {models.map(model => (
                                  <option
                                    key={model.id}
                                    value={assignmentOptionKey({ engine, model: model.id })}
                                  >
                                    {NATIVE_TOOL_LABELS[engine]} · {model.displayName}
                                  </option>
                                ))}
                              </optgroup>
                            ))}
                          </select>
                        </label>
                      );
                    })}
                  </div>
                )}
                {!teamValidation.valid && teamValidation.reason && (
                  <p role="alert" className="agents-task-error">
                    {teamValidation.reason}
                  </p>
                )}
              </>
            )}

          <div className="milestone-actions">
            {activeGraph.milestone.authorizedRevision == null &&
              !activeGraph.milestone.cancelled &&
              !activeGraph.milestone.frozen && (
                <>
                  <select
                    aria-label={t("milestone.authLevel")}
                    value={authLevel}
                    onChange={e => setAuthLevel(e.target.value as "L1" | "L2" | "L3" | "L4")}
                  >
                    <option value="L1">L1</option>
                    <option value="L2">L2</option>
                    <option value="L3">L3</option>
                    <option value="L4">L4</option>
                  </select>
                  <input
                    type="number"
                    min={1}
                    max={4}
                    aria-label={t("agentPipeline.settings.budget")}
                    className="milestone-budget-input"
                    value={authBudget}
                    onChange={e => setAuthBudget(Math.max(1, Math.min(4, Number(e.target.value) || 1)))}
                  />
                  <Button
                    size="small"
                    variant="primary"
                    disabled={busy || !teamValidation.valid}
                    onClick={() => requestAuthorization()}
                  >
                    {t("milestone.authorizeVersion", {
                      version: activeGraph.milestone.versionLabel,
                    })}
                  </Button>
                </>
              )}
            {activeGraph.milestone.authorizedRevision != null &&
              !activeGraph.milestone.cancelled &&
              !activeGraph.milestone.frozen && (
                <>
                  <Button
                    size="small"
                    variant="primary"
                    disabled={busy}
                    onClick={() => void handleAction("integrate")}
                  >
                    {t("milestone.runIntegration")}
                  </Button>
                  {canRunIndependentReview && (
                    <Button
                      size="small"
                      variant="primary"
                      disabled={busy}
                      onClick={() => void handleAction("independent_review")}
                    >
                      {t("milestone.runIndependentReview")}
                    </Button>
                  )}
                  {activeGraph.milestone.paused ? (
                    <Button
                      size="small"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void handleAction("resume")}
                    >
                      {t("milestone.resume")}
                    </Button>
                  ) : (
                    <Button
                      size="small"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void handleAction("pause")}
                    >
                      {t("milestone.pause")}
                    </Button>
                  )}
                  <Button
                    size="small"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void handleAction("freeze")}
                  >
                    {t("milestone.freeze")}
                  </Button>
                  <Button
                    size="small"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void handleAction("cancel")}
                  >
                    {t("milestone.cancel")}
                  </Button>
                </>
              )}
          </div>

          {activeGraph.summary.status === "awaiting_experience" && (
            <div className="milestone-experience-box">
              <label className="milestone-field">
                <span>{t("milestone.experienceEvidenceLabel")}</span>
                <textarea
                  rows={2}
                  value={experienceNote}
                  placeholder={t("milestone.experienceEvidencePlaceholder")}
                  onChange={e => setExperienceNote(e.target.value)}
                />
              </label>
              <div className="milestone-actions">
                <Button
                  size="small"
                  variant="primary"
                  disabled={busy || !canAcceptExperience}
                  onClick={() => void handleAction("accept_experience")}
                >
                  {t("milestone.acceptExperience")}
                </Button>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void handleAction("request_changes")}
                >
                  {t("milestone.requestExperienceChanges")}
                </Button>
              </div>
            </div>
          )}

          <DeliveryEvidencePanel
            projectPath={projectPath}
            repoKey={repoKey}
            taskId={activeGraph.milestone.id}
            milestoneId={activeGraph.milestone.id}
            buildId={activeGraph.latestIntegration?.buildId ?? null}
            buildDigest={activeGraph.latestIntegration?.candidateDigest ?? null}
            headCommit={
              activeGraph.latestIntegration?.syntheticCommitOid ??
              activeGraph.latestIntegration?.baseCommit ??
              null
            }
            activeWorktreePath={activeGraph.latestIntegration?.worktreePath ?? null}
            onChanged={onChanged}
          />
        </>
      )}
    </section>
  );
}
