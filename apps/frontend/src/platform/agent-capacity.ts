import { listen } from "@tauri-apps/api/event";

// A signal only schedules another admission attempt. The host transaction
// remains authoritative, including for contention between desktop windows.
export function waitForAgentCapacity() {
  return new Promise<void>(resolve => {
    let closed = false;
    let stop: (() => void) | undefined;
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(fallback);
      stop?.();
      resolve();
    };
    const fallback = setTimeout(finish, 600);
    void listen("agent-capacity-available", finish).then(dispose => {
      if (closed) dispose();
      else stop = dispose;
    }).catch(() => undefined);
  });
}
