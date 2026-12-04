import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalAdaptationEnabled, invalidateAdaptation } from "../platform/local-adaptation";
import { TableFilterEditor } from "./TableFilterEditor";

const tauriMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ isTauri: tauriMocks.isTauri }));
vi.mock("../platform/desktop-invoke", () => ({ invoke: tauriMocks.invoke }));

afterEach(() => {
  cleanup();
  tauriMocks.isTauri.mockReturnValue(false);
  tauriMocks.invoke.mockReset();
  invalidateAdaptation();
});

describe("TableFilterEditor", () => {
  it("encodes unique option values across frequent and all column groups so sequential selection never loops", async () => {
    tauriMocks.isTauri.mockReturnValue(true);
    tauriMocks.invoke.mockResolvedValue([
      { key: "email", score: 12, lastUsedMs: 2000 },
      { key: "id", score: 8, lastUsedMs: 1000 },
    ]);
    const onChange = vi.fn();
    render(
      <LocalAdaptationEnabled.Provider value={true}>
        <TableFilterEditor
          id="filter-form"
          hidden={false}
          columns={["id", "email", "status", "created_at"]}
          sourceId="src-1"
          tableKey='["public","customers"]'
          onChange={onChange}
        />
      </LocalAdaptationEnabled.Provider>,
    );

    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Filter column" });
    await waitFor(() => {
      expect(select.querySelectorAll("optgroup")).toHaveLength(2);
    });

    const options = Array.from(select.options);
    const values = options.map((option) => option.value);
    expect(values).toEqual(["f:email", "f:id", "a:id", "a:email", "a:status", "a:created_at"]);
    expect(new Set(values).size).toBe(values.length);

    // Default value stays in the "all" group on columns[0] ("id").
    expect(select.value).toBe("a:id");

    // Stepping sequentially from top to bottom (as native ArrowDown does) visits every index cleanly with no loop.
    for (let i = 0; i < options.length; i++) {
      fireEvent.change(select, { target: { value: options[i].value } });
      expect(select.selectedIndex).toBe(i);
      expect(select.value).toBe(options[i].value);
    }

    // Selecting from the frequent group decodes back to the real column name on submit.
    fireEvent.change(select, { target: { value: "f:email" } });
    expect(select.value).toBe("f:email");
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter value" }), { target: { value: "alice" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      match: "all",
      conditions: [{ enabled: true, column: "email", kind: "contains", value: "alice", end: "" }],
    });
  });

  it("preserves applied unchanged detection when frequent columns are present", async () => {
    tauriMocks.isTauri.mockReturnValue(true);
    tauriMocks.invoke.mockResolvedValue([{ key: "email", score: 10, lastUsedMs: 1000 }]);
    const applied = {
      match: "all" as const,
      conditions: [{ enabled: true, column: "email", kind: "contains" as const, value: "bob", end: "" }],
    };
    render(
      <LocalAdaptationEnabled.Provider value={true}>
        <TableFilterEditor
          id="filter-form"
          hidden={false}
          columns={["id", "email", "status"]}
          applied={applied}
          sourceId="src-1"
          tableKey='["public","customers"]'
          onChange={vi.fn()}
        />
      </LocalAdaptationEnabled.Provider>,
    );
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Filter column" });
    await waitFor(() => expect(select.querySelectorAll("optgroup")).toHaveLength(2));
    expect(select.value).toBe("a:email");
    expect(screen.getByRole("button", { name: "Apply filter" })).toBeDisabled();
    // Picking the same column from frequent group still keeps unchanged=true (no spurious re-apply).
    fireEvent.change(select, { target: { value: "f:email" } });
    expect(select.value).toBe("f:email");
    expect(screen.getByRole("button", { name: "Apply filter" })).toBeDisabled();
  });
});
