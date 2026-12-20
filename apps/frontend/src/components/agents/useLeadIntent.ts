import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ContextType } from "react";
import { useI18n } from "../../i18n";
import type { AutonomyLevel } from "../../platform/agent-cli-driver";
import {
  execution,
  type ChatTerms,
  type LeadEvidenceSpan,
  type LeadRequirementSnapshotInput,
  type StoredLeadIntent,
} from "../../platform/lead-execution";
import type { PipelineCollaboration } from "../code-view/agents/agent-types";
import { notifyAgentRecordsChanged } from "../code-view/agents/agent-storage";
import type { DocsContext } from "../docs/handoff";
import type { ConfirmationReason } from "./lead-action";
import type { Discussion } from "./lead-discussion";
import type { Project } from "./lead-execution-context";
import { deleteLocalRequirementSnapshot, ensureLocalRequirementSnapshot, getLocalRequirementSnapshot, verifiedProposal, type Proposal } from "./lead-proposal";
import { checkProposalDocument } from "./proposal-document";

export interface PendingChatConfirmation {
  id: string;
  intentId: string;
  topic: string;
  plan: Proposal;
  projectRoot: string;
  repoKey: string;
  policy: number;
  terms: ChatTerms;
  files: string[] | null;
  reasons: readonly ConfirmationReason[];
  submitting: boolean;
  issuedTicket?: string;
  error?: string;
}

export function buildChatTerms(input: {
  turnId: string;
  intentId?: string;
  plan: Proposal;
  project: Project;
  policy: number;
  standalone: boolean;
  previous?: string | null;
  requestId?: string;
  collaboration?: PipelineCollaboration | null;
  budget?: number | null;
  requirementDigest?: string | null;
  requirementSnapshot?: LeadRequirementSnapshotInput | null;
  evidenceSpan?: LeadEvidenceSpan | null;
}): ChatTerms {
  if (!input.plan.digest) throw new Error("invalid");
  const effectiveReqDigest = input.requirementDigest ?? input.plan.requirementDigest ?? null;
  const effectiveReqSnapshot = input.requirementSnapshot ?? getLocalRequirementSnapshot(input.plan.id) ?? null;
  return {
    chat: input.turnId,
    ...(input.intentId ? { intentId: input.intentId } : {}),
    digest: input.plan.digest,
    document: input.plan.document?.digest ?? null,
    level: input.project.level,
    policy: input.policy,
    previous: input.previous ?? null,
    online: false,
    cross: false,
    standalone: input.standalone,
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.collaboration ? { collaboration: input.collaboration } : {}),
    ...(input.budget !== undefined && input.budget !== null ? { budget: input.budget } : {}),
    ...(effectiveReqDigest ? { requirementDigest: effectiveReqDigest } : {}),
    ...(effectiveReqSnapshot ? { requirementSnapshot: effectiveReqSnapshot } : {}),
    ...(input.evidenceSpan ? { evidenceSpan: input.evidenceSpan } : {}),
  };
}

export function hasOverlappingApproval(pending: PendingChatConfirmation, project: Project | null): boolean {
  if (!project) return false;
  const row = project.pipeline.leadRequests?.find(item => item.topic === pending.topic);
  return Boolean(row && project.approvals.has(row.taskId));
}

function parseReasons(raw: string): ConfirmationReason[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is ConfirmationReason => typeof item === "string");
    }
  } catch {
    // Ignore malformed stored reasons and fall back to default.
  }
  return ["discussion_to_execution"];
}

function parseCollaboration(raw: string | null): PipelineCollaboration | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "developer" in parsed && "reviewer" in parsed) {
      return parsed as PipelineCollaboration;
    }
  } catch {
    // Ignore malformed stored collaboration.
  }
  return null;
}

function parseFiles(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item): item is string => typeof item === "string")) {
      return parsed;
    }
  } catch {
    // Ignore malformed stored file lists.
  }
  return null;
}

function isAutonomyLevel(value: string | null): value is AutonomyLevel {
  return value === "L1" || value === "L2" || value === "L3" || value === "L4";
}

const EMPTY_CONFIRMATIONS: Record<string, PendingChatConfirmation> = {};

