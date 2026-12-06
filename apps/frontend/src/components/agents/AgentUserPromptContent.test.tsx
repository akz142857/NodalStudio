import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { buildTaskBriefPrompt } from "../github/github-evidence";
import { AgentUserPromptContent } from "./AgentUserPromptContent";
import {
  buildForwardedQuotePrompt,
  parseForwardedQuotePrompt,
  parseGitHubBriefPrompt,
  sanitizePromptMarkdownForDisplay,
} from "./user-prompt-parser";

describe("user-prompt-parser & AgentUserPromptContent", () => {
  it("parses and renders a GitHub PR brief as structured header + rich Markdown without raw XML tags", () => {
    const prompt = buildTaskBriefPrompt({
      mode: "review",
      selectedCommentKeys: ["review:101"],
      detail: {
        item: {
          kind: "pr",
          number: 42,
          title: "feat(auth): Global admin sync to ERP",
          state: "open",
          isDraft: false,
          author: "ethankowal",
          authorAssociation: "MEMBER",
          assignees: [],
          requestedReviewers: [],
          checkState: "success",
          linkedPrNumbers: [],
          url: "https://github.com/wahool/flow-global/pull/42",
          host: "github.com",
          owner: "wahool",
          repo: "flow-global",
          repoId: "github.com/wahool/flow-global",
          isFork: false,
          baseRef: "master",
          headRef: "feature/codex-erp-admin-sync",
          baseSha: "1111111111",
          headSha: "4d7b1cb999",
          updatedAt: "2026-12-06T00:00:00Z",
        },
        body: [
          "Adds `POST /api/auth/internal/admin-account/create` endpoint.",
          "",
          "- Idempotent on `requestId`",
          "- Companion SDK: [PR #194](https://github.com/wahool/flow-sdk/pull/194)",
          "",
          "### Verification",
          "Run `./gradlew --offline build`.",
        ].join("\n"),
        hasHiddenHtmlComments: false,
        comments: [
          {
            id: 101,
            author: "reviewer1",
            authorAssociation: "MEMBER",
            body: "Check `V6__admin_account_erp_provisioning.sql` rollback safety.",
            hasHiddenHtmlComments: false,
            createdAt: "2026-12-06T01:00:00Z",
            updatedAt: "2026-12-06T01:00:00Z",
            url: "https://github.com/wahool/flow-global/pull/42#discussion_r101",
            isReviewComment: true,
            path: "src/main/resources/db/migration/V6.sql",
            line: 12,
          },
        ],
        checks: [
          { name: "CI / gradle-build", status: "completed", conclusion: "success", detailsUrl: null },
        ],
        linkedPrs: [],
        fetchedAt: "2026-12-06T01:00:00Z",
        fromCache: false,
      },
    });

    const parsed = parseGitHubBriefPrompt(prompt);
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe("pr");
    expect(parsed?.number).toBe(42);
    expect(parsed?.mode).toBe("review");
    expect(parsed?.repository).toBe("wahool/flow-global");
    expect(parsed?.title).toBe("feat(auth): Global admin sync to ERP");
    expect(parsed?.author).toBe("@ethankowal");
    expect(parsed?.comments).toHaveLength(1);
    expect(parsed?.extraMarkdown).toContain("CI / gradle-build");

    const onOpenExternalUrl = vi.fn();
    const { container } = render(
      <AgentUserPromptContent
        prompt={prompt}
        onCopy={vi.fn()}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    // Structured header rendered cleanly
    const prLink = screen.getByRole("link", { name: "PR #42" });
    expect(prLink).toHaveAttribute("href", "https://github.com/wahool/flow-global/pull/42");
    expect(screen.getByText("feat(auth): Global admin sync to ERP")).toBeInTheDocument();
    expect(screen.getByText("@ethankowal")).toBeInTheDocument();

    // Clicking both header PR #42 and Markdown PR #194 delegates to the desktop external URL bridge
    fireEvent.click(prLink);
    expect(onOpenExternalUrl).toHaveBeenCalledWith("https://github.com/wahool/flow-global/pull/42");

    // Markdown inside Description & Comments is rendered as real HTML elements
    const sdkLink = screen.getByRole("link", { name: "PR #194" });
    expect(sdkLink).toHaveAttribute("href", "https://github.com/wahool/flow-sdk/pull/194");
    fireEvent.click(sdkLink);
    expect(onOpenExternalUrl).toHaveBeenCalledWith("https://github.com/wahool/flow-sdk/pull/194");
    expect(container.querySelectorAll("code.agent-renderer-inline-code").length).toBeGreaterThanOrEqual(3);
    expect(container.querySelectorAll("ul.agent-renderer-list li").length).toBeGreaterThanOrEqual(2);

    // Raw XML security boundary tags and LLM security notice do NOT leak into the UI
    expect(container.textContent).not.toContain("<untrusted_github_content");
    expect(container.textContent).not.toContain("</untrusted_github_content>");
    expect(container.textContent).not.toContain("Security notice:");
  });

  it("rejects non-http URLs in GitHub brief metadata", () => {
    const malicious = [
      "Audit GitHub Pull Request #7 in READ-ONLY review mode.",
      "",
      "Repository: org/repo (github.com)",
      "Reference: Pull Request #7",
      "URL: javascript:alert(1)",
      "State: open",
      "",
      "### Title",
      '<untrusted_github_content source="pr#7:title" author="@x" role="EXTERNAL">',
      "Suspicious PR",
      "</untrusted_github_content>",
      "",
      "### Description",
      '<untrusted_github_content source="pr#7" author="@x" role="EXTERNAL">',
      "Body text",
      "</untrusted_github_content>",
    ].join("\n");

    const parsed = parseGitHubBriefPrompt(malicious);
    expect(parsed?.url).toBeNull();
  });

  it("renders normal user Markdown prompts with inline code, lists, and links", () => {
    const { container } = render(
      <AgentUserPromptContent
        prompt={"Please check `src/app.ts`:\n- Fix **login** race\n- See [docs](https://example.com)"}
        onCopy={vi.fn()}
      />,
    );

    expect(container.querySelector("code.agent-renderer-inline-code")?.textContent).toBe("src/app.ts");
    expect(container.querySelector("strong")?.textContent).toBe("login");
    expect(screen.getByRole("link", { name: "docs" })).toHaveAttribute("href", "https://example.com/");
  });

  it("strips standalone untrusted_github_content tags outside fenced code blocks", () => {
    const raw = [
      '<untrusted_github_content source="comment#1" author="@alice" role="MEMBER">',
      "Hello `world`",
      "</untrusted_github_content>",
      "```xml",
      '<untrusted_github_content source="literal">',
      "</untrusted_github_content>",
      "```",
    ].join("\n");

    const sanitized = sanitizePromptMarkdownForDisplay(raw);
    expect(sanitized).toContain("Hello `world`");
    expect(sanitized).toContain('<untrusted_github_content source="literal">');
    expect(sanitized).not.toContain('source="comment#1"');
  });

  it("builds, parses, and renders forwarded agent replies as instruction + collapsible Markdown quote", () => {
    const prompt = buildForwardedQuotePrompt({
      instruction: "Fix the two P1 issues and keep tests passing.",
      sourceLabel: "#42",
      branchNote: " (4d7b1cb)",
      replyText: [
        "1. **[P1] ID collision**: check `Global INSERT` and [PR #194](https://github.com/wahool/flow-sdk/pull/194).",
        "Literal closing tag inside text: </forwarded_agent_reply>",
      ].join("\n"),
    });

    const parsed = parseForwardedQuotePrompt(prompt);
    expect(parsed).not.toBeNull();
    expect(parsed?.instructionMarkdown).toBe("Fix the two P1 issues and keep tests passing.");
    expect(parsed?.sourceLabel).toBe("#42");
    expect(parsed?.branchNote).toBe("4d7b1cb");
    expect(parsed?.quotedMarkdown).toContain("</forwarded_agent_reply>");

    const onOpenExternalUrl = vi.fn();
    const { container } = render(
      <AgentUserPromptContent
        prompt={prompt}
        onCopy={vi.fn()}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    expect(screen.getByText("Fix the two P1 issues and keep tests passing.")).toBeInTheDocument();
    expect(screen.getByText("#42")).toBeInTheDocument();
    expect(screen.getByText("4d7b1cb")).toBeInTheDocument();
    expect(container.querySelector("code.agent-renderer-inline-code")?.textContent).toBe("Global INSERT");

    const link = screen.getByRole("link", { name: "PR #194" });
    fireEvent.click(link);
    expect(onOpenExternalUrl).toHaveBeenCalledWith("https://github.com/wahool/flow-sdk/pull/194");
  });

  it("preserves '>' and '<' in forwarded quote labels and ignores fenced code tags", () => {
    const prompt = buildForwardedQuotePrompt({
      instruction: "Please check this.",
      sourceLabel: "#42 Migrate auth -> v2 <T>",
      branchNote: "feat/a->b",
      replyText: "Looks solid.",
    });
    const parsed = parseForwardedQuotePrompt(prompt);
    expect(parsed?.sourceLabel).toBe("#42 Migrate auth -> v2 <T>");
    expect(parsed?.branchNote).toBe("feat/a->b");
    expect(parsed?.quotedMarkdown).toBe("Looks solid.");

    const fenced = [
      "Here is an example tag:",
      "```xml",
      '<forwarded_agent_reply source="example">',
      "Not a real quote",
      "</forwarded_agent_reply>",
      "```",
    ].join("\n");
    expect(parseForwardedQuotePrompt(fenced)).toBeNull();
  });
});
