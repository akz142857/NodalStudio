import { describe, expect, it } from "vitest";
import { buildAgentSystemPrompt, parseAgentSpawnProposals } from "./agent-proposals";
import { createLeadAgent, createSpecialistAgent } from "./agent-storage";

describe("agent-proposals", () => {
  it("parses valid nodal-agents proposal blocks with model_api and native_agent entries", () => {
    const response = [
      "Here is the migration plan.",
      "```nodal-agents",
      JSON.stringify([
        {
          label: "Schema Reviewer",
          mandate: "Audit foreign keys and index regressions",
          mode: "model_api",
          suggestedModel: "gpt-5.4",
          reason: "Payments table migration requires careful review",
        },
        {
          label: "Claude Code Impl",
          mandate: "Implement order archive endpoint",
          mode: "native_agent",
          nativeTool: "claude_code",
        },
      ]),
      "```",
    ].join("\n");

    const proposals = parseAgentSpawnProposals(response);
    expect(proposals).toHaveLength(2);
    expect(proposals[0]).toMatchObject({
      label: "Schema Reviewer",
      mode: "model_api",
      suggestedModel: "gpt-5.4",
    });
    expect(proposals[1]).toMatchObject({
      label: "Claude Code Impl",
      mode: "native_agent",
      nativeTool: "claude_code",
    });
  });

  it("degrades gracefully on malformed JSON and filters unknown native tools", () => {
    expect(parseAgentSpawnProposals("```nodal-agents\n{not valid json\n```")).toEqual([]);

    const withInvalidTool = "```nodal-agents\n" + JSON.stringify([
      {
        label: "Custom Helper",
        mandate: "Check docs",
        mode: "native_agent",
        nativeTool: "rm_rf_evil_binary",
      },
    ]) + "\n```";
    const parsed = parseAgentSpawnProposals(withInvalidTool);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.mode).toBe("model_api");
    expect(parsed[0]?.nativeTool).toBeNull();
  });

  it("caps proposal count at 6 and deduplicates labels", () => {
    const raw = Array.from({ length: 10 }, (_, idx) => ({
      label: idx === 1 ? "Agent 0" : `Agent ${idx}`,
      mandate: `Mandate ${idx}`,
      mode: "model_api",
    }));
    const proposals = parseAgentSpawnProposals("```nodal-agents\n" + JSON.stringify(raw) + "\n```");
    expect(proposals).toHaveLength(6);
  });

  it("injects mandate into system prompt and includes proposal instructions only for Lead Agent", () => {
    const lead = createLeadAgent("repo-1", "Lead Agent", "Coordinate architecture");
    const specialist = createSpecialistAgent({
      repoKey: "repo-1",
      label: "DB Specialist",
      mandate: "Check SQL indexes",
    });

    const leadPrompt = buildAgentSystemPrompt(lead);
    const specPrompt = buildAgentSystemPrompt(specialist);

    expect(leadPrompt).toContain("Coordinate architecture");
    expect(leadPrompt).toContain("```nodal-agents");
    expect(specPrompt).toContain("Check SQL indexes");
    expect(specPrompt).not.toContain("```nodal-agents");
  });
});
