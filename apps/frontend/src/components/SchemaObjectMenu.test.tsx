import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SchemaObjectMenu } from "./SchemaObjectMenu";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.style.removeProperty("zoom");
});
it("keeps a zoomed context menu within the viewport near the bottom-right edge", () => {
  document.body.style.zoom = "1.1";
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 264.5, 140.25));
  render(<SchemaObjectMenu x={window.innerWidth - 2} y={window.innerHeight - 2} name="public.orders" actions={[{ label: "Locate", run: vi.fn() }]} onClose={vi.fn()} />);
  const menu = screen.getByRole("menu");
  const left = Number.parseFloat(menu.style.left) * 1.1;
  const top = Number.parseFloat(menu.style.top) * 1.1;
  expect(left + 264.5).toBeCloseTo(window.innerWidth - 6.6);
  expect(top + 140.25).toBeCloseTo(window.innerHeight - 6.6);
  expect(screen.getByRole("menuitem")).toHaveFocus();
});

it("keeps related menus open for a late scroll event and closes once the trigger moves", () => {
  const onClose = vi.fn();
  render(<div><button>Actions</button></div>);
  const anchor = screen.getByRole("button", { name: "Actions" });
  const bounds = vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 100, 30, 20));
  render(<SchemaObjectMenu anchor={anchor} name="Table" actions={[{ label: "Locate", run: vi.fn() }]} onClose={onClose} />);
  fireEvent.scroll(anchor.parentElement!);
  expect(onClose).not.toHaveBeenCalled();
  bounds.mockReturnValue(new DOMRect(40, 80, 30, 20));
  fireEvent.scroll(anchor.parentElement!);
  expect(onClose).toHaveBeenCalledExactlyOnceWith(false);
});

it("activates enabled menu actions with Enter and skips disabled commands", () => {
  const run = vi.fn(), onClose = vi.fn();
  render(<SchemaObjectMenu x={20} y={20} name="Databases" actions={[
    { label: "Unavailable", disabled: true, run: vi.fn() }, { label: "Manage", run },
  ]} onClose={onClose} />);
  expect(screen.getByRole("menuitem", { name: "Manage" })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Enter", isComposing: true });
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Enter", keyCode: 229 });
  expect(run).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Enter" });
  expect(run).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledWith(true);
});
