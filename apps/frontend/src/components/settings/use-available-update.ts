import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AppSettings, NodalStudioPlatform, UpdateCheckResult } from "../../platform";

// Independent of workspace restoration: changing data sources must not discard
// an in-flight startup check. Settings and startup share the same request.
export function useAvailableUpdate(platform: NodalStudioPlatform, enabled: boolean, updates: AppSettings["updates"]) {
  const { channel, customFeedUrl, automaticChecks } = updates;
  const scope = useMemo(() => enabled ? { platform, channel, customFeedUrl } : null, [enabled, platform, channel, customFeedUrl]);
  const activeScope = useRef(scope);
  const automaticScope = useRef<typeof scope>(null);
  const request = useRef<{ scope: typeof scope; result: Promise<UpdateCheckResult> } | undefined>(undefined);
  const [completed, setCompleted] = useState<{ scope: typeof scope; version: string | null }>();

  useLayoutEffect(() => { activeScope.current = scope; }, [scope]);

  const checkForUpdates = useCallback(() => {
    if (!scope) return platform.checkForUpdates();
    const previous = request.current;
    if (previous?.scope === scope) return previous.result;

    const start = () => {
      if (activeScope.current !== scope) throw new Error("The update source changed.");
      return platform.checkForUpdates();
    };
    // The native updater serializes operations. Let an earlier source's check
    // finish before checking the currently selected source.
    const result = previous ? previous.result.then(start, start) : Promise.resolve().then(start);
    const current = { scope, result };
    request.current = current;
    const finish = (version: string | null) => {
      if (request.current === current) request.current = undefined;
      if (activeScope.current === scope) setCompleted({ scope, version });
    };
    void result.then((update) => finish(update.availableVersion), () => finish(null));
    return result;
  }, [platform, scope]);

  useEffect(() => {
    if (!scope || !automaticChecks || automaticScope.current === scope) return;
    automaticScope.current = scope;
    // The update page exposes the native error and offers a manual retry.
    void checkForUpdates().catch(() => undefined);
  }, [scope, automaticChecks, checkForUpdates]);

  return { availableVersion: scope && completed?.scope === scope ? completed.version : null, checkForUpdates };
}
