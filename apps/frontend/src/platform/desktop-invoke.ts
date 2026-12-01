import { invoke as nativeInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { assertUpdateCanRestart } from "./update-guard";

let active = 0;
let installRequested = false;
let installing = false;
let onIdle: (() => void) | undefined;
const installWaitMs = 1_500;

export class UpdateOperationsBusyError extends Error {
  constructor() {
    super("Wait for running operations to finish, then retry installing.");
  }
}

async function acquireInstallGuard() {
  const deadline = Date.now() + installWaitMs;
  while (active > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new UpdateOperationsBusyError();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        onIdle = undefined;
        reject(new UpdateOperationsBusyError());
      }, remaining);
      onIdle = () => {
        clearTimeout(timer);
        onIdle = undefined;
        resolve();
      };
    });
  }
  assertUpdateCanRestart();
  installing = true;
}

/** One bridge for all application IPC, including long-running imports and exports. */
export async function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  const call = () => options !== undefined ? nativeInvoke<T>(command, args, options) : args !== undefined ? nativeInvoke<T>(command, args) : nativeInvoke<T>(command);
  // Terminal output acknowledgements only release backpressure on an in-memory PTY.
  if (command === "get_update_status" || command === "terminal_ack") return call();
  const install = command === "install_update";
  if (installing || (install && installRequested)) throw new Error("An update is being installed. Please wait for the app to restart.");
  if (install) {
    assertUpdateCanRestart();
    installRequested = true;
    try {
      await acquireInstallGuard();
      return await call();
    } finally {
      installing = false;
      installRequested = false;
    }
  }
  active += 1;
  try { return await call(); }
  finally {
    active -= 1;
    if (active === 0) onIdle?.();
  }
}
