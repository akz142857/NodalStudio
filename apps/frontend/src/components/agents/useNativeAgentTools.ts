import { useCallback, useEffect, useRef, useState } from "react";
import { detectNativeAgentTools, type NativeAgentToolStatus } from "../../platform/agent-tools";

export function useNativeAgentTools(active = true) {
  const [nativeTools, setNativeTools] = useState<NativeAgentToolStatus[]>([]);
  const [nativeToolsLoaded, setNativeToolsLoaded] = useState(false);
  const requestRef = useRef({ id: 0 });
  const initialDetectStartedRef = useRef(false);

  const redetectTools = useCallback(async () => {
    const request = requestRef.current;
    const id = ++request.id;
    try {
      const tools = await detectNativeAgentTools();
      if (id === request.id) setNativeTools(tools);
    } catch {
      // Retain the last successful detection on transient desktop errors.
    } finally {
      if (id === request.id) setNativeToolsLoaded(true);
    }
  }, []);

  useEffect(() => {
    const request = requestRef.current;
    const refresh = () => void redetectTools();
    if (!active) {
      // Always perform the first detection even when mounted hidden (e.g. background Quick Dispatch
      // from TopbarAgentHub) so the workspace initializes instead of stalling on nativeToolsLoaded.
      if (!initialDetectStartedRef.current) {
        initialDetectStartedRef.current = true;
        refresh();
      }
      return;
    }
    initialDetectStartedRef.current = true;
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      ++request.id;
      window.removeEventListener("focus", refresh);
    };
  }, [active, redetectTools]);

  return { nativeTools, nativeToolsLoaded, redetectTools };
}
