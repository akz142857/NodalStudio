import { afterEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: native }));
import {
  classifyUpdateBusyCommand,
  invoke,
  isUpdateBlockingCommand,
  UpdateOperationsBusyError,
} from "./desktop-invoke";

afterEach(() => {
  vi.useRealTimers();
  native.mockReset();
});

describe("update IPC guard", () => {
  it("keeps imports protected and allows a later attempt when the idle wait expires", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    native.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const importing = invoke("import_portable_backup");
    let caught: unknown;
    const timeout = invoke("install_update").catch((error) => { caught = error; });
    await vi.advanceTimersByTimeAsync(1_500);
    await timeout;
    expect(caught).toBeInstanceOf(UpdateOperationsBusyError);
    expect((caught as UpdateOperationsBusyError).commands).toEqual(["import_portable_backup"]);
    expect(native).not.toHaveBeenCalledWith("install_update");
    finish(); await importing;
    native.mockResolvedValueOnce(undefined);
    await expect(invoke("install_update")).resolves.toBeUndefined();
  });

  it("waits briefly for an operation, rejects new blocking writes during drain, and clears after failure", async () => {
    let finish!: () => void;
    native.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const saving = invoke("save_annotation");
    let fail!: (error: Error) => void;
    native.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const installation = invoke("install_update");
    expect(native).not.toHaveBeenCalledWith("install_update");
    await expect(invoke("install_update")).rejects.toThrow("being installed");
    // New blocking writes arriving during drain must not starve install_update.
    await expect(invoke("update_app_settings")).rejects.toThrow("being installed");
    finish(); await saving;
    await Promise.resolve();
    expect(native).toHaveBeenCalledWith("install_update");
    await expect(invoke("save_annotation")).rejects.toThrow("being installed");
    await expect(invoke("browser_bridge_status")).rejects.toThrow("being installed");
    native.mockResolvedValueOnce({ phase: "installing" });
    await expect(invoke("get_update_status")).resolves.toEqual({ phase: "installing" });
    fail(new Error("disk full")); await expect(installation).rejects.toThrow("disk full");
    native.mockResolvedValueOnce(true);
    await expect(invoke("save_annotation")).resolves.toBe(true);
  });

  it("can cancel a device poll while installation is waiting for it", async () => {
    let finish!: () => void;
    native.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const args = { attemptId: "pending" };
    const poll = invoke("github_oauth_poll", args);
    const installation = invoke("install_update");
    native.mockResolvedValueOnce({ status: "cancelled" });
    try {
      await expect(invoke("github_oauth_cancel", args)).resolves.toEqual({ status: "cancelled" });
      expect(native).not.toHaveBeenCalledWith("install_update");
    } finally {
      finish();
      await Promise.all([poll, installation]);
    }
    expect(native).toHaveBeenCalledWith("install_update");
  });

  it("allows terminal output flow control before and during installation", async () => {
    let finishAck!: () => void;
    native.mockImplementationOnce(() => new Promise<void>((resolve) => { finishAck = resolve; }));
    const acknowledgement = invoke("terminal_ack", { bytes: 512 });
    let finishInstall!: () => void;
    native.mockImplementationOnce(() => new Promise<void>((resolve) => { finishInstall = resolve; }));
    const installation = invoke("install_update");
    await Promise.resolve();
    expect(native).toHaveBeenCalledWith("install_update");
    native.mockResolvedValueOnce(undefined);
    await invoke("terminal_ack", { bytes: 256 });
    expect(native).toHaveBeenCalledWith("terminal_ack", { bytes: 256 });
    finishInstall(); finishAck();
    await Promise.all([installation, acknowledgement]);
  });

  it("does not block installation on read-only probes or background discovery", async () => {
    const finishers: Array<() => void> = [];
    const backgroundCommands = [
      "browser_bridge_status",
      "probe_local_preview_ports",
      "discover_codex_sessions",
      "discover_external_agent_sessions",
      "detect_native_agent_tools",
      "semantic_index_sync",
      "get_connection_folder_status",
      "get_code_language_status",
      "github_list_tasks",
    ];
    for (const command of backgroundCommands) {
      native.mockImplementationOnce(() => new Promise<void>((resolve) => { finishers.push(resolve); }));
      void invoke(command);
    }
    native.mockResolvedValueOnce(undefined);
    await expect(invoke("install_update")).resolves.toBeUndefined();
    expect(native).toHaveBeenCalledWith("install_update");
    for (const finish of finishers) finish();
  });

  it.each([
    "browser_bridge_capture_screenshot",
    "browser_bridge_pick_element",
    "terminal_write",
    "github_submit_review_action",
    "code_review_pr_closeout",
    "resolve_code_review_conflict",
    "stage_code_review_hunks",
    "save_code_copy",
    "execute_code_verification",
  ])("protects an in-flight %s before restarting", async (command) => {
    vi.useFakeTimers();
    let finish!: () => void;
    native.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const active = invoke(command);
    const installation = invoke("install_update");
    const blocked = expect(installation).rejects.toMatchObject({ commands: [command] });

    expect(native).not.toHaveBeenCalledWith("install_update");
    await vi.advanceTimersByTimeAsync(1_500);
    await blocked;
    expect(native).not.toHaveBeenCalledWith("install_update");

    finish();
    await active;
    native.mockResolvedValueOnce(undefined);
    await expect(invoke("install_update")).resolves.toBeUndefined();
  });

  it("fails closed for active agent turns, mutating writes, and unknown commands", async () => {
    expect(isUpdateBlockingCommand("run_agent_cli_turn")).toBe(true);
    expect(isUpdateBlockingCommand("send_agent_chat_completion")).toBe(true);
    expect(isUpdateBlockingCommand("export_database_file")).toBe(true);
    expect(isUpdateBlockingCommand("execute_write_sql")).toBe(true);
    expect(isUpdateBlockingCommand("terminal_upload_screenshot")).toBe(true);
    expect(isUpdateBlockingCommand("terminal_transfer_remote_files")).toBe(true);
    expect(isUpdateBlockingCommand("github_create_draft_pr")).toBe(true);
    expect(isUpdateBlockingCommand("check_connection_folder")).toBe(true);
    expect(isUpdateBlockingCommand("github_oauth_poll")).toBe(true);
    expect(isUpdateBlockingCommand("github_detect_gh_accounts")).toBe(true);
    expect(isUpdateBlockingCommand("snapshot_legacy_agent_sessions")).toBe(true);
    expect(isUpdateBlockingCommand("prepare_upgrade_celebration")).toBe(true);
    expect(isUpdateBlockingCommand("write_unknown_future_command")).toBe(true);
    expect(isUpdateBlockingCommand("browser_bridge_unknown_future_command")).toBe(true);

    expect(isUpdateBlockingCommand("browser_bridge_status")).toBe(false);
    expect(isUpdateBlockingCommand("discover_codex_sessions")).toBe(false);
    expect(isUpdateBlockingCommand("discover_external_agent_sessions")).toBe(false);
    expect(isUpdateBlockingCommand("get_connection_folder_status")).toBe(false);
    expect(isUpdateBlockingCommand("github_list_tasks")).toBe(false);

    expect(classifyUpdateBusyCommand("run_agent_cli_turn")).toBe("agent");
    expect(classifyUpdateBusyCommand("export_database_file")).toBe("export");
    expect(classifyUpdateBusyCommand("save_annotation")).toBe("save");
    expect(classifyUpdateBusyCommand("write_unknown_future_command")).toBe("other");

    vi.useFakeTimers();
    let finishTurn!: () => void;
    native.mockImplementationOnce(() => new Promise<void>((resolve) => { finishTurn = resolve; }));
    const agentTurn = invoke("run_agent_cli_turn");
    let caught: unknown;
    const timeout = invoke("install_update").catch((error) => { caught = error; });
    await vi.advanceTimersByTimeAsync(1_500);
    await timeout;
    expect(caught).toBeInstanceOf(UpdateOperationsBusyError);
    expect((caught as UpdateOperationsBusyError).commands).toEqual(["run_agent_cli_turn"]);
    finishTurn();
    await agentTurn;
  });
});
