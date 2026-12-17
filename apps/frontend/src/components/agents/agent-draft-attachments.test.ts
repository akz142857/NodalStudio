import { describe, expect, it } from "vitest";
import {
  buildTerminalAttachment,
  clipTerminalEvidence,
  formatAttachmentsForPrompt,
  redactSensitiveEvidence,
} from "./agent-draft-attachments";
import { relocateLineComment } from "../code-view/code-review-line-comments";

describe("agent-draft-attachments & evidence redaction", () => {
  it("redacts API keys, GitHub tokens, Bearer tokens, URL passwords, and env secrets", () => {
    const fakeOpenAiKey = ["sk", "proj", "1234567890abcdefghij1234567890"].join("-");
    const fakeGithubToken = ["ghp", "1234567890abcdefghij1234567890"].join("_");
    const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const raw = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
      `OPENAI_API_KEY=${fakeOpenAiKey}`,
      `GITHUB_TOKEN=${fakeGithubToken}`,
      "DATABASE_URL=postgres://admin:superSecretPass@db.internal:5432/prod",
      `AWS=${fakeAwsKey}`,
    ].join("\n");

    const { text, redactedCount } = redactSensitiveEvidence(raw);
    expect(redactedCount).toBeGreaterThanOrEqual(5);
    expect(text).not.toContain("eyJhbGciOiJIUzI1Ni");
    expect(text).not.toContain("1234567890abcdefghij");
    expect(text).not.toContain("superSecretPass");
    expect(text).not.toContain(fakeAwsKey);
    expect(text).toContain("[REDACTED:");
  });

  it("clips long terminal output by preserving both head and tail", () => {
    const head = "HEADER_ERROR: failed to build target\n";
    const middle = "x".repeat(12_000);
    const tail = "\nTAIL_SUMMARY: 3 failed, 12 passed";
    const { text, truncated } = clipTerminalEvidence(head + middle + tail, 2000);
    expect(truncated).toBe(true);
    expect(text).toContain("HEADER_ERROR");
    expect(text).toContain("TAIL_SUMMARY");
    expect(text).toContain("chars omitted");
  });

  it("redacts the entire quoted value before clipping and scrubs credentials in metadata", () => {
    const attachment = buildTerminalAttachment({
      kind: "terminal_selection",
      rawText: [
        String.raw`{"password": "fixture secret \"quoted\" tail"}`,
        "PASSWORD='another multiword value",
        "output".repeat(1600),
        "status: complete",
      ].join("\n"),
      cwd: "/sessions?secret=fixture_directory_value&tab=1",
      paneId: "fixture",
      titleFallback: "Terminal selection",
    });
    expect(attachment.truncated).toBe(true);
    expect(attachment.excerpt).toContain("status: complete");
    expect(attachment.excerpt).not.toMatch(/fixture secret|quoted|another multiword value/);
    expect(formatAttachmentsForPrompt([attachment])).not.toContain("fixture_directory_value");
  });

  it("builds terminal attachments and formats them for prompt delivery", () => {
    const fakeGithubToken = ["ghp", "1234567890abcdefghij1234567890"].join("_");
    const attachment = buildTerminalAttachment({
      kind: "terminal_command",
      rawText: `Error: token ${fakeGithubToken} rejected`,
      paneId: "pane-1",
      commandId: "g1:c2",
      commandText: "pnpm test",
      cwd: "/repo/wt-a",
      exitCode: 1,
      titleFallback: "#2",
    });
    expect(attachment.title).toBe("pnpm test · exit 1");
    expect(attachment.redactedCount).toBe(1);
    const formatted = formatAttachmentsForPrompt([attachment]);
    expect(formatted).toContain("## Attached Evidence");
    expect(formatted).toContain("Command: `pnpm test`");
    expect(formatted).toContain("Exit code: `1`");
    expect(formatted).not.toContain(fakeGithubToken);
  });

  it("redacts prefixed env secrets, commandText credentials, split PEM keys, and uses safe fences", () => {
    const pemMiddle = "A".repeat(9500);
    const fakeStripeKey = ["sk", "live", "1234567890abcdefghij123456"].join("_");
    const attachment = buildTerminalAttachment({
      kind: "terminal_command",
      rawText: [
        "DB_PASSWORD=myTopSecretDbPass99",
        "JWT_SECRET=superLongJwtSecretValue",
        `STRIPE_SECRET_KEY=${fakeStripeKey}`,
        "-----BEGIN RSA PRIVATE KEY-----",
        pemMiddle,
        "-----END RSA PRIVATE KEY-----",
        "```js\nconsole.log('fence')\n```",
      ].join("\n"),
      paneId: "pane-a",
      commandId: "g1:c1",
      commandText: "curl -H 'Authorization: Bearer secretBearerValue123456==' https://api.example.com",
      exitCode: 1,
      titleFallback: "#1",
    });
    const otherPane = buildTerminalAttachment({
      kind: "terminal_command",
      rawText: "other",
      paneId: "pane-b",
      commandId: "g1:c1",
      titleFallback: "#1",
    });
    expect(attachment.id).not.toBe(otherPane.id);
    expect(attachment.title).not.toContain("secretBearerValue123456");
    expect(attachment.meta.commandText).not.toContain("secretBearerValue123456");
    expect(attachment.excerpt).not.toContain("myTopSecretDbPass99");
    expect(attachment.excerpt).not.toContain("superLongJwtSecretValue");
    expect(attachment.excerpt).not.toContain(fakeStripeKey);
    expect(attachment.excerpt).not.toContain("BEGIN RSA PRIVATE KEY");
    const formatted = formatAttachmentsForPrompt([attachment]);
    expect(formatted).toContain("````text");
    expect(clipTerminalEvidence("hello world", 0)).toEqual({ text: "", truncated: true });
  });

  it("redacts empty-user URLs, HTTP headers, camelCase keys, JWTs, PGP blocks, orphan PEM tails, and is idempotent", () => {
    const raw = [
      "HEADER_ERROR: build failed",
      "redis://:redisSecretPass@127.0.0.1:6379/0",
      "https://oauth2:gitSecretToken@git.internal/org/repo.git",
      "X-API-Key: headerSecretKey99",
      "Cookie: sid=cookieSecretVal",
      `{"accessToken": "camelSecretTok", "privateKey": "camelPrivKey"}`,
      "{password:\"jsObjSecret\"}",
      "GITHUB_TOKEN=custom_token_value_123",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureSecret12345",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\nsecretPgpBody\n-----END PGP PRIVATE KEY BLOCK-----",
      "… [9,000 lines omitted] …",
      "orphanBase64KeyBodyLine==",
      "-----END RSA PRIVATE KEY-----",
      "TAIL_FATAL: exit 1",
    ].join("\n");
    const first = redactSensitiveEvidence(raw);
    for (const leaked of [
      "redisSecretPass",
      "gitSecretToken",
      "headerSecretKey99",
      "cookieSecretVal",
      "camelSecretTok",
      "camelPrivKey",
      "jsObjSecret",
      "custom_token_value_123",
      "signatureSecret12345",
      "secretPgpBody",
      "orphanBase64KeyBodyLine",
    ]) {
      expect(first.text).not.toContain(leaked);
    }
    expect(first.text).toContain("HEADER_ERROR: build failed");
    expect(first.text).toContain("TAIL_FATAL: exit 1");
    expect(first.text).toContain("redis://:[REDACTED:PASSWORD]@127.0.0.1:6379/0");
    // Formal idempotence invariant: re-redacting already redacted output produces 0 further matches.
    const second = redactSensitiveEvidence(first.text);
    expect(second.redactedCount).toBe(0);
    expect(second.text).toBe(first.text);
  });

  it("relocates line comments when surrounding lines shift, handles >240 char lines, and marks ambiguous/removed lines stale", () => {
    const longLine = `const payload = "${"a".repeat(280)}";`;
    const lines = [
      "const a = 1;",
      "const b = 2;",
      "}",
      "const c = 3;",
      "}",
      longLine,
      "return a + b + c;",
    ];
    expect(relocateLineComment({ line: 7, lineText: "return a + b + c;" }, lines)).toEqual({
      status: "exact",
      line: 7,
    });
    expect(relocateLineComment({ line: 2, lineText: "return a + b + c;" }, lines)).toEqual({
      status: "relocated",
      line: 7,
    });
    expect(relocateLineComment({ line: 6, lineText: longLine.slice(0, 240) }, lines)).toEqual({
      status: "exact",
      line: 6,
    });
    // Tied distance to "}" at lines 3 and 5 -> stale instead of guessing.
    expect(relocateLineComment({ line: 4, lineText: "}" }, lines)).toEqual({
      status: "stale",
      line: 4,
    });
    expect(relocateLineComment({ line: 2, lineText: "removedFunctionCall();" }, lines)).toEqual({
      status: "stale",
      line: 2,
    });
  });
});
