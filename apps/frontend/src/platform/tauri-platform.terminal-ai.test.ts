import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { TauriPlatform } from "./tauri-platform";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));

it("passes the exact preview key as a top-level Tauri argument for confirmation and cancellation", async () => {
  const terminal = new TauriPlatform().terminal;
  const input = { prompt: "List folders", isRemote: false, isProduction: false };
  const reviewKey = crypto.randomUUID();
  vi.mocked(invoke).mockResolvedValueOnce({ reviewKey });
  const preview = await terminal.previewInlineAiCommand!(input);
  await terminal.suggestInlineAiCommand!(input, preview.reviewKey);
  await terminal.cancelInlineAiCommand!(preview.reviewKey);
  expect(vi.mocked(invoke).mock.calls.map(([name, args]) => [name, args])).toEqual([
    ["preview_terminal_inline_ai", { input }],
    ["terminal_inline_ai_suggest", { input, reviewKey }],
    ["cancel_terminal_inline_ai", { reviewKey }],
  ]);
});
