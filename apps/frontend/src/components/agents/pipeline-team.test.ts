import { describe, expect, it } from "vitest";
import { segmentUserMessage } from "./lead-action";
import {
  canEngineServeRole,
  eligibleEnginesForRole,
  parseBudgetFromInstruction,
  parseTeamAssignmentFromInstruction,
  resolveTeamAndBudgetFromHistory,
  ROLE_ENGINE_CAPABILITY_MATRIX,
  validateTeamAssignment,
} from "./pipeline-team";

describe("P0-04 4-role x engine capability matrix", () => {
  it("enforces exact role permissions for codex, claude_code, and antigravity", () => {
    expect(ROLE_ENGINE_CAPABILITY_MATRIX.codex).toMatchObject({
      lead: true,
      proposal_reviewer: true,
      developer: true,
      code_reviewer: true,
    });
    expect(ROLE_ENGINE_CAPABILITY_MATRIX.claude_code).toMatchObject({
      lead: true,
      proposal_reviewer: true,
      developer: true,
      code_reviewer: true,
    });
    expect(ROLE_ENGINE_CAPABILITY_MATRIX.antigravity).toMatchObject({
      lead: false,
      proposal_reviewer: false,
      developer: true,
      code_reviewer: false,
    });

    expect(canEngineServeRole("antigravity", "developer")).toBe(true);
    expect(canEngineServeRole("antigravity", "code_reviewer")).toBe(false);
    expect(canEngineServeRole("antigravity", "lead")).toBe(false);
    expect(eligibleEnginesForRole("code_reviewer", ["codex", "claude_code", "antigravity"])).toEqual([
      "codex",
      "claude_code",
    ]);
  });

  it("rejects Antigravity as code reviewer with compliant alternatives and never substitutes silently", () => {
    const engines = ["codex", "claude_code", "antigravity"] as const;
    const res = parseTeamAssignmentFromInstruction("Codex 实现，Antigravity 审查", engines);
    expect(res.source).toBe("invalid");
    if (res.source === "invalid") {
      expect(res.reason).toBe("reviewer_unsupported");
      expect(res.invalidEngine).toBe("antigravity");
      expect(res.alternatives.length).toBeGreaterThan(0);
      expect(res.alternatives.every(alt => alt.reviewer.engine !== "antigravity")).toBe(true);
    }
  });

  it("allows Antigravity as developer paired with Codex or Claude Code reviewer", () => {
    const engines = ["codex", "claude_code", "antigravity"] as const;
    const res = parseTeamAssignmentFromInstruction("由 Antigravity 开发，Codex 审查", engines);
    expect(res).toEqual({
      source: "explicit",
      pair: {
        developer: { engine: "antigravity", model: null },
        reviewer: { engine: "codex", model: null },
      },
    });
  });

  it("follows priority: explicit instruction -> project default -> auto choice", () => {
    const engines = ["codex", "claude_code", "antigravity"] as const;
    const defaultPair = {
      developer: { engine: "claude_code" as const, model: null },
      reviewer: { engine: "codex" as const, model: null },
    };

    const explicit = parseTeamAssignmentFromInstruction("Codex 实现，Claude 审查", engines, defaultPair);
    expect(explicit).toEqual({
      source: "explicit",
      pair: {
        developer: { engine: "codex", model: null },
        reviewer: { engine: "claude_code", model: null },
      },
    });

    const fallbackDefault = parseTeamAssignmentFromInstruction("开始实现 CSV 导出", engines, defaultPair);
    expect(fallbackDefault).toEqual({ source: "default", pair: defaultPair });

    const auto = parseTeamAssignmentFromInstruction("开始实现 CSV 导出", engines, null);
    expect(auto.source).toBe("auto");
    if (auto.source === "auto") {
      expect(validateTeamAssignment(auto.pair, engines).ok).toBe(true);
    }
  });

  it("ignores quoted or example team mentions when fed instructionText from segmentUserMessage", () => {
    const engines = ["codex", "claude_code", "antigravity"] as const;
    const prompt = "例如：Codex 实现，Antigravity 审查。\n请按默认配置修复导出问题";
    const seg = segmentUserMessage(prompt);
    const res = parseTeamAssignmentFromInstruction(seg.instructionText, engines, {
      developer: { engine: "codex", model: null },
      reviewer: { engine: "claude_code", model: null },
    });
    expect(res.source).toBe("default");
  });

  it("validates explicit rework budget within 0..=4 and rejects out-of-range values", () => {
    expect(parseBudgetFromInstruction("最多返工 2 次")).toEqual({ specified: true, valid: true, budget: 2 });
    expect(parseBudgetFromInstruction("返工预算 0")).toEqual({ specified: true, valid: true, budget: 0 });
    expect(parseBudgetFromInstruction("max reworks: 4")).toEqual({ specified: true, valid: true, budget: 4 });
    expect(parseBudgetFromInstruction("最多返工 6 次")).toEqual({ specified: true, valid: false, raw: 6 });
    expect(parseBudgetFromInstruction("返工预算 -1")).toEqual({ specified: true, valid: false, raw: -1 });
    expect(parseBudgetFromInstruction("开始修复导出")).toEqual({ specified: false });
  });

  it("handles negation and reassignment without picking the negated engine", () => {
    const engines = ["codex", "claude_code", "antigravity"] as const;
    const res = parseTeamAssignmentFromInstruction("不用 Antigravity 开发，改用 Claude Code 开发，Codex 审查", engines);
    expect(res).toEqual({
      source: "explicit",
      pair: {
        developer: { engine: "claude_code", model: null },
        reviewer: { engine: "codex", model: null },
      },
    });
  });

  it("retains prior turn team and budget when a follow-up turn says 开始执行", () => {
    const engines = ["codex", "claude_code", "antigravity"] as const;
    const resolved = resolveTeamAndBudgetFromHistory(
      ["由 Antigravity 开发，Codex 审查，最多返工 2 次", "开始执行"],
      engines,
    );
    expect(resolved.team).toEqual({
      source: "explicit",
      pair: {
        developer: { engine: "antigravity", model: null },
        reviewer: { engine: "codex", model: null },
      },
    });
    expect(resolved.budget).toEqual({ specified: true, valid: true, budget: 2 });
  });

  it("supports same-engine distinct models and flags ambiguous conflicting assignments", () => {
    const engines = ["codex", "claude_code"] as const;
    const sameEngineDistinct = parseTeamAssignmentFromInstruction("Codex (gpt-5.4) 开发，Codex (o3) 审查", engines);
    expect(sameEngineDistinct).toEqual({
      source: "explicit",
      pair: {
        developer: { engine: "codex", model: "gpt-5.4" },
        reviewer: { engine: "codex", model: "o3" },
      },
    });

    const ambiguous = parseTeamAssignmentFromInstruction("Codex 开发，Claude Code 开发，Codex 审查", engines);
    expect(ambiguous.source).toBe("ambiguous");
  });
});
