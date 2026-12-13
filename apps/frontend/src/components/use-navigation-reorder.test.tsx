import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAVIGATION_ORDER_KEYS } from "../platform/workspace-records";
import { normalizeNavigationOrder, readNavigationOrder } from "../platform/navigation-order";
import { IconButton } from "./IconButton";
import { navigationReorderFeedbackEvent, useNavigationReorder } from "./use-navigation-reorder";

function Navigation({ select }: { select: (item: string) => void }) {
  const { order, reorderProps } = useNavigationReorder("modes", "horizontal", ["code", "agents", "terminal", "database"]);
  return <div role="group" aria-label="Modes" {...reorderProps}>
    {order.map((item) => <button key={item} data-navigation-item={item} onClick={() => select(item)}>{item}</button>)}
  </div>;
}

function ActivityRail({ group, second }: { group: "code" | "agents"; second: "files" | "sessions" }) {
  const { order, reorderProps } = useNavigationReorder(group, "vertical", ["projects", second]);
  return <nav aria-label="Tools" {...reorderProps}>
    {order.map((item) => <IconButton key={item} data-navigation-item={item} icon="folder" label={item} />)}
  </nav>;
}

function mount() {
  const select = vi.fn();
  render(<Navigation select={select} />);
  const group = screen.getByRole("group", { name: "Modes" });
  const buttons = () => within(group).getAllByRole("button");
  vi.spyOn(group, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 40));
  buttons().forEach((button, index) => {
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(index * 100, 0, 100, 40));
  });
  const code = within(group).getByRole("button", { name: "code" });
  const pointer = { pointerId: 1, button: 0, isPrimary: true, clientX: 50, clientY: 20 };
  const press = () => fireEvent.pointerDown(code, pointer);
  const move = (clientX: number, clientY = pointer.clientY) => fireEvent.pointerMove(window, { ...pointer, clientX, clientY });
  const release = (clientX: number, clientY = pointer.clientY) => fireEvent.pointerUp(window, { ...pointer, clientX, clientY });
  const order = () => buttons().map((button) => button.textContent);
  return { select, group, code, press, move, release, order };
}

