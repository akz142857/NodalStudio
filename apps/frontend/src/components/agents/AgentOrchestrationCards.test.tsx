import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import { OrchestratorChatStrip, OrchestratorTurnDecisions } from "./AgentOrchestrationCards";
import type { ActiveDelegationEntry, PendingHumanDecision } from "./agent-orchestration";

const toolLabels = { codex: "Codex", claude_code: "Claude Code", antigravity: "Antigravity", opencode: "OpenCode" };
const startedAt = "2026-12-10T00:00:00Z";
const plan: OrchestratorPlan = {
  id: "plan", repoKey: "repo", version: 2, title: "Cleanup", userRequest: "Clean Git branches",
  acceptanceCriteria: [], constraints: [], autonomyLevel: "L2", approved: false, status: "awaiting_approval",
  steps: [], createdAt: startedAt, updatedAt: startedAt,
};
const decision: PendingHumanDecision = {
  decisionId: "decision-v2", repoKey: "repo", kind: "plan_approval", planId: plan.id, planVersion: 2,
  question: "Approve cleanup?", options: [], context: null, resolved: false, approved: null, answer: null,
};

describe("orchestration approval and evidence", () => {
  it("shows local tests before the dependent reviewer without attributing tests to the model", () => {
    const review: OrchestratorPlan["steps"][number] = {
      id: "review", title: "Review", assigneeRoleId: "reader", assigneeLabel: "Reviewer",
      assigneeTool: "codex", assigneeModel: "gpt-6.1-terra", mode: "read_only", dependsOn: ["build", "project-tests"],
      goal: "Review", state: "pending", attempt: 0, stale: false, contractViolation: false, crossEngine: false,
    };
    const current: OrchestratorPlan = { ...plan, background: true, steps: [
      { ...review, id: "build", mode: "write", assigneeLabel: "Writer", dependsOn: [], assigneeTool: "antigravity", assigneeModel: "gemini-4-neon" },
      review, { ...review, id: "project-tests", mode: "verify", dependsOn: ["build"], assigneeModel: null },
    ] };
    render(<OrchestratorTurnDecisions plansById={{ [current.id]: current }} decisions={[decision]} toolLabels={toolLabels}
      onApprovePlan={vi.fn()} onRejectPlan={vi.fn()} onRespondQuestion={vi.fn()} onOpenFullPlan={vi.fn()} />);
    const local = screen.getByText("Local tests");
    expect(screen.getByText("Writer").compareDocumentPosition(local)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(local.compareDocumentPosition(screen.getByText("Reviewer"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByText("(Codex)")).toBeNull();
    expect(screen.getByText("(Codex · gpt-6.1-terra)")).toBeVisible();
    expect(current.steps[1].id).toBe("review");
  });

  it("only shows the current plan's approval and keeps revision feedback attached to its decision", () => {
    const card = (current: OrchestratorPlan, pendingApproval: PendingHumanDecision) => (
      <OrchestratorTurnDecisions plansById={{ [current.id]: current }} decisions={[pendingApproval]} toolLabels={toolLabels}
        onApprovePlan={vi.fn()} onRejectPlan={vi.fn()} onRespondQuestion={vi.fn()} onOpenFullPlan={vi.fn()} />
    );
    const view = render(card(plan, { ...decision, planVersion: 1 }));
    expect(screen.queryByRole("button", { name: "Request Changes" })).toBeNull();

    view.rerender(card({ ...plan, steps: [{
      id: "check", title: "Review", assigneeRoleId: "reviewer", assigneeLabel: "Reviewer",
      assigneeTool: "codex", assigneeModel: "gpt-5.4", mode: "read_only", dependsOn: [], goal: "Review",
      state: "pending", attempt: 0, stale: false, contractViolation: false, crossEngine: true,
    }] }, decision));
    expect(screen.getByText("(Codex · gpt-5.4)")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Request Changes" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Feedback on revision two" } });

    view.rerender(card({ ...plan, version: 3 }, { ...decision, planVersion: 3, decisionId: "decision-v3" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Request Changes" }));
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it("offers the exact report for the current step and never counts an unavailable fingerprint as verification", () => {
    const artifact = {
      id: "current-report", planId: plan.id, stepId: "verify", repoKey: "repo", delegationId: "current",
      targetRoleId: "reviewer", targetRoleLabel: "Reviewer", targetTool: "claude_code" as const,
      title: "Verification result", mode: "verify" as const, content: "PASS",
      beforeFingerprint: "unavailable", afterFingerprint: "unavailable",
      contractViolation: false, dirtyFilesDelta: [], crossEngine: true, createdAt: startedAt,
    };
    const current: ActiveDelegationEntry = {
      delegationId: "current", planId: plan.id, stepId: "verify", requestId: "request-current",
      repoKey: "repo", targetRoleId: "reviewer", targetRoleLabel: "Reviewer", targetTool: "claude_code",
      mode: "verify", title: "Verify", goal: "Check cleanup", status: "completed",
      crossEngine: true, contractViolation: false, violationReason: null, beforeFingerprint: "unavailable",
      afterFingerprint: "unavailable", dirtyFilesDelta: [], startedAt, completedAt: startedAt, artifact,
    };
    const outdated: ActiveDelegationEntry = {
      ...current, delegationId: "outdated", requestId: "request-previous",
      artifact: { ...artifact, id: "old-report", delegationId: "outdated" },
    };
    const onOpenArtifact = vi.fn();
    render(<OrchestratorChatStrip plan={{
      ...plan, status: "in_progress", approved: true,
      steps: [{ id: "verify", title: "Verify", assigneeRoleId: "reviewer", assigneeLabel: "Reviewer",
        assigneeTool: "claude_code", mode: "verify", dependsOn: [], goal: "Check cleanup",
        state: "completed", attempt: 1, artifactId: artifact.id, stale: false, contractViolation: false, crossEngine: true }],
    }} delegations={[current, outdated]} sessions={[]} toolLabels={toolLabels} verdict={null} onOpenPlanReader={vi.fn()} onOpenArtifact={onOpenArtifact} />);

    expect(screen.queryByText("0 Edits Verified")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Peek Report" }));
    expect(onOpenArtifact).toHaveBeenCalledWith(artifact.id);
  });
});
