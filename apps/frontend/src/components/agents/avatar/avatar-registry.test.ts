import { describe, expect, it, vi } from "vitest";
import {
  AVATAR_PORTRAIT_REGISTRY,
  HIDDEN_AVATAR_PORTRAIT_IDS,
  ILLUSTRATED_AVATAR_PORTRAIT_IDS,
  randomizeAgentIdentity,
  resolveAgentIdentity,
} from "./avatar-registry";

describe("Agent portrait selection", () => {
  it("keeps the original derived portraits for saved agents that do not have an avatar ID", () => {
    expect(resolveAgentIdentity({ id: "legacy-agent-1" }).portraitId).toBe("caramel-halos");
    expect(resolveAgentIdentity({ id: "legacy-agent-caf3" }).portraitId).toBe("oaxaca-braids");
    expect(resolveAgentIdentity({ id: "agent-🗂️" }).portraitId).toBe("paris-crescent");
    expect(resolveAgentIdentity({ id: "legacy-agent-1", presetKey: "lead" }).portraitId).toBe("taoist-brows");
    expect(resolveAgentIdentity({ id: "legacy-agent-1", avatarId: "qilin" }).portraitId).toBe("qilin");
  });

  it("rolls through the illustrated public portraits and continues to support hidden drops", () => {
    const random = vi.spyOn(Math, "random");
    try {
      expect(ILLUSTRATED_AVATAR_PORTRAIT_IDS).toHaveLength(32);
      expect(AVATAR_PORTRAIT_REGISTRY.every((portrait) => portrait.transparent && /^#[0-9a-f]{6}$/i.test(portrait.backgroundColor))).toBe(true);
      expect(ILLUSTRATED_AVATAR_PORTRAIT_IDS).toEqual(
        expect.arrayContaining(["nikola-tesla", "pablo-picasso", "marie-curie", "archaeopteryx", "qilin"]),
      );
      const rolled = ILLUSTRATED_AVATAR_PORTRAIT_IDS.map((_, index) => {
        random.mockReturnValue((index + 0.5) / ILLUSTRATED_AVATAR_PORTRAIT_IDS.length);
        return randomizeAgentIdentity().portraitId;
      });
      expect(rolled).toEqual(ILLUSTRATED_AVATAR_PORTRAIT_IDS);
      expect(HIDDEN_AVATAR_PORTRAIT_IDS).toHaveLength(6);
      expect(HIDDEN_AVATAR_PORTRAIT_IDS).not.toContain(rolled[0]);
      expect(HIDDEN_AVATAR_PORTRAIT_IDS).toContain(
        randomizeAgentIdentity(undefined, undefined, { hiddenOnly: true }).portraitId,
      );
    } finally {
      random.mockRestore();
    }
  });
});
