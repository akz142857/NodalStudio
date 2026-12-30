import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { CodeSideBySide } from "./CodeSideBySide";

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
});
afterAll(() => {
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});
afterEach(cleanup);

function start(before: string, after: string) {
  const onReturn = vi.fn();
  const props = { before, after, onReturn, language: [], theme: [], path: "a.txt", comparison: "base → head" };
  const view = render(<CodeSideBySide {...props} />);
  const trigger = screen.getByRole("button", { name: "Side-by-side diff" });
  expect(document.querySelector(".cm-mergeView")).toBeNull();
  trigger.focus();
  fireEvent.click(trigger);
  return { ...view, props, trigger, modal: within(screen.getByRole("dialog")) };
}

it("opens two read-only panes on demand, wraps change navigation and locates the new line", async () => {
  const body = "\nunchanged\n".repeat(10);
  const { modal, props } = start("start" + body + "end", "new" + body + "finish");
  expect(await modal.findByText("1 / 2")).toBeVisible();
  for (const label of ["Before", "After"]) {
    expect(modal.getByRole("textbox", { name: label })).toHaveAttribute("contenteditable", "false");
  }
  fireEvent.click(modal.getByRole("button", { name: "Previous change" }));
  expect(modal.getByText("2 / 2")).toBeVisible();
  fireEvent.click(modal.getByRole("button", { name: "Next change" }));
  expect(modal.getByText("1 / 2")).toBeVisible();
  fireEvent.click(modal.getByRole("button", { name: "Next change" }));
  fireEvent.click(modal.getByText("Go to right-hand line"));
  await waitFor(() => expect(props.onReturn).toHaveBeenCalledWith(21));
  expect(document.querySelector(".cm-mergeView")).toBeNull();
});

it("keeps the dialog open for an IME escape, restores focus on dismiss and closes on a revision change", async () => {
  const { modal, trigger, props, rerender } = start("", "一行");
  await modal.findByText("1 / 1");
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape", isComposing: true });
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(trigger).toHaveFocus();
  fireEvent.click(trigger);
  rerender(<CodeSideBySide {...props} after="new revision" />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(props.onReturn).not.toHaveBeenCalled();
});

it("locates line one after deleting the entire document", async () => {
  const { modal, props } = start("removed\n", "");
  await modal.findByText("1 / 1");
  fireEvent.click(modal.getByText("Go to right-hand line"));
  await waitFor(() => expect(props.onReturn).toHaveBeenCalledWith(1));
});
