import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { CodeReviewPlatform } from "../../platform/code-review";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import { TerminalMarkdownPreview } from "./TerminalMarkdownPreview";

it("keeps the current Markdown preview visible if a background refresh fails", async () => {
  const file = vi.fn<CodeReviewPlatform["file"]>()
    .mockResolvedValueOnce({ before: null, after: { state: "text", text: "# Project guide" }, evidence: null, indexOnly: false })
    .mockRejectedValueOnce(new Error("Could not refresh"));
  const client = new QueryClient();
  render(<QueryClientProvider client={client}>
    <TerminalMarkdownPreview api={{ file }} document={{ projectId: "docs", path: "guide.md" }} visible />
  </QueryClientProvider>);
  const heading = await screen.findByRole("heading", { name: "Project guide" });

  await act(() => client.refetchQueries({ queryKey: codeReviewKeys.file("docs", "guide.md", false) }));
  expect(await screen.findByRole("status")).toHaveTextContent("Showing the last preview");
  expect(screen.getByRole("heading", { name: "Project guide" })).toBe(heading);
});