describe("navigation reordering", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("applies a held drag only on release, retains the hidden slot, and suppresses the release click", async () => {
    const { select, group, code, press, move, release, order } = mount();
    localStorage.setItem(NAVIGATION_ORDER_KEYS.agents, JSON.stringify({ items: ["sessions", "projects"], savedAt: 1 }));
    press();
    void act(() => { vi.advanceTimersByTime(349); });
    expect(group).not.toHaveAttribute("data-navigation-dragging");
    void act(() => { vi.advanceTimersByTime(1); });
    expect(group).toHaveAttribute("data-navigation-dragging", "ready");
    expect(code).toHaveAttribute("data-navigation-drag-source");
    move(53);
    expect(group).toHaveAttribute("data-navigation-dragging", "ready");
    move(270);
    expect(group).toHaveAttribute("data-navigation-dragging", "moving");
    void act(() => { vi.advanceTimersByTime(20); });
    expect(within(group).getByRole("button", { name: "database" })).toHaveAttribute("data-navigation-drop", "before");
    expect(order()).toEqual(["code", "agents", "terminal", "database"]);
    expect(readNavigationOrder("modes")).toBeNull();

    await act(async () => {
      release(270);
      await Promise.resolve();
    });
    fireEvent.click(code, { detail: 1 });
    expect(select).not.toHaveBeenCalled();
    expect(order()).toEqual(["agents", "terminal", "code", "database"]);
    expect(normalizeNavigationOrder("modes", localStorage.getItem(NAVIGATION_ORDER_KEYS.modes)))
      .toEqual(["agents", "terminal", "code", "explore", "database", "docs"]);
    expect(normalizeNavigationOrder("agents", readNavigationOrder("agents"))).toEqual(["sessions", "projects"]);
  });

  it("allows moderate drift through the hold and suppresses clicks after a larger early drag", () => {
    const { select, group, code, press, move, release, order } = mount();
    press();
    void act(() => { vi.advanceTimersByTime(200); });
    move(57);
    void act(() => { vi.advanceTimersByTime(150); });
    expect(group).toHaveAttribute("data-navigation-dragging", "ready");
    move(270);
    release(270);
    fireEvent.click(code, { detail: 1 });
    expect(order()).toEqual(["agents", "terminal", "code", "database"]);

    press();
    move(65);
    void act(() => { vi.advanceTimersByTime(350); });
    expect(group).not.toHaveAttribute("data-navigation-dragging");
    release(65);
    fireEvent.click(code, { detail: 1 });
    expect(select).not.toHaveBeenCalled();
  });

  it("measures items once, coalesces pointer moves and can undo the completed reorder", () => {
    const { group, code, press, move, release, order } = mount();
    const terminal = within(group).getByRole("button", { name: "terminal" });
    const measure = vi.spyOn(terminal, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 0, 100, 40));
    const animate = vi.fn();
    Object.defineProperty(code, "animate", { value: animate });
    const frames = vi.spyOn(window, "requestAnimationFrame");
    const feedback = vi.fn();
    window.addEventListener(navigationReorderFeedbackEvent, feedback);
    try {
      press();
      void act(() => { vi.advanceTimersByTime(350); });
      expect(measure).toHaveBeenCalledOnce();
      for (let x = 260; x < 280; x++) move(x);
      expect(frames).toHaveBeenCalledOnce();
      void act(() => { vi.advanceTimersByTime(20); });
      expect(measure).toHaveBeenCalledOnce();
      expect(terminal.style.getPropertyValue("--navigation-preview-translate")).toBe("-100px 0");
      release(270);
      expect(order()).toEqual(["agents", "terminal", "code", "database"]);
      expect(animate).toHaveBeenCalledOnce();
      const announced = feedback.mock.calls[0][0] as CustomEvent<unknown>;
      expect(announced.detail).toMatchObject({ label: "code", position: 3, count: 4 });
      expect(fireEvent.keyDown(code, { key: "z", metaKey: true })).toBe(false);
      expect(order()).toEqual(["code", "agents", "terminal", "database"]);
      expect(fireEvent.keyDown(code, { key: "z", metaKey: true })).toBe(true);
    } finally {
      window.removeEventListener(navigationReorderFeedbackEvent, feedback);
      frames.mockRestore();
    }
  });

  it("keeps a short click and cancels a drag on Escape or release outside its bar", () => {
    const { select, group, code, press, move, release, order } = mount();
    press();
    release(50);
    fireEvent.click(code, { detail: 1 });
    expect(select).toHaveBeenCalledExactlyOnceWith("code");

    press();
    void act(() => { vi.advanceTimersByTime(350); });
    move(270);
    fireEvent.keyDown(window, { key: "Escape" });
    release(270);
    fireEvent.click(code, { detail: 1 });

    press();
    void act(() => { vi.advanceTimersByTime(350); });
    move(270, 150);
    release(270, 150);
    expect(group).not.toHaveAttribute("data-navigation-dragging");
    expect(order()).toEqual(["code", "agents", "terminal", "database"]);
    expect(readNavigationOrder("modes")).toBeNull();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it.each([["code", "files"], ["agents", "sessions"]] as const)("starts and stops the same long-press feedback on the %s tool rail", (group, second) => {
    render(<ActivityRail group={group} second={second} />);
    const rail = screen.getByRole("navigation", { name: "Tools" });
    const projects = within(rail).getByRole("button", { name: "projects" });
    const target = within(rail).getByRole("button", { name: second });
    const animate = vi.fn();
    Object.defineProperty(projects, "animate", { value: animate });
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 44, 600));
    vi.spyOn(projects, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 44, 42));
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 44, 44, 42));
    const pointer = { pointerId: 1, button: 0, isPrimary: true, clientX: 22, clientY: 22 };

    fireEvent.pointerDown(projects, pointer);
    void act(() => { vi.advanceTimersByTime(350); });
    expect(rail).toHaveAttribute("data-navigation-reorder", "vertical");
    expect(rail).toHaveAttribute("data-navigation-dragging", "ready");
    fireEvent(projects, new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1, pointerType: "touch" }));
    expect(rail).toHaveAttribute("data-navigation-dragging", "ready");
    fireEvent.pointerMove(window, { ...pointer, clientY: 500 });
    void act(() => { vi.advanceTimersByTime(20); });
    expect(target).not.toHaveAttribute("data-navigation-drop");
    fireEvent.pointerUp(window, { ...pointer, clientY: 500 });
    expect(within(rail).getAllByRole("button")).toEqual([projects, target]);
    expect(animate).toHaveBeenCalledOnce();

    fireEvent.pointerDown(projects, pointer);
    void act(() => { vi.advanceTimersByTime(350); });
    fireEvent.pointerMove(window, { ...pointer, clientY: 80 });
    expect(rail).toHaveAttribute("data-navigation-dragging", "moving");
    void act(() => { vi.advanceTimersByTime(20); });
    expect(target).toHaveAttribute("data-navigation-drop", "after");
    fireEvent.pointerUp(window, { ...pointer, clientY: 80 });
    expect(rail).not.toHaveAttribute("data-navigation-dragging");
    expect(within(rail).getAllByRole("button")).toEqual([target, projects]);
  });

  it("supports dropping a dragged mode onto an external stash target without reordering", () => {
    const onDragStateChange = vi.fn();
    const onDrop = vi.fn();
    let stashEl: HTMLButtonElement | null = null;

    function DockWithStash() {
      const { order, reorderProps } = useNavigationReorder("modes", "horizontal", ["code", "agents", "terminal", "database"], true, {
        getElement: () => stashEl,
        canDrop: () => true,
        onDragStateChange,
        onDrop,
      });
      return (
        <div>
          <div role="group" aria-label="Modes" {...reorderProps}>
            {order.map((item) => <button key={item} data-navigation-item={item}>{item}</button>)}
          </div>
          <button ref={(el) => { stashEl = el; }} type="button" aria-label="Stash target">stash</button>
        </div>
      );
    }

    render(<DockWithStash />);
    const group = screen.getByRole("group", { name: "Modes" });
    const buttons = within(group).getAllByRole("button");
    vi.spyOn(group, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 40));
    buttons.forEach((button, index) => {
      vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(index * 100, 0, 100, 40));
    });
    const stashButton = screen.getByRole("button", { name: "Stash target" });
    vi.spyOn(stashButton, "getBoundingClientRect").mockReturnValue(new DOMRect(420, 0, 44, 40));

    const database = within(group).getByRole("button", { name: "database" });
    const pointer = { pointerId: 1, button: 0, isPrimary: true, clientX: 350, clientY: 20 };

    fireEvent.pointerDown(database, pointer);
    void act(() => { vi.advanceTimersByTime(350); });
    expect(onDragStateChange).toHaveBeenLastCalledWith({ dragging: true, sourceId: "database", overTarget: false });

    fireEvent.pointerMove(window, { ...pointer, clientX: 435, clientY: 20 });
    void act(() => { vi.advanceTimersByTime(20); });
    expect(onDragStateChange).toHaveBeenLastCalledWith({ dragging: true, sourceId: "database", overTarget: true });

    fireEvent.pointerUp(window, { ...pointer, clientX: 435, clientY: 20 });
    expect(onDrop).toHaveBeenCalledWith("database", "database");
    expect(onDragStateChange).toHaveBeenLastCalledWith({ dragging: false, overTarget: false });
    expect(readNavigationOrder("modes")).toBeNull();
  });
});
