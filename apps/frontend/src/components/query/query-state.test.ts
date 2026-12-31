import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_QUERY_RESULT_HEIGHT, MIN_QUERY_RESULT_HEIGHT, resizedQueryResultHeight } from "./query-state";

describe("query result splitter", () => {
  it("grows upward and shrinks downward", () => {
    expect(resizedQueryResultHeight(300, 500, 400)).toBe(400);
    expect(resizedQueryResultHeight(300, 500, 600)).toBe(200);
  });

  it("keeps the output inside safe height limits", () => {
    expect(resizedQueryResultHeight(300, 500, -1000)).toBe(MAX_QUERY_RESULT_HEIGHT);
    expect(resizedQueryResultHeight(300, 500, 2000)).toBe(MIN_QUERY_RESULT_HEIGHT);
  });
});

describe("SQL draft restart preservation", () => {
  beforeEach(() => { localStorage.clear(); vi.resetModules(); });
  afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

  it("restores the editor after a restart without persisting query results", async () => {
    const state = await import("./query-state");
    const session = { ...state.loadQuerySession("workspace"), draft: "SELECT 42", message: "sensitive result contents", activeTab: "history" as const };
    state.saveQuerySession("workspace", session);
    expect(localStorage.getItem("nodalstudio.query-draft.v1:workspace")).toBe(JSON.stringify({ draft: "SELECT 42" }));
    vi.resetModules();
    const reopened = await import("./query-state");
    expect(reopened.loadQuerySession("workspace")).toMatchObject({ draft: "SELECT 42", activeTab: "results" });
    expect(reopened.loadQuerySession("other").draft).toBe("");
    reopened.saveQuerySession("workspace", { ...session, draft: "" });
    vi.resetModules();
    expect((await import("./query-state")).loadQuerySession("workspace").draft).toBe("");
  });

  it("blocks an update on storage failure, retains the in-memory draft, and recovers on retry", async () => {
    const state = await import("./query-state");
    const { assertUpdateCanRestart } = await import("../../platform/update-guard");
    const session = { ...state.loadQuerySession("workspace"), draft: "SELECT 42" };
    const write = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new DOMException("Full", "QuotaExceededError"); });
    state.saveQuerySession("workspace", session);
    expect(state.loadQuerySession("workspace").draft).toBe("SELECT 42");
    expect(assertUpdateCanRestart).toThrow("SQL draft");
    write.mockRestore();
    state.saveQuerySession("workspace", session);
    expect(assertUpdateCanRestart).not.toThrow();
  });

  it("coalesces draft writes, flushes the latest edit, and skips output-only changes", async () => {
    const state = await import("./query-state");
    const key = "workspace";
    const write = vi.spyOn(localStorage, "setItem");
    const initial = state.loadQuerySession(key);
    state.stageQuerySession(key, { ...initial, draft: "SELECT" });
    state.stageQuerySession(key, { ...initial, draft: "SELECT 42" });
    expect(write).not.toHaveBeenCalled();
    expect(state.loadQuerySession(key).draft).toBe("SELECT 42");
    state.flushQueryDraft(key);
    expect(write).toHaveBeenCalledExactlyOnceWith("nodalstudio.query-draft.v1:workspace", JSON.stringify({ draft: "SELECT 42" }));
    state.stageQuerySession(key, { ...state.loadQuerySession(key), activeTab: "message", message: "Simulated execution output" });
    state.flushQueryDraft(key);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("restores the original draft and its row limit after opening a table and restarting", async () => {
    const state = await import("./query-state");
    state.saveQuerySession("workspace", { ...state.loadQuerySession("workspace"),
      draft: 'SELECT * FROM "public"."orders" LIMIT 101;',
      previousDraft: { sql: "SELECT 42;", rowLimit: 500 } });
    vi.resetModules();
    const reopened = await import("./query-state");
    expect(reopened.loadQuerySession("workspace")).toMatchObject({
      draft: 'SELECT * FROM "public"."orders" LIMIT 101;',
      previousDraft: { sql: "SELECT 42;", rowLimit: 500 },
    });
  });

  it("removes persisted and in-memory drafts on factory reset without clearing unrelated preferences", async () => {
    const state = await import("./query-state");
    state.saveQuerySession("workspace", { ...state.loadQuerySession("workspace"), draft: "SELECT 42" });
    localStorage.setItem("unrelated", "keep");
    state.clearQuerySessions();
    expect(state.loadQuerySession("workspace").draft).toBe("");
    expect(localStorage.getItem("nodalstudio.query-draft.v1:workspace")).toBeNull();
    expect(localStorage.getItem("unrelated")).toBe("keep");
  });

  it("clears drafts, results and update blockers even when reset cannot enumerate WebView storage", async () => {
    const state = await import("./query-state");
    const { assertUpdateCanRestart } = await import("../../platform/update-guard");
    const { queryResultStore } = await import("./query-result-store");
    const { queryAgentStore } = await import("./query-agent-store");
    const results = vi.spyOn(queryResultStore, "clearAll");
    const agents = vi.spyOn(queryAgentStore, "clearAll");
    state.saveQuerySession("saved", { ...state.loadQuerySession("saved"), draft: "SELECT 1" });
    state.stageQuerySession("pending", { ...state.loadQuerySession("pending"), draft: "SELECT 2" });
    expect(assertUpdateCanRestart).toThrow("SQL draft");
    vi.spyOn(localStorage, "length", "get").mockImplementation(() => { throw new DOMException("Denied", "SecurityError"); });
    expect(state.clearQuerySessions()).toBe(false);
    expect(assertUpdateCanRestart).not.toThrow();
    state.flushQueryDraft("pending");
    expect(localStorage.getItem("nodalstudio.query-draft.v1:pending")).toBeNull();
    expect(state.loadQuerySession("pending").draft).toBe("");
    expect(state.loadQuerySession("saved").draft).toBe("");
    expect(results).toHaveBeenCalledOnce();
    expect(agents).toHaveBeenCalledOnce();
  });

  it("clears only query sessions belonging to the removed source without touching other sources", async () => {
    const state = await import("./query-state");
    const removedBase = state.queryWorkspaceKey("src-a");
    const removedTab = `${removedBase}:tab:sql_1`;
    const otherTab = `${state.queryWorkspaceKey("src-b")}:tab:sql_2`;
    state.saveQuerySession(removedBase, { ...state.loadQuerySession(removedBase), draft: "SELECT 'a';" });
    state.stageQuerySession(removedTab, { ...state.loadQuerySession(removedTab), draft: "SELECT 'a-tab';" });
    state.saveQuerySession(otherTab, { ...state.loadQuerySession(otherTab), draft: "SELECT 'b-tab';" });

    state.clearQuerySessionsForSource("src-a");
    state.flushQueryDraft(removedTab);
    expect(state.loadQuerySession(removedBase).draft).toBe("");
    expect(state.loadQuerySession(removedTab).draft).toBe("");
    expect(state.loadQuerySession(otherTab).draft).toBe("SELECT 'b-tab';");
  });
});

