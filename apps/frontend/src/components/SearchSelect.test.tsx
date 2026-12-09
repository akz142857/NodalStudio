import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SearchSelect } from "./SearchSelect";

const options = Array.from({ length: 50 }, (_, index) => ({ value: `table_${index}`, label: `Table ${index}` }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.style.removeProperty("zoom");
});

it("anchors to a fractional-width input at UI zoom and stays on the same side while filtering", () => {
  document.body.style.zoom = "1.1";
  vi.stubGlobal("innerWidth", 1000);
  vi.stubGlobal("innerHeight", 640);
  render(<SearchSelect label="Source Table" value="" options={options} onChange={vi.fn()} />);
  const input = screen.getByRole("combobox");
  const bounds = vi.spyOn(input, "getBoundingClientRect").mockReturnValue(new DOMRect(110, 400, 363.55, 33));
  fireEvent.focus(input);
  const popup = screen.getByRole("listbox").parentElement!;
  expect(Number.parseFloat(popup.style.width)).toBeCloseTo(330.5);
  expect(Number.parseFloat(popup.style.left)).toBeCloseTo(100);
  expect(popup.style.bottom).not.toBe("auto");

  fireEvent.change(input, { target: { value: "Table 49" } });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(popup.style.bottom).not.toBe("auto");
  expect(Number.parseFloat(popup.style.width)).toBeCloseTo(330.5);

  bounds.mockReturnValue(new DOMRect(110, 100, 363.55, 33));
  fireEvent.resize(window);
  expect(popup.style.top).not.toBe("auto");
  expect(popup.style.bottom).toBe("auto");
});

it("reveals the highlighted option by scrolling the list while leaving the popup open", () => {
  render(<SearchSelect label="Source Table" value="" options={options} onChange={vi.fn()} />);
  const input = screen.getByRole("combobox");
  fireEvent.focus(input);
  const list = screen.getByRole("listbox");
  Object.defineProperty(list, "clientHeight", { value: 40 });
  const third = within(list).getByRole("option", { name: "Table 2" });
  vi.spyOn(third, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 40, 100, 20));

  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(input).toHaveAttribute("aria-activedescendant", third.id);
  expect(list.scrollTop).toBe(20);
  fireEvent.scroll(list);
  expect(input).toHaveAttribute("aria-expanded", "true");
});

it("ignores scroll notifications until the anchor actually moves", () => {
  render(<SearchSelect label="Source Table" value="" options={options} onChange={vi.fn()} />);
  const input = screen.getByRole("combobox");
  const bounds = vi.spyOn(input, "getBoundingClientRect").mockReturnValue(new DOMRect(110, 100, 330, 33));
  fireEvent.focus(input);

  fireEvent.scroll(document.body);
  expect(input).toHaveAttribute("aria-expanded", "true");

  bounds.mockReturnValue(new DOMRect(110, 80, 330, 33));
  fireEvent.scroll(document.body);
  expect(input).toHaveAttribute("aria-expanded", "false");
});

it("restores input focus after a scrollbar gesture without clearing the search", () => {
  render(<SearchSelect label="Source Table" value="" options={options} onChange={vi.fn()} />);
  const input = screen.getByRole("combobox");
  act(() => input.focus());
  fireEvent.change(input, { target: { value: "Table" } });
  fireEvent.pointerDown(screen.getByRole("listbox"));
  act(() => input.blur());
  expect(input).toHaveAttribute("aria-expanded", "true");

  fireEvent.pointerUp(window);
  expect(input).toHaveFocus();
  expect(input).toHaveValue("Table");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input).toHaveAttribute("aria-expanded", "false");
});


it("shows the selected source details and treats the trailing action as an explicit choice", () => {
  const add = vi.fn();
  const onChange = vi.fn();
  render(<SearchSelect label="Database" value="orders" variant="database" showSelectedDetail
    options={[{ label: "orders.db", value: "orders", detail: "SQLite" }]}
    trailingAction={{ label: "New Connection…", run: add }} onChange={onChange} />);
  const field = screen.getByRole("combobox", { name: "Database" });
  expect(field).toHaveValue("orders.db · SQLite");

  fireEvent.focus(field);
  fireEvent.change(field, { target: { value: "no match" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(add).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "ArrowDown" });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(add).toHaveBeenCalledTimes(1);
  expect(onChange).not.toHaveBeenCalled();
  expect(field).toHaveAttribute("aria-expanded", "false");
});
