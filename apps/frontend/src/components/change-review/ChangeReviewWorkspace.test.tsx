import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeReviewWorkspace } from "./ChangeReviewWorkspace";
import type { NodalStudioPlatform } from "../../platform";
import { WebPlatform } from "../../platform/web-platform";
import type { ChangeReviewWorkspace as Workspace } from "../../platform/change-review-types";
const item = { key: "note:1", kind: "annotation", title: "app.payments", object: { kind: "table" as const, schema: "app", name: "payments" }, reason: "supportChanged", before: { description: "Every payment has an order" }, after: { nullable: true }, evidence: "e1", status: "open", note: "", actions: ["confirm", "defer", "archive"] };
const base: Workspace = { pendingCount: 1, impactCount: 1, structureCount: 0, total: 1, nextCursor: null, sourceId: "source", roundId: "round", baseline: "before", target: "after", baselineAt: "2026-10-24T00:00:00Z", targetAt: "2026-10-24T01:00:00Z", revision: "v1", initialized: true, completed: false, identityChanged: false, items: [item], events: [], coverage: "observedMetadataOnly" };
function setup(data = base) {
  const platform: NodalStudioPlatform = new WebPlatform();
  const load = vi.spyOn(platform, "getChangeReview").mockResolvedValue(structuredClone(data));
  const save = vi.spyOn(platform, "applyChangeReview").mockResolvedValue({ ...data, revision: "v2", items: [] });
  const changed = vi.fn().mockResolvedValue(undefined);
  render(<ChangeReviewWorkspace platform={platform} sourceId="source" revision="1" onChanged={changed} onLocate={vi.fn()} onRefresh={vi.fn()} />);
  return { load, save, changed };
}
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.setAttribute("open", ""); } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.removeAttribute("open"); } });
});
afterEach(() => vi.restoreAllMocks());
describe("current change review", () => {
  it("keeps local review available while live capture is disabled", async () => {
    const platform: NodalStudioPlatform = new WebPlatform();
    const load = vi.spyOn(platform, "getChangeReview").mockResolvedValue({ ...base, coverage: "captureFailed" });
    render(<ChangeReviewWorkspace platform={platform} sourceId="source" revision="1" onChanged={vi.fn()} onLocate={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "Retry capture" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Refresh database" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Reload review" }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  });
  it("points to structure changes when the business impact view is empty", async () => {
    const { load, save } = setup({ ...base, impactCount: 0, structureCount: 1, total: 0, items: [] });
    expect(await screen.findByText("No business impact items in this round.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "View structure changes" }));
    await waitFor(() => expect(load).toHaveBeenCalledWith("source", expect.objectContaining({ view: "structure" })));
    expect(save).not.toHaveBeenCalled();
  });
  it("requires an explicit preview and saves edited text against the displayed revision", async () => {
    const { save } = setup();
    const field = await screen.findByLabelText("Description to confirm (keep or revise)");
    fireEvent.change(field, { target: { value: "A payment may precede an order" } });
    expect(screen.getByRole("button", { name: "Complete this round" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm this description" }));
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ revision: "v1", text: "A payment may precede an order", action: "confirm", itemKey: "note:1" }), expect.objectContaining({ view: "impact" })));
    expect(await screen.findByText("Decision saved locally.")).toBeVisible();
  });
  it("retains a draft after a conflict and does not claim it was saved", async () => {
    const { save } = setup(); save.mockRejectedValue(new Error("Review evidence changed"));
    fireEvent.change(await screen.findByLabelText("Description to confirm (keep or revise)"), { target: { value: "my retained draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm this description" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    await screen.findAllByText(/Review evidence changed/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Description to confirm (keep or revise)")).toHaveValue("my retained draft");
    expect(screen.queryByText("Decision saved locally.")).not.toBeInTheDocument();
  });
  it("requires a reason for deferral and blocks completion", async () => {
    setup(); await screen.findByText("app.payments", { selector: "h3" });
    expect(screen.getByRole("button", { name: "Defer" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Reason for deferral or archival"), { target: { value: "Check checkout flow" } });
    fireEvent.click(screen.getByRole("button", { name: "Defer" }));
    expect(screen.getByText("Check checkout flow", { selector: ".review-preview-text" })).toBeVisible();
  });
  it("never submits a description over a pending reason, or archives over a revised draft", async () => {
    const { save } = setup();
    const field = await screen.findByLabelText("Description to confirm (keep or revise)");
    const reason = screen.getByLabelText("Reason for deferral or archival");
    const confirm = screen.getByRole("button", { name: "Confirm this description" });
    const archive = screen.getByRole("button", { name: "Archive statement" });
    fireEvent.change(reason, { target: { value: "Verify billing policy" } });
    expect(archive).toBeEnabled();
    fireEvent.change(field, { target: { value: "Payment before ordering" } });
    expect(confirm).toBeDisabled();
    expect(archive).toBeDisabled();
    expect(screen.getByText(/move or clear the reason/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Defer" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Verify billing policy");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(reason).toHaveValue("Verify billing policy");
    expect(field).toHaveValue("Payment before ordering");
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(reason, { target: { value: "" } });
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      action: "confirm", text: "Payment before ordering",
    }), expect.anything()));
  });
  it("keeps a successful save separate from a failed model refresh", async () => {
    const { save, changed } = setup(); changed.mockRejectedValue(new Error("refresh failed"));
    await screen.findByLabelText("Description to confirm (keep or revise)");
    fireEvent.click(screen.getByRole("button", { name: "Confirm this description" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    expect(await screen.findByText(/Saved, but the model view could not refresh/)).toBeVisible();
    changed.mockResolvedValue(undefined); fireEvent.click(screen.getByRole("button", { name: "Retry view refresh" }));
    await waitFor(() => expect(screen.queryByText(/Saved, but the model view could not refresh/)).not.toBeInTheDocument());
    expect(save).toHaveBeenCalledTimes(1);
  });
  it("does not initialize or confirm anything just by opening the page", async () => {
    const { save } = setup({ ...base, initialized: false, baseline: null });
    expect(await screen.findByRole("button", { name: "Establish starting point" })).toBeVisible();
    expect(save).not.toHaveBeenCalled();
  });
  it("loads subsequent pages from the server and uses the global pending count", async () => {
    const { load } = setup({ ...base, items: [], total: 75, nextCursor: "cursor-1", pendingCount: 75 });
    await screen.findByText(/Matches：75/);
    expect(screen.getByRole("button", { name: "Complete this round" })).toBeDisabled();
    load.mockResolvedValue({ ...base, items: [{ ...item, title: "page two" }], total: 75, nextCursor: null, pendingCount: 75 });
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await screen.findByText("page two", { selector: "h3" });
    expect(load).toHaveBeenLastCalledWith("source", expect.objectContaining({ cursor: "cursor-1", limit: 50 }));
    expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith("source", expect.objectContaining({ cursor: undefined })));
  });
  it("previews only explicitly selected structure keys and clears selection on page change", async () => {
    const { load, save } = setup(); await screen.findByText("app.payments", { selector: "h3" });
    const structure = { ...item, key: "structure:1", title: "added_column", kind: "structure", risk: "low" as const, actions: ["seen", "defer"] };
    load.mockResolvedValue({ ...base, items: [structure], structureCount: 51, total: 51, nextCursor: "more", pendingCount: 52 });
    fireEvent.click(screen.getByRole("button", { name: "All structure changes (0)" }));
    await screen.findByLabelText("Select added_column");
    fireEvent.click(screen.getByRole("button", { name: "Select this page" }));
    fireEvent.click(screen.getByRole("button", { name: "Mark selected structure reviewed (1)" }));
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ action: "seenBatch", itemKeys: ["structure:1"], itemKey: null }), expect.objectContaining({ view: "structure" })));
  });
  it("restores the selected archived event with explicit pending-review wording", async () => {
    const { load, save } = setup(); await screen.findByText("app.payments", { selector: "h3" });
    load.mockResolvedValue({ ...base, items: [], events: [{ id: "archive-1", at: base.targetAt, action: "archive", item, text: "retired", restorable: true }], total: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Decision history" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore archived statement" }));
    expect(screen.getByText(/Old confirmation is not restored/)).toBeVisible();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ action: "restore", itemKey: "archive-1" }), expect.anything()));
  });
  it("discards only the restored item's stale draft after a successful restore", async () => {
    const { load, save } = setup();
    fireEvent.change(await screen.findByLabelText("Description to confirm (keep or revise)"), { target: { value: "obsolete unsaved draft" } });
    load.mockResolvedValue({ ...base, items: [], events: [{ id: "archive-1", at: base.targetAt, action: "archive", item, text: "retired elsewhere", restorable: true }] });
    fireEvent.click(screen.getByRole("button", { name: "Decision history" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore archived statement" }));
    save.mockResolvedValue({ ...base, revision: "v2", items: [], events: [] });
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    await screen.findByText("Decision saved locally.");
    load.mockResolvedValue({ ...base, revision: "v2" });
    fireEvent.click(screen.getByRole("button", { name: "Business impact (1)" }));
    expect(await screen.findByLabelText("Description to confirm (keep or revise)")).toHaveValue("Every payment has an order");
  });
  it("clears a confirmed draft so later server text is not replaced by an older edit", async () => {
    const { load } = setup();
    fireEvent.change(await screen.findByLabelText("Description to confirm (keep or revise)"), { target: { value: "previously confirmed edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm this description" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    await screen.findByText("Decision saved locally.");
    load.mockResolvedValue({ ...base, revision: "v3", items: [{ ...item, before: { description: "new externally edited statement" } }] });
    fireEvent.click(screen.getByRole("button", { name: "Reload review" }));
    expect(await screen.findByLabelText("Description to confirm (keep or revise)")).toHaveValue("new externally edited statement");
  });

  it("returns to page one when the evidence-bound server cursor expires", async () => {
    const { load } = setup({ ...base, nextCursor: "expired" }); await screen.findByText("app.payments", { selector: "h3" });
    load.mockRejectedValueOnce(new Error("Review page expired. Return to the first page.")).mockResolvedValue({ ...base, revision: "v2", nextCursor: null });
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith("source", expect.objectContaining({ cursor: undefined })));
    expect(await screen.findByText("app.payments", { selector: "h3" })).toBeVisible();
  });


  it("scopes reasons to the selected item, comparison evidence and restart separately", async () => {
    const second = { ...item, key: "other", title: "app.orders" };
    const { load } = setup();
    const reason = "Reason for deferral or archival";
    fireEvent.change(await screen.findByLabelText(reason), { target: { value: "Only for payments" } });
    load.mockResolvedValue({ ...base, items: [second] });
    fireEvent.change(screen.getByLabelText("Find an item"), { target: { value: "orders" } });
    await screen.findByText(second.title, { selector: "h3" });
    expect(screen.getByLabelText(reason)).toHaveValue("");
    expect(screen.getByRole("button", { name: "Defer" })).toBeDisabled();
    expect(screen.getByLabelText("Reason")).toHaveValue("");
    load.mockResolvedValue(base);
    fireEvent.change(screen.getByLabelText("Find an item"), { target: { value: "" } });
    expect(await screen.findByLabelText(reason)).toHaveValue("Only for payments");
    load.mockResolvedValue({ ...base, revision: "v2", items: [{ ...item, evidence: "e2" }] });
    fireEvent.click(screen.getByRole("button", { name: "Reload review" }));
    await waitFor(() => expect(screen.getByLabelText(reason)).toHaveValue(""));
  });

  it("distinguishes same-name foreign keys and excludes high-risk operations from batch decisions", async () => {
    const make = (key: string, operationType: "dropForeignKey" | "addForeignKey", risk: "high" | "low") => ({
      ...item, key, title: "app.orders.owner_fk", kind: "structure", operationType, reason: operationType,
      before: null, after: null, risk, actions: ["seen", "defer"],
    });
    const { load, save } = setup();
    await screen.findByText("app.payments", { selector: "h3" });
    load.mockResolvedValue({ ...base, items: [make("removed", "dropForeignKey", "high"),
      make("new", "addForeignKey", "high"), { ...make("extra", "addForeignKey", "low"), title: "app.orders.extra" }],
      structureCount: 3, total: 3, pendingCount: 3, structureRiskSummary: {high:2,medium:0,low:1,informational:0} });
    fireEvent.click(screen.getByRole("button", { name: "All structure changes (0)" }));
    const list = within(await screen.findByRole("complementary", { name: "Review items" }));
    expect(list.getByText("Drop foreign key")).toBeVisible();
    expect(list.getAllByText("Add foreign key")).toHaveLength(2);
    expect(list.getAllByRole("checkbox")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Select this page" }));
    fireEvent.click(screen.getByRole("button", { name: "Mark selected structure reviewed (1)" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("app.orders.extra");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("owner_fk");
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ itemKeys: ["extra"] }), expect.anything()));
  });

  it("binds filters to the server request and moves to the next unhandled item after review", async () => {
    const { load, save } = setup();
    const structure = { ...item, kind: "structure", title: "app.orders.status", key: "field", risk: "high" as const,
      operationType: "alterColumn" as const, reason: "alterColumn", before: { defaultValue: "0" }, after: { defaultValue: "1" }, actions: ["seen", "defer"] };
    const second = { ...structure, key: "second", title: "app.orders.active" };
    const round = { ...base, items: [structure, second], structureCount: 2, impactCount: 0, pendingCount: 2, total: 2 };
    await screen.findByText("app.payments", { selector: "h3" });
    load.mockResolvedValue(round);
    fireEvent.click(screen.getByRole("button", { name: "All structure changes (0)" }));
    fireEvent.click(await screen.findByRole("button", { name: "High risk" }));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith("source", expect.objectContaining({ risk: "high", cursor: undefined })));
    expect(await screen.findByText("app.orders.status", { selector: "h3" })).toBeVisible();
    save.mockResolvedValue({ ...round, revision: "v2", pendingCount: 1, items: [{ ...structure, status: "resolved" }, second] });
    fireEvent.click(screen.getByRole("button", { name: "Mark reviewed" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("app.orders.status");
    fireEvent.click(screen.getByRole("button", { name: "Confirm decision" }));
    await screen.findByText("app.orders.active", { selector: "h3" });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ action: "seen", itemKey: "field" }), expect.objectContaining({ risk: "high" }));
    fireEvent.click(screen.getByRole("button", { name: "Deferred" }));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith("source", expect.objectContaining({status: "deferred", risk: undefined})));
  });

  it("invalidates an open confirmation when refreshed evidence changes under it", async () => {
    const { load, save } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm this description" }));
    load.mockResolvedValue({ ...base, revision: "v2", items: [{ ...item, evidence: "different" }] });
    fireEvent.click(screen.getByRole("button", { name: "Reload review" }));
    expect(await screen.findByText(/Evidence changed/)).toBeVisible();
    const confirm = screen.getByRole("button", { name: "Confirm decision" });
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(save).not.toHaveBeenCalled();
  });

  it("shows a missing column in a read-only baseline and keeps the current draft", async () => {
    const { load, save } = setup();
    await screen.findByText("app.payments", { selector: "h3" });
    load.mockResolvedValue({ ...base, items: [{ ...item, kind: "structure", key: "old-field", operationType: "dropColumn",
      reason: "dropColumn", title: "app.orders.status", object: { kind: "column", schema: "app.orders", name: "status" },
      before: { formattedType: "varchar(24)" }, after: null, risk: "high", actions: ["seen", "defer"] }] });
    fireEvent.click(screen.getByRole("button", { name: "All structure changes (0)" }));
    const note = await screen.findByLabelText(/Reason for deferral/);
    fireEvent.change(note, { target: { value: "Check old reports" } });
    expect(screen.queryByRole("button", { name: "Locate in model" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View baseline definition" }));
    const dialog = screen.getByRole("dialog", { name: /Read-only/ });
    expect(dialog).toHaveTextContent("varchar(24)");
    fireEvent.click(within(dialog).getByRole("button", { name: "Back to review" }));
    expect(note).toHaveValue("Check old reports");
    expect(save).not.toHaveBeenCalled();
  });

  it("requires capture coverage to start, restart or complete a review", async () => {
    const { load, save } = setup({ ...base, initialized: false, coverage: "legacyCoverageUnknown", blockedCoverage: true });
    expect(await screen.findByRole("button", { name: "Establish starting point" })).toBeDisabled();
    load.mockResolvedValue({ ...base, items: [], pendingCount: 0, coverage: "captureFailed", blockedCoverage: true });
    fireEvent.click(screen.getByRole("button", { name: "Reload review" }));
    expect(await screen.findByRole("button", { name: "Complete this round" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "New project" } });
    expect(screen.getByRole("button", { name: "Restart comparison" })).toBeDisabled();
    expect(save).not.toHaveBeenCalled();
  });
});
