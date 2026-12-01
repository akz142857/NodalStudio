import { afterEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: native }));
import { invoke, UpdateOperationsBusyError } from "./desktop-invoke";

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
    const timeout = expect(invoke("install_update")).rejects.toBeInstanceOf(UpdateOperationsBusyError);
    await vi.advanceTimersByTimeAsync(1_500);
    await timeout;
    expect(native).not.toHaveBeenCalledWith("install_update");
    finish(); await importing;
    native.mockResolvedValueOnce(undefined);
    await expect(invoke("install_update")).resolves.toBeUndefined();
  });

  it("waits briefly for an operation, then prevents new writes until an installation failure clears the guard", async () => {
    let finish!: () => void;
    native.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const saving = invoke("save_annotation");
    let fail!: (error: Error) => void;
    native.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const installation = invoke("install_update");
    expect(native).not.toHaveBeenCalledWith("install_update");
    await expect(invoke("install_update")).rejects.toThrow("being installed");
    finish(); await saving;
    await Promise.resolve();
    expect(native).toHaveBeenCalledWith("install_update");
    await expect(invoke("save_annotation")).rejects.toThrow("being installed");
    native.mockResolvedValueOnce({ phase: "installing" });
    await expect(invoke("get_update_status")).resolves.toEqual({ phase: "installing" });
    fail(new Error("disk full")); await expect(installation).rejects.toThrow("disk full");
    native.mockResolvedValueOnce(true);
    await expect(invoke("save_annotation")).resolves.toBe(true);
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
});