export function useLeadIntent(
  store: Discussion,
  project: Project | null,
  docs: ContextType<typeof DocsContext>,
) {
  const { t } = useI18n();
  const [state, setState] = useState<{ store: Discussion; byTopic: Record<string, PendingChatConfirmation> }>(
    () => ({ store, byTopic: EMPTY_CONFIRMATIONS }),
  );
  const confirmations = state.store === store ? state.byTopic : EMPTY_CONFIRMATIONS;
  const confirmationsRef = useRef(confirmations);
  const projectRef = useRef(project);
  const docsRef = useRef(docs);

  useLayoutEffect(() => {
    confirmationsRef.current = confirmations;
  }, [confirmations]);

  useLayoutEffect(() => {
    projectRef.current = project;
    docsRef.current = docs;
  });

  // Hydrate persisted awaiting_confirmation intents across reloads/remounts.
  // Restored intents stay awaiting_confirmation and NEVER auto-confirm.
  const projectRepo = project?.repo;
  const projectRoot = project?.root;
  const projectPolicy = project?.pipeline.policy?.revision;
  useEffect(() => {
    if (!projectRepo || !projectRoot || projectPolicy === undefined) return;
    if (!store.snapshot().proposals.some(plan => plan.status === "passed")) return;
    let cancelled = false;
    void execution(projectRoot, projectRepo, "").listIntents().then((rows: StoredLeadIntent[]) => {
      const currentProject = projectRef.current;
      if (cancelled || !currentProject || !Array.isArray(rows) || rows.length === 0) return;
      const snap = store.snapshot();
      const restored: Record<string, PendingChatConfirmation> = {};
      for (const row of rows) {
        if (row.state !== "awaiting_confirmation" || !row.proposalId) continue;
        if (row.topic in restored || row.topic in confirmationsRef.current) continue;
        const plan = snap.proposals.find(p => p.id === row.proposalId && p.topic === row.topic && p.status === "passed");
        const latestTurn = snap.turns.filter(turn => turn.topic === row.topic).at(-1);
        if (!plan || !plan.digest || !store.isCurrent(plan) || latestTurn?.id !== row.turnId || latestTurn.status !== "done") {
          continue;
        }
        const evidenceSpan = row.evidenceStartByte != null && row.evidenceEndByte != null
          ? { startByte: row.evidenceStartByte, endByte: row.evidenceEndByte }
          : null;
        if (!evidenceSpan) continue;
        // Restoring an intent must preserve its original requestId, level, policyRevision,
        // files, and requirementDigest — never generate a fresh requestId or silently substitute
        // a changed policy/level.
        if (
          !row.requestId
          || !isAutonomyLevel(row.level)
          || row.policyRevision === null
          || row.level !== currentProject.level
          || row.policyRevision !== projectPolicy
          || (row.requirementDigest && plan.requirementDigest && row.requirementDigest !== plan.requirementDigest)
        ) {
          void execution(projectRoot, projectRepo, plan.id)
            .cancelIntent(row.topic, plan.id, row.id)
            .catch(() => undefined);
          store.notice(row.turnId, t("lead.policyChanged"));
          continue;
        }
        const collaboration = parseCollaboration(row.collaborationJson);
        const files = parseFiles(row.filesJson);
        const prior = currentProject.pipeline.leadRequests?.find(item => item.topic === row.topic);
        const expectedPrevious = prior?.state === "frozen" && !row.standalone ? prior.proposal : null;
        if ((row.previousProposal ?? null) !== expectedPrevious) {
          void execution(projectRoot, projectRepo, plan.id)
            .cancelIntent(row.topic, plan.id, row.id)
            .catch(() => undefined);
          store.notice(row.turnId, t("lead.topicChanged"));
          continue;
        }
        restored[row.topic] = {
          id: row.turnId,
          intentId: row.id,
          topic: row.topic,
          plan,
          projectRoot,
          repoKey: projectRepo,
          policy: row.policyRevision,
          terms: buildChatTerms({
            turnId: row.turnId,
            intentId: row.id,
            plan,
            project: currentProject,
            policy: row.policyRevision,
            standalone: row.standalone,
            previous: row.previousProposal,
            requestId: row.requestId,
            collaboration,
            budget: row.budget,
            requirementDigest: row.requirementDigest ?? plan.requirementDigest ?? null,
            evidenceSpan,
          }),
          files,
          reasons: parseReasons(row.confirmationReasonsJson),
          submitting: false,
        };
      }
      if (Object.keys(restored).length === 0) return;
      setState(prev => ({
        store,
        byTopic: { ...restored, ...(prev.store === store ? prev.byTopic : {}) },
      }));
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectRepo, projectRoot, projectPolicy, store, t]);

  // Persist awaiting_confirmation to native storage BEFORE showing the confirmation card so
  // restarts, dual-window races, and native authorization always observe the persisted intent.
  const stageConfirmation = useCallback(async (pending: PendingChatConfirmation): Promise<boolean> => {
    try {
      await execution(pending.projectRoot, pending.repoKey, pending.plan.id).saveIntent({
        id: pending.intentId,
        topic: pending.topic,
        turnId: pending.id,
        proposalId: pending.plan.id,
        state: "awaiting_confirmation",
        confirmationReasons: pending.reasons,
        evidenceSpan: pending.terms.evidenceSpan ?? null,
        collaboration: pending.terms.collaboration ?? null,
        budget: pending.terms.budget ?? null,
        standalone: pending.terms.standalone === true,
        requestId: pending.terms.requestId ?? null,
        level: pending.terms.level,
        policyRevision: pending.policy,
        files: pending.files,
        requirementDigest: pending.terms.requirementDigest ?? pending.plan.requirementDigest ?? null,
        previousProposal: pending.terms.previous ?? null,
      });
    } catch {
      store.notice(pending.id, t("lead.saveFailed"));
      return false;
    }
    if (!store.isCurrent(pending.plan) || store.snapshot().saveFailed) {
      void execution(pending.projectRoot, pending.repoKey, pending.plan.id)
        .cancelIntent(pending.topic, pending.plan.id, pending.intentId)
        .catch(() => undefined);
      return false;
    }
    setState(prev => ({
      store,
      byTopic: { ...(prev.store === store ? prev.byTopic : {}), [pending.topic]: pending },
    }));
    return true;
  }, [store, t]);

  const clearConfirmation = useCallback((topic: string) => {
    setState(prev => {
      if (prev.store !== store || !(topic in prev.byTopic)) return prev;
      const next = { ...prev.byTopic };
      delete next[topic];
      return { store, byTopic: next };
    });
  }, [store]);

  const cancelConfirmation = useCallback(async (topic: string): Promise<boolean> => {
    const pending = confirmationsRef.current[topic];
    if (!pending || pending.submitting) return false;
    setState(prev => {
      if (prev.store !== store) return prev;
      const current = prev.byTopic[topic];
      if (!current || current.id !== pending.id) return prev;
      return { store, byTopic: { ...prev.byTopic, [topic]: { ...current, submitting: true, error: undefined } } };
    });
    try {
      await execution(pending.projectRoot, pending.repoKey, pending.plan.id)
        .cancelIntent(pending.topic, pending.plan.id, pending.intentId);
      deleteLocalRequirementSnapshot(pending.plan.id);
      clearConfirmation(topic);
      store.notice(pending.id, t("lead.confirmCard.cancelled"));
      return true;
    } catch {
      setState(prev => {
        if (prev.store !== store) return prev;
        const current = prev.byTopic[topic];
        if (!current || current.id !== pending.id) return prev;
        return { store, byTopic: { ...prev.byTopic, [topic]: { ...current, submitting: false, error: "cancel_failed" } } };
      });
      store.notice(pending.id, t("lead.cancelFailed"));
      return false;
    }
  }, [clearConfirmation, store, t]);

  const confirmPending = useCallback(async (topic: string) => {
    const pending = confirmationsRef.current[topic];
    const currentProject = projectRef.current;
    const currentDocs = docsRef.current;
    if (!pending || pending.submitting) return;
    if (
      !currentProject
      || !currentProject.current()
      || currentProject.repo !== pending.repoKey
      || currentProject.root !== pending.projectRoot
      || currentProject.level !== pending.terms.level
      || currentProject.pipeline.policy?.revision !== pending.policy
      || store.snapshot().saveFailed
      || !store.isCurrent(pending.plan)
      || !store.snapshot().proposals.includes(pending.plan)
    ) {
      clearConfirmation(topic);
      void execution(pending.projectRoot, pending.repoKey, pending.plan.id)
        .cancelIntent(pending.topic, pending.plan.id, pending.intentId)
        .catch(() => undefined);
      store.notice(pending.id, t("lead.policyChanged"));
      return;
    }

    setState(prev => {
      if (prev.store !== store) return prev;
      const current = prev.byTopic[topic];
      if (!current || current.id !== pending.id) return prev;
      return { store, byTopic: { ...prev.byTopic, [topic]: { ...current, submitting: true, error: undefined } } };
    });

    try {
      await store.save();
      if (!pending.plan.digest || !await verifiedProposal(pending.plan)) throw new Error("invalid");
      if (pending.plan.document) {
        if (!currentDocs?.session || currentDocs.repo !== currentProject.repo) throw new Error("access");
        await checkProposalDocument(pending.plan, currentDocs.session, currentProject.root);
      }
      if (
        !currentProject.current()
        || store.snapshot().saveFailed
        || !store.isCurrent(pending.plan)
        || confirmationsRef.current[topic]?.id !== pending.id
      ) {
        throw new Error("lead_changed");
      }
      const api = execution(currentProject.root, currentProject.repo, pending.plan.id);
      const localSnapshot = pending.terms.requirementSnapshot
        ?? await ensureLocalRequirementSnapshot(pending.plan, store.snapshot().turns);
      const confirmedTerms: ChatTerms = {
        ...pending.terms,
        intentId: pending.intentId,
        ...(localSnapshot ? { requirementSnapshot: localSnapshot } : {}),
        desktopConfirmed: true,
      };
      // Ticket is issued ONLY after explicit desktop confirmation click, never during preview.
      // Preserve issuedTicket across transient confirm retries so same-requestId idempotency recovers cleanly.
      let ticket = pending.issuedTicket;
      if (!ticket) {
        const issued = await api.review(confirmedTerms);
        if (!issued?.ticket) throw new Error("lead_changed");
        ticket = issued.ticket;
        setState(prev => {
          if (prev.store !== store) return prev;
          const current = prev.byTopic[topic];
          if (!current || current.id !== pending.id) return prev;
          return { store, byTopic: { ...prev.byTopic, [topic]: { ...current, issuedTicket: ticket } } };
        });
      }
      await api.confirm(confirmedTerms, ticket);
      deleteLocalRequirementSnapshot(pending.plan.id);
      clearConfirmation(topic);
      notifyAgentRecordsChanged();
      currentProject.refresh();
      store.notice(pending.id, t("lead.submitted"));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason === "baseline" || reason === "dirty") {
        store.stopPlan(pending.plan, true);
        deleteLocalRequirementSnapshot(pending.plan.id);
        clearConfirmation(topic);
      } else {
        const dropTicket = reason === "lead_changed" || reason === "conflict" || reason === "access" || reason === "invalid";
        setState(prev => {
          if (prev.store !== store) return prev;
          const current = prev.byTopic[topic];
          if (!current || current.id !== pending.id) return prev;
          return {
            store,
            byTopic: {
              ...prev.byTopic,
              [topic]: {
                ...current,
                submitting: false,
                ...(dropTicket ? { issuedTicket: undefined } : {}),
                error: reason,
              },
            },
          };
        });
      }
      store.notice(
        pending.id,
        t(reason === "dirty"
          ? "execution.dirty"
          : reason === "baseline" || reason === "conflict" || reason === "access" || reason === "invalid"
            ? `proposal.${reason}`
            : "execution.stale"),
      );
    }
  }, [clearConfirmation, store, t]);

  const confirmationForTopic = useCallback((topic: string): PendingChatConfirmation | undefined => {
    const pending = confirmations[topic];
    if (!pending) return undefined;
    if (!store.isCurrent(pending.plan) || !store.snapshot().proposals.some(item => item.id === pending.plan.id && item.digest === pending.plan.digest)) {
      return undefined;
    }
    if (hasOverlappingApproval(pending, project)) return undefined;
    return pending;
  }, [confirmations, project, store]);

  return {
    confirmations,
    stageConfirmation,
    clearConfirmation,
    cancelConfirmation,
    confirmPending,
    confirmationForTopic,
  };
}
