import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as platform from "../../platform";
import * as evidence from "./ReviewMigrationEvidence";
import { ModelReviewExample } from "./ModelReviewExample";

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true, value(this: HTMLDialogElement) { this.setAttribute("open", ""); },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true, value(this: HTMLDialogElement) { this.removeAttribute("open"); },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("reviews an order migration in memory, including single and batch decisions, with no live integrations", async () => {
  const getPlatform = vi.spyOn(platform, "getPlatform");
  const renderEvidence = vi.spyOn(evidence, "ReviewMigrationEvidence");
  const save = vi.spyOn(Storage.prototype, "setItem");
  const onClose = vi.fn();
  render(<ModelReviewExample onClose={onClose} />);
  expect(await screen.findByText("user_id → public.users.id")).toBeVisible();
  expect(screen.getByText("user_id → public.partners.id")).toBeVisible();
  expect(screen.getByText(/Session only/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Refresh database|Locate in model|Restart comparison/ })).toBeNull();
  expect(button("Complete this round")).toBeDisabled();

  click("High risk");
  const list = within(screen.getByRole("complementary", { name: "Review items" }));
  expect(await list.findByText("Drop foreign key")).toBeVisible();
  expect(list.getByText("Add foreign key")).toBeVisible();
  expect(list.queryByRole("checkbox")).toBeNull();
  expect(button("Defer")).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/Reason for deferral/), { target: { value: "Check old orders" } });
  click("Defer");
  click("Confirm decision");
  await screen.findByText("Recorded for this example only.");
  expect(list.getByRole("button", { name: /Add foreign key/ })).toHaveAttribute("aria-current", "true");
  click("Mark reviewed");
  click("Confirm decision");
  await screen.findByText("Reviewed 1 / 4");
  click("Deferred");
  expect(await list.findByText("Drop foreign key")).toBeVisible();
  expect(list.queryByText("Add foreign key")).toBeNull();
  expect(await screen.findByText(/Recorded reason.*Check old orders/)).toBeVisible();
  click("Mark reviewed");
  click("Confirm decision");
  await screen.findByText("Reviewed 2 / 4");
  click("All");
  fireEvent.click(await screen.findByRole("button", { name: "Select this page" }));
  click("Mark selected structure reviewed (2)");
  expect(screen.getByRole("dialog")).not.toHaveTextContent(/Drop foreign key|Add foreign key/);
  click("Confirm decision");
  await waitFor(() => expect(button("Complete this round")).toBeEnabled());
  click("Complete this round");
  click("Confirm decision");
  expect(await screen.findByText("This round is complete")).toBeVisible();
  click("Decision history");
  expect(await screen.findByText("Check old orders")).toBeVisible();
  click("Reset example");
  expect(await screen.findByText("Reviewed 0 / 4")).toBeVisible();
  click("Decision history");
  expect(await screen.findByText("No matching decisions.")).toBeVisible();
  click("Exit example");
  expect(onClose).toHaveBeenCalledOnce();
  expect(getPlatform).not.toHaveBeenCalled();
  expect(renderEvidence).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it("keeps the whole-round progress while searching for a changed default and resets drafts", async () => {
  render(<ModelReviewExample onClose={vi.fn()} />);
  fireEvent.change(await screen.findByLabelText("Find an item"), { target: { value: "shipping_fee" } });
  expect(await screen.findByText("0.00", { selector: "code" })).toBeVisible();
  expect(screen.getByText("5.00", { selector: "code" })).toBeVisible();
  expect(screen.getByText("Reviewed 0 / 4")).toBeVisible();
  fireEvent.change(screen.getByLabelText(/Reason for deferral/), { target: { value: "Check shipping" } });
  click("Reset example");
  expect(await screen.findByLabelText("Find an item")).toHaveValue("");
  expect(screen.getByLabelText(/Reason for deferral/)).toHaveValue("");
});
