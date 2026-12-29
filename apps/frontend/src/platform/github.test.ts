import { expect, it, vi } from "vitest";
import { invoke } from "./desktop-invoke";
import { githubOAuthCancel, githubOAuthPoll, githubOAuthStart } from "./github";

vi.mock("./desktop-invoke", () => ({ invoke: vi.fn() }));

it("uses only the desktop attempt ID when polling and cancelling GitHub sign-in", async () => {
  const start = { attemptId: "opaque", userCode: "1234", verificationUri: "https://example.test", expiresIn: 60, interval: 1 };
  const cancelled = { status: "cancelled", account: null, interval: null };
  vi.mocked(invoke).mockResolvedValueOnce(start).mockResolvedValueOnce(cancelled).mockResolvedValueOnce(cancelled);
  const session = await githubOAuthStart("example.test", "app");
  expect(await githubOAuthPoll(session.attemptId)).toEqual(cancelled);
  expect(await githubOAuthCancel(session.attemptId)).toEqual(cancelled);
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["github_oauth_start", { host: "example.test", clientId: "app" }],
    ["github_oauth_poll", { attemptId: "opaque" }],
    ["github_oauth_cancel", { attemptId: "opaque" }],
  ]);
});
