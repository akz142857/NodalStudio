import { render, screen } from "@testing-library/react";
import { createPortal } from "react-dom";
import { expect, it } from "vitest";

function expectCorrectionsOff(field: HTMLElement) {
  expect(field).toHaveAttribute("autocorrect", "off");
  expect(field).toHaveAttribute("autocapitalize", "off");
  expect(field).toHaveAttribute("spellcheck", "false");
}

it("disables native corrections before an auto-focused field's own focus handler runs", () => {
  let correction: string | null = null;
  render(<input autoFocus autoComplete="username" defaultValue="app"
    onFocus={event => { correction = event.currentTarget.getAttribute("autocorrect"); }} />);
  const field = screen.getByRole("textbox");
  expect(correction).toBe("off");
  expectCorrectionsOff(field);
  expect(field).toHaveValue("app");
  expect(field).toHaveAttribute("autocomplete", "username");
});

it("covers dynamically mounted portal fields and editors without changing completion hints", () => {
  render(createPortal(<>
    <input type="search" />
    <textarea />
    <div contentEditable="plaintext-only" role="textbox" aria-label="Editor" tabIndex={0} aria-autocomplete="list" />
  </>, document.body));
  for (const field of [screen.getByRole("searchbox"), ...screen.getAllByRole("textbox")]) {
    field.focus();
    expectCorrectionsOff(field);
  }
  expect(screen.getByRole("textbox", { name: "Editor" })).toHaveAttribute("aria-autocomplete", "list");
});
