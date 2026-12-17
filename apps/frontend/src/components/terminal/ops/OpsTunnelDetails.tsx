import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../../design-system/Button";
import { WorkspaceVisibleContext } from "../../../design-system/workspace-visibility";
import { useI18n } from "../../../i18n";
import type { OpsPlatform, PortForwardRule, SshHostProfile, TunnelSession } from "../../../platform/ops";
import { ActionIcon } from "../../ActionIcon";
import { IconButton } from "../../IconButton";
import { anchorMoved, appUiScale, placeViewportMenu, restoreMenuFocus } from "../../popup-layout";
import { probeKey, useOpsStore, type OpsStore, type ProbeOutcome } from "./ops-store";

interface DetailsProps {
  host: SshHostProfile;
  rule: PortForwardRule;
  session: TunnelSession;
  store: OpsStore;
  name: string;
  probeTunnel?: OpsPlatform["probeTunnel"];
  tunnelLogs?: OpsPlatform["tunnelLogs"];
  onCopyText: (text: string, label: string) => void;
  onCopyCommand: () => void;
}

function endpoint(host: string, port: number) {
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

function Duration({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return <time title={new Date(since).toLocaleString()}>
    {[Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((n) => String(n).padStart(2, "0")).join(":")}
  </time>;
}

const TCP_OUTCOMES = new Set<ProbeOutcome>(["greeting", "silent", "closed", "unavailable", "timedOut"]);

function ConnectionTest({ host, rule, session, store, probeTunnel }: DetailsProps) {
  const { t, locale } = useI18n();
  const key = probeKey(host.id, session.id, rule.id);
  const probe = useOpsStore(store, (state) => state.probes[key]);
  const [tls, setTls] = useState(probe?.tls ?? (rule.kind === "local" && rule.targetPort === 443));
  const [transientBusy, setTransientBusy] = useState<{ result: "busy"; at: number }>();
  const pending = !!probe && !probe.completed;
  const shown = pending ? undefined : (transientBusy ?? probe?.completed);
  const checkedAt = shown && new Date(shown.at);
  if (!probeTunnel) return null;
  if (rule.kind === "remote") return <div>{t("ops.inspect.unsupported")}</div>;

  const test = async () => {
    const previous = store.getState().probes[key];
    if (previous && !previous.completed) return;
    setTransientBusy(undefined);
    const request = { hostId: host.id, sessionId: session.id, ruleId: rule.id, tls };
    store.getState().setProbe(request);
    let result: ProbeOutcome;
    try {
      result = await probeTunnel(host.id, session.id, rule.id, tls);
    } catch (error) {
      result = error === "busy" || error === "offline" ? error : "failed";
    }
    const at = Date.now();
    if (result === "busy") {
      // Do not persist a transient session-busy rejection or discard a prior check.
      store.getState().finishProbe(request, undefined, previous);
      setTransientBusy({ result: "busy", at });
      return;
    }
    store.getState().finishProbe(request, { result, at });
  };

  return <div className="ops-inspect-test">
    <div className="ops-inspect-line">
      {!shown && !pending && <span>{t(rule.kind === "dynamic" ? "ops.inspect.dynamic" : "ops.inspect.pending")}</span>}
      {rule.kind === "local" && <label>
        <input type="checkbox" disabled={pending} checked={tls} onChange={(e) => setTls(e.target.checked)} />
        {t("ops.inspect.tls")}
      </label>}
      <Button size="small" busy={pending} onClick={() => void test()}>{t(pending ? "ops.inspect.testing" : "ops.inspect.check")}</Button>
    </div>
    <div role="status" data-ok={shown && ["tlsVerified", "greeting", "socksReady"].includes(shown.result)}>
      {shown && checkedAt && <>
        <time dateTime={checkedAt.toISOString()} title={checkedAt.toLocaleString(locale)}>{checkedAt.toLocaleTimeString(locale)}</time>
        {rule.kind === "local" && !transientBusy && probe && !probe.tls && TCP_OUTCOMES.has(shown.result) && " · TCP"} · {t(`ops.inspect.${shown.result}`)}
      </>}
    </div>
  </div>;
}

function DetailsBody(props: DetailsProps) {
  const { host, rule, session, onCopyText, tunnelLogs } = props;
  const { t } = useI18n();
  const [logs, setLogs] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const fingerprint = session.authenticatedKey;
  const connected = session.state === "connected";
  const toggleLogs = async () => {
    if (logs !== undefined) return setLogs(undefined);
    if (!tunnelLogs) return;
    setLoading(true);
    try {
      const lines = await tunnelLogs(host.id, session.id);
      setLogs(lines.join("\n") || t("ops.inspect.empty"));
    } catch {
      setLogs(t("ops.inspect.failed"));
    } finally {
      setLoading(false);
    }
  };
  function address(label: string, value: string, isKey = false) {
    return <><dt>{label}</dt><dd>
      {isKey && value.length > 26 ? (
        <button type="button" className="ops-inspect-key" aria-expanded={showKey} title={value} onClick={() => setShowKey(!showKey)}>
          <code>{showKey ? value : `${value.slice(0, 15)}…${value.slice(-7)}`}</code>
          <ActionIcon name={showKey ? "chevronDown" : "chevronRight"} />
        </button>
      ) : <code>{value}</code>}
      <IconButton className="ops-host-action-btn" icon="copy" label={t("ops.inspect.copy", { value0: label })}
        onClick={() => onCopyText(value, t("ops.copiedEndpoint", { value0: value }))} />
    </dd></>;
  }
  return <>
    <dl className="ops-inspect-route">
      {address(t(rule.kind === "remote" ? "ops.inspect.remote" : "ops.inspect.listen"), endpoint(rule.bindHost, rule.bindPort))}
      {rule.kind !== "dynamic" && rule.targetPort != null &&
        address(t("ops.inspect.target"), endpoint(rule.targetHost ?? "127.0.0.1", rule.targetPort))}
    </dl>
    <dl>
      <dt>{t("ops.inspect.via")}</dt><dd><code>{host.username}@{endpoint(host.host, host.port)}</code></dd>
      <dt>{t("ops.inspect.auth")}</dt><dd>{t(host.auth === "agent" ? "ops.keys.agent" :
        host.auth === "password" ? "ops.keys.password" : "ops.editor.authPrivateKey")}</dd>
      {connected && fingerprint && address(t("ops.inspect.key"), fingerprint, true)}
    </dl>
    {connected && <ConnectionTest {...props} />}
    <div className="ops-inspect-line ops-inspect-footer">
      <Button size="small" variant="ghost" onClick={props.onCopyCommand}>
        <ActionIcon name="copy" />{t("ops.menu.copyTunnelCommand")}
      </Button>
      {connected && tunnelLogs && <Button size="small" variant="ghost" busy={loading} aria-expanded={logs !== undefined}
        onClick={() => void toggleLogs()}><ActionIcon name="terminal" />{t("ops.inspect.logs")}</Button>}
    </div>
    {logs !== undefined && <pre tabIndex={0}>{logs}</pre>}
  </>;
}

export function OpsTunnelDetails(props: DetailsProps) {
  return useContext(WorkspaceVisibleContext) ? <DetailsTrigger {...props} /> : null;
}

function DetailsTrigger(props: DetailsProps) {
  const { name, session, rule } = props;
  const { t } = useI18n();
  const [mode, setMode] = useState<"closed" | "hover" | "detail">("closed");
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const pinned = mode === "detail";
  const title = t("ops.inspect.details", { value0: name });
  const status = t(`ops.status.${session.state}`);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    const card = panel.current;
    const button = trigger.current;
    const anchor = button?.closest("li");
    if (!card || !button || !anchor) return;
    const bounds = anchor.getBoundingClientRect();
    const position = () => {
      const scale = appUiScale();
      card.style.maxWidth = `${window.innerWidth / scale - 16}px`;
      const right = anchor.closest(".ops-ssh-sidebar")?.getBoundingClientRect().right ?? bounds.right;
      placeViewportMenu(card, { x: right + 12 * scale, y: bounds.top, inset: 10 }, scale);
    };
    position();
    if (pinned) card.focus({ preventScroll: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(position) : null;
    observer?.observe(card);
    const dismiss = () => setMode("closed");
    const outside = (event: Event) => {
      if (event.target instanceof Node && !card.contains(event.target) && !button.contains(event.target)) dismiss();
    };
    const scroll = () => { if (anchorMoved(anchor, bounds)) dismiss(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      dismiss();
      if (pinned) restoreMenuFocus(button);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      observer?.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [mode, pinned]);

  return <>
    <button type="button" ref={trigger} className="ops-inspect-trigger" aria-label={title} aria-haspopup="dialog"
      aria-expanded={pinned}
      onMouseEnter={() => {
        if (mode === "closed") timer.current = window.setTimeout(() => setMode("hover"), 350);
      }}
      onMouseLeave={() => {
        window.clearTimeout(timer.current);
        if (!pinned) setMode("closed");
      }}
      onContextMenu={() => { window.clearTimeout(timer.current); setMode("closed"); }}
      onClick={(event) => {
        window.clearTimeout(timer.current);
        if (!event.ctrlKey) setMode(pinned ? "closed" : "detail");
      }}>
      <span className="ops-host-status-dot" data-state={session.state} role="img" aria-label={status} />
    </button>
    {mode !== "closed" && createPortal(
      <div className="ds-surface ops-inspect" ref={panel} role={pinned ? "dialog" : "tooltip"} aria-label={title}
        tabIndex={-1} onClick={(e) => e.stopPropagation()} onContextMenu={(e) => e.stopPropagation()}>
        <div className="ops-inspect-line">
          <strong>{name}</strong>
          {pinned && <IconButton className="ops-host-action-btn" icon="close" label={t("terminal.menu.close")} onClick={() => {
            setMode("closed");
            restoreMenuFocus(trigger.current ?? undefined);
          }} />}
        </div>
        <div className="ops-inspect-line ops-inspect-summary">
          <span className="ops-host-status-dot" data-state={session.state} />
          <span>SSH {status}</span>
          {session.connectedAt != null && <Duration since={session.connectedAt} />}
          <span>{t(rule.kind === "local" ? "ops.editor.addLocal" : rule.kind === "remote" ? "ops.editor.addRemote" : "ops.editor.addDynamic")}</span>
        </div>
        {pinned ? <DetailsBody {...props} /> : <>
          <code>{endpoint(rule.bindHost, rule.bindPort)}
            {rule.kind !== "dynamic" && rule.targetPort != null && ` → ${endpoint(rule.targetHost ?? "127.0.0.1", rule.targetPort)}`}
          </code>
          <div>{t("ops.inspect.more")}</div>
        </>}
      </div>, document.body)}
  </>;
}
