import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n, type Translate } from "../../i18n";
import type { PortForwardRule } from "../../platform/ops";
import type { SessionForwardAction, SessionForwardPlatform } from "../../platform/terminal";

function forwardMessage(t: Translate, error: unknown, port?: number) {
  const code = error instanceof Error ? error.message : String(error);
  switch (code) {
    case "localPortBusy": return t("terminal.remotePorts.portBusy", { port: String(port) });
    case "offline": return t("terminal.remotePorts.offline");
    case "sessionEnded":
    case "sessionUnavailable": return t("terminal.remotePorts.unavailable");
    case "invalidForward": return t("terminal.remotePorts.invalidPort");
    case "forwardTimeout": return t("terminal.remotePorts.timeout");
    case "cancelFailed": return t("terminal.remotePorts.stopFailed");
    case "forwardFailed": return t("terminal.remotePorts.forwardFailed");
    default: return code;
  }
}

// The popover is keyed by PTY. Restore its live rules on reopen, independently of port discovery.
export function useSessionForwards(
  api: SessionForwardPlatform | undefined,
  sessionId: string,
  savedRules: PortForwardRule[],
  refresh: number,
  onStopBackground?: (id: string) => Promise<void>,
) {
  const { t } = useI18n();
  const [rules, setRules] = useState<PortForwardRule[]>([]);
  const [listError, setListError] = useState<string>();
  const [pending, setPending] = useState<Exclude<SessionForwardAction, { kind: "list" }>>();
  const revision = useRef(0);
  const changing = useRef(false);

  const update = useCallback(async (action: SessionForwardAction) => {
    if (!api) throw new Error(t("terminal.remotePorts.unavailable"));
    let request = ++revision.current;
    try {
      let next = await api.update(sessionId, action);
      // A refresh can complete before an in-flight change reaches the master.
      // Read once more after that change instead of publishing an older snapshot.
      if (action.kind !== "list" && request !== revision.current) {
        request = ++revision.current;
        next = await api.update(sessionId, { kind: "list" });
      }
      if (request === revision.current) {
        setRules(next);
        setListError(undefined);
      }
    } catch (error) {
      throw new Error(forwardMessage(t, error, action.kind === "start" ? action.bindPort : undefined), { cause: error });
    }
  }, [api, sessionId, t]);

  useEffect(() => {
    let active = true;
    const reload = () => {
      if (!active) return;
      const result = update({ kind: "list" });
      const request = revision.current;
      void result.catch((error: Error) => {
        if (active && request === revision.current) setListError(error.message);
      });
    };
    const subscription = api?.onChanged((id) => {
      if (id === sessionId) reload();
    });
    if (subscription) void subscription.then(reload, reload);
    else reload();
    return () => {
      active = false;
      void subscription?.then((unlisten) => unlisten(), () => {});
    };
  }, [api, refresh, sessionId, update]);

  const change = useCallback(async (
    action: Exclude<SessionForwardAction, { kind: "list" }>, background = false,
  ) => {
    if (changing.current) throw new Error(t("terminal.remotePorts.inProgress"));
    changing.current = true;
    setPending(action);
    try {
      if (action.kind === "stop" && background) {
        if (!onStopBackground) throw new Error(t("terminal.remotePorts.stopFailed"));
        await onStopBackground(action.id);
      } else {
        await update(action);
      }
    } finally {
      changing.current = false;
      setPending(undefined);
    }
  }, [onStopBackground, t, update]);

  const onForwardPort = useCallback(async (
    targetPort: number, name: string, targetHost: string, requestedPort?: number,
  ) => {
    let bindPort = requestedPort ?? targetPort;
    if (requestedPort === undefined) {
      // Keep the preferred local address of an existing mapping (including a
      // failed background launch), without enabling or editing that rule.
      const preferred = savedRules.find((rule) => rule.enabled && rule.kind === "local"
        && rule.targetPort === targetPort && (rule.targetHost ?? "127.0.0.1") === targetHost
        && rule.bindHost === "127.0.0.1");
      bindPort = preferred?.bindPort ?? targetPort;
      const used = new Set([...savedRules, ...rules]
        .filter((rule) => rule !== preferred && rule.enabled && rule.kind !== "remote")
        .map((rule) => rule.bindPort));
      while (used.has(bindPort) && bindPort < 65535) bindPort++;
    }
    await change({ kind: "start", name, targetHost, targetPort, bindPort });
  }, [change, rules, savedRules]);
  const onStopPort = useCallback((id: string, background: boolean) =>
    change({ kind: "stop", id }, background), [change]);

  return {
    rules, listError, onForwardPort, onStopPort,
    forwardingPort: pending?.kind === "start" ? pending.targetPort : null,
    stoppingRuleId: pending?.kind === "stop" ? pending.id : null,
  };
}
