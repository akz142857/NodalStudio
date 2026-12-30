import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CodeFinderPastePreview, CodePasteResult } from "../../platform/code-review";
import { CodeFinderPasteDialog } from "./CodeFinderPasteDialog";

const preferenceKey = "nodalstudio:code-review:confirm-finder-paste";
const listeners = new Set<() => void>();
let sessionPreference: boolean | undefined;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function confirmationEnabled() {
  try { return sessionPreference ?? (localStorage.getItem(preferenceKey) !== "false"); }
  catch { return sessionPreference ?? true; }
}
function setConfirmation(enabled: boolean) {
  try {
    localStorage.setItem(preferenceKey, String(enabled));
    sessionPreference = undefined;
  } catch { sessionPreference = enabled; }
  listeners.forEach(listener => listener());
}

interface Prompt {
  names: string[];
  destination: string;
  finish: (skip?: boolean) => void;
}

// Both workspaces stay mounted. Cancel an outstanding preview or dialog when
// the visible destination changes, and never submit the same paste twice.
export function useFinderPaste(scope: string | undefined) {
  const checked = useSyncExternalStore(subscribe, confirmationEnabled);
  const [prompt, setPrompt] = useState<Prompt>();
  const pending = useRef<{ cancel?: () => void } | undefined>(undefined);
  useLayoutEffect(() => () => {
    pending.current?.cancel?.();
    pending.current = undefined;
  }, [scope]);

  async function paste(
    destination: string,
    preview: () => Promise<CodeFinderPastePreview>,
    write: (changeCount?: number) => Promise<CodePasteResult>,
  ) {
    if (!scope || pending.current) return;
    const request: { cancel?: () => void } = {};
    pending.current = request;
    try {
      let count: number | undefined;
      let skip = false;
      if (checked) {
        const clipboard = await preview();
        if (pending.current !== request) return;
        const choice = await new Promise<boolean | undefined>(resolve => {
          const finish = (value?: boolean) => {
            request.cancel = undefined;
            setPrompt(undefined);
            resolve(value);
          };
          request.cancel = () => finish();
          setPrompt({ names: clipboard.names, destination, finish });
        });
        if (choice === undefined || pending.current !== request) return;
        skip = choice;
        count = clipboard.changeCount;
      }
      const result = await write(count);
      if (pending.current !== request) return;
      if (result.added && skip) setConfirmation(false);
      return result;
    } catch (error) {
      if (pending.current === request) throw error;
    } finally {
      if (pending.current === request) pending.current = undefined;
    }
  }

  return {
    paste,
    preference: { checked, toggle: () => setConfirmation(!checked) },
    dialog: prompt && <CodeFinderPasteDialog names={prompt.names} destination={prompt.destination}
      onCancel={() => prompt.finish()} onPaste={prompt.finish} />,
  };
}