describe("query session row references", () => {
  afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

  it("keeps the write receipt when RETURNING rows are released", async () => {
    const state = await import("./query-state");
    const key = "write";
    const result = {
      queryId: "write:0", columns: [{ name: "value", databaseType: "text" }],
      rows: [[{ kind: "text" as const, value: "sensitive row", truncated: false }]],
      rowCount: 1, truncated: false, durationMs: 1, notices: [],
    };
    state.saveQuerySession(key, { ...state.loadQuerySession(key), draft: "INSERT ... RETURNING id", outputSourceId: "src",
      output: { results: [result], numbered: false },
      writeExecution: {
        queryId: "write", totalRowsAffected: 1, durationMs: 1, rolledBack: false, ddlRefreshed: false,
        statements: [{ ...result, index: 0, sql: "INSERT ...", riskLevel: "medium", rowsAffected: 1 }],
      },
    });
    const cached = state.loadQuerySession(key);
    expect(JSON.stringify(cached)).not.toContain("sensitive row");
    expect(cached.writeExecution?.statements[0]).toMatchObject({ rowCount: 1, rows: [] });
    expect(state.openQuerySession(key, "src")).toMatchObject({
      output: { results: [undefined] }, writeExecution: { totalRowsAffected: 1 }, draft: "INSERT ... RETURNING id",
    });
    state.clearQuerySessions();
  });

  it("keeps the in-memory draft when a closed session ages out and the disk write fails", async () => {
    const state = await import("./query-state");
    const key = "unsaved";
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new DOMException("Full", "QuotaExceededError"); });
    state.stageQuerySession(key, { ...state.loadQuerySession(key), draft: "SELECT 42" });
    state.forgetClosedQuerySession(key);
    expect(state.loadQuerySession(key).draft).toBe("SELECT 42");
    state.clearQuerySessions();
  });
});
