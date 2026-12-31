import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useTerminalSidebar } from "./terminal-sidebar";

const key = "nodalstudio:terminal:hosts-expanded";
afterEach(() => localStorage.removeItem(key));

it("starts with an empty host rail and remembers an explicit desktop choice", () => {
  const { result, unmount } = renderHook(useTerminalSidebar);
  act(() => result.current[2]("empty"));
  expect(result.current[0]).toBe(false);
  act(() => result.current[1](open => !open));
  expect(result.current[0]).toBe(true);
  act(() => result.current[2]("compact"));
  expect(result.current[0]).toBe(false);
  act(() => result.current[1](true));
  expect(result.current[0]).toBe(true);
  act(() => result.current[1](false));
  act(() => result.current[2]("empty"));
  expect(result.current[0]).toBe(true);
  unmount();
  const next = renderHook(useTerminalSidebar);
  act(() => next.result.current[2]("empty"));
  expect(next.result.current[0]).toBe(true);
  next.unmount();
});
