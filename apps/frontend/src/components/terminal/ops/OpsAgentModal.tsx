import { DialogGrip } from "../../../design-system/DialogGrip";
import { memo, useEffect, useId, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n, type Translate } from "../../../i18n";
import type { HostTunnelRuntime, OpsPlatform, OpsSshAuth, SshAgentApi, SshAgentKey, SshHostProfile, SshTestResult } from "../../../platform/ops";
import { ActionIcon } from "../../ActionIcon";
import { isKeyboardComposing } from "../../keyboard-composition";
import { IconButton } from "../../IconButton";

function agentError(t: Translate, code: unknown) {
  switch (code) {
    case "unavailable": return t("ops.keys.unavailable");
    case "file": return t("ops.keys.file");
    case "timeout": return t("ops.keys.timeout");
    case "duplicate": return t("ops.keys.duplicate");
    case "changed": return t("ops.keys.changed");
    case "unlock": return t("ops.keys.unlock");
    default: return t("ops.keys.failed");
  }
}

export function AuthHint({ auth, message }: { auth: OpsSshAuth; message: string }) {
  const { t } = useI18n();
  if (/too many authentication failures/i.test(message)) return t("ops.keys.many");
  if (/agent refused operation|signing failed/i.test(message)) return t("ops.keys.locked");
  if (!/permission denied.*(?:publickey|password)|authentication failed/i.test(message)) return null;
  if (auth === "password") return t("ops.keys.passwordDenied");
  return t(auth === "agent" ? "ops.keys.agentDenied" : "ops.keys.privateDenied");
}

export function VerifiedKeys({ fingerprints, tunnel = false }: { fingerprints?: string[]; tunnel?: boolean }) {
  const { t } = useI18n();
  if (!fingerprints?.length) return null;
  return <span className="ops-agent-fingerprints">
    {t(tunnel ? "ops.keys.tunnel" : "ops.keys.verified")}
    {fingerprints.map((fp) => <code key={fp}>{fp}</code>)}
  </span>;
}

function AgentSearch({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return <label className="ops-sidebar-search-wrap">
    <ActionIcon name="search" />
    <input type="search" className="ops-sidebar-search" placeholder={label} aria-label={label}
      value={value} onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && value && !isKeyboardComposing(event.nativeEvent)) {
          event.preventDefault();
          event.stopPropagation();
          onChange("");
        }
      }} />
  </label>;
}

interface HostTest {
  host: SshHostProfile;
  agentRevision: number;
  result?: SshTestResult;
}

const HostIdentities = memo(function HostIdentities({ hosts, runtimes, testHost, agentRevision }: {
  agentRevision: number;
  hosts: SshHostProfile[];
  runtimes: Record<string, HostTunnelRuntime>;
  testHost: OpsPlatform["testHost"];
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  // Keep only the latest request per host, even when its row is filtered out.
  const [tests, setTests] = useState<Record<string, HostTest>>({});
  async function check(host: SshHostProfile) {
    const request = { host, agentRevision };
    setTests((previous) => ({ ...previous, [host.id]: request }));
    let result: SshTestResult;
    try {
      result = await testHost({ profile: host });
    } catch {
      result = { ok: false, latencyMs: 0, message: t("ops.keys.testFailed") };
    }
    setTests((previous) => previous[host.id] === request
      ? { ...previous, [host.id]: { ...request, result } }
      : previous);
  }
  const needle = query.trim().toLowerCase();
  const rows = hosts.flatMap((host) => {
    const auth = t(host.auth === "agent" ? "ops.keys.agent" :
      host.auth === "privateKey" ? "ops.editor.authPrivateKey" : "ops.keys.password");
    if (needle && ![host.name, host.username + "@" + host.host + ":" + host.port, auth]
      .some((text) => text.toLowerCase().includes(needle))) return [];
    const state = tests[host.id];
    const current = state?.host === host && (host.auth !== "agent" || state.agentRevision === agentRevision);
    const test = current ? state.result : undefined;
    const testing = current && !test;
    const runtime = runtimes[host.id];
    const fromTunnel = runtime?.state === "connected" ? runtime.authenticatedKeys : undefined;
    const failure = test ? (!test.ok && test.message) : runtime?.lastError;
    return <div className="ops-agent-row" key={host.id}>
      <div className="ops-agent-content">
        <strong>{host.name}</strong>
        <span>{host.username}@{host.host}:{host.port} · {auth}</span>
        <VerifiedKeys fingerprints={fromTunnel} tunnel />
        {test?.ok && <span role="status" className="ops-agent-success">
          {test.authenticatedKey ? <VerifiedKeys fingerprints={[test.authenticatedKey]} /> :
            host.auth === "password" ? t("ops.editor.testSuccess", { value0: test.latencyMs }) : t("ops.keys.unknown")}
        </span>}
        {failure && <span className="ops-agent-error" role="alert">{failure} <AuthHint auth={host.auth} message={failure} /></span>}
      </div>
      <Button size="small" busy={testing} aria-label={t("ops.keys.testLabel", { value0: host.name })}
        onClick={() => void check(host)}>{t(testing ? "ops.editor.testingConnection" : "ops.keys.test")}</Button>
    </div>;
  });
  return <>
    {hosts.length > 0 && <AgentSearch label={t("ops.keys.searchHosts")} value={query} onChange={setQuery} />}
    <p className="ops-section-hint">{t(hosts.length ? "ops.keys.hostHint" : "ops.keys.noHosts")}</p>
    {hosts.length > 0 && <div className="ops-agent-list">
      {rows.length ? rows : <p role="status" className="ops-section-hint">{t("ops.keys.noMatches")}</p>}
    </div>}
  </>;
});

export function OpsAgentModal({ agent, hosts, runtimes, testHost, onClose }: {
  agent: SshAgentApi;
  hosts: SshHostProfile[];
  runtimes: Record<string, HostTunnelRuntime>;
  testHost: OpsPlatform["testHost"];
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const [tab, setTab] = useState<"agent" | "hosts">("agent");
  const [visitedHosts, setVisitedHosts] = useState(false);
  const [agentRevision, setAgentRevision] = useState(0);
  const [keyQuery, setKeyQuery] = useState("");
  const [keys, setKeys] = useState<SshAgentKey[]>();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState<"added" | "removed">();
  const [seconds, setSeconds] = useState(3600);
  const passphrase = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  function cancelAdd() {
    restoreFocus.current = true;
    setAdding(false);
    setError(undefined);
  }

  useEffect(() => {
    if (adding) passphrase.current?.focus();
    else if (restoreFocus.current) {
      addButton.current?.focus();
      restoreFocus.current = false;
    }
  }, [adding]);

  useEffect(() => {
    let active = true;
    void agent.list().then(
      (list) => { if (active) setKeys(list); },
      (reason: unknown) => { if (active) setError(reason); },
    ).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [agent]);

  async function refresh(action?: "add" | "remove", fingerprint?: string) {
    if (busy) return;
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      if (action === "add" && passphrase.current) {
        const phrase = passphrase.current.value;
        passphrase.current.value = "";
        if (!await agent.add(seconds, phrase)) return;
        setAdding(false);
        setKeyQuery("");
        setNotice("added");
      } else if (action === "remove" && fingerprint) {
        if (!await agent.remove(fingerprint, locale === "zh-CN")) return;
        setNotice("removed");
      }
      setAgentRevision((revision) => revision + 1);
      setKeys(undefined);
      setKeys(await agent.list());
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  }

  const needle = keyQuery.trim().toLowerCase();
  const matches = keys?.filter((key) => !needle || [key.algorithm, key.fingerprint, String(key.bits)]
    .some((text) => text.toLowerCase().includes(needle)));
  function switchTab(next: typeof tab) {
    if (tab === next) return;
    // Unmount the password input when leaving the form.
    setAdding(false);
    if (next === "hosts") setVisitedHosts(true);
    setTab(next);
  }

  return <ModalSurface label={t("ops.keys.title")} onDismiss={() => {
    if (adding && !busy) cancelAdd();
    else onClose();
  }}>
    <div className="ops-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="ops-modal ops-modal-tabbed ds-surface ops-agent">
        <header className="ops-modal-header">
          <div className="ops-modal-heading">
            <span className="ops-modal-icon-badge"><ActionIcon name="key" /></span>
            <h2>{t("ops.keys.title")}</h2>
          </div>
          <button type="button" className="ops-modal-close" aria-label={t("terminal.menu.close")} onClick={onClose}>
            <ActionIcon name="close" />
          </button>
        </header>
        <nav className="ops-modal-tabbar" role="tablist" aria-label={t("ops.keys.title")}>
          {(["agent", "hosts"] as const).map((name) => {
            const count = name === "agent" ? keys?.length : hosts.length;
            return <button type="button" role="tab" className="ops-modal-tab" key={name}
              data-modal-focus={name === "agent" || undefined} id={id + name} aria-controls={id + name + "-panel"}
              data-active={tab === name || undefined} aria-selected={tab === name} tabIndex={tab === name ? 0 : -1}
              onClick={() => switchTab(name)}
              onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const next = event.key === "Home" ? "agent" : event.key === "End" ? "hosts" : tab === "agent" ? "hosts" : "agent";
                switchTab(next);
                document.getElementById(id + next)?.focus();
              }}>
              {t(name === "agent" ? "ops.keys.system" : "ops.keys.hosts")}
              {count !== undefined && <span className="ops-tab-count-pill">{count}</span>}
            </button>;
          })}
        </nav>
        <section role="tabpanel" className="ops-modal-body" hidden={tab !== "agent"} id={id + "agent-panel"} aria-labelledby={id + "agent"}>
          {!adding && <div className="ops-agent-toolbar">
            {keys && (keys.length > 5 || keyQuery)
              ? <AgentSearch label={t("ops.keys.searchKeys")} value={keyQuery} onChange={setKeyQuery} />
              : <h3>{t("ops.keys.loaded")}</h3>}
            <IconButton className="terminal-header-tool" icon="refresh" label={t("ops.keys.refresh")} disabled={busy} onClick={() => void refresh()} />
            <Button ref={addButton} size="small" variant="primary" disabled={busy || !keys} onClick={() => { setAdding(true); setNotice(undefined); setError(undefined); }}>
              <ActionIcon name="add" />{t("ops.keys.add")}
            </Button>
          </div>}
          {adding && <h3>{t("ops.keys.add")}</h3>}
          {adding && <form className="ops-agent-add" onSubmit={(e) => { e.preventDefault(); void refresh("add"); }}>
            <div className="ops-agent-toolbar">
              <label className="ops-field ops-field-grow"><span>{t("ops.editor.passphrase")}</span>
                <input type="password" ref={passphrase} disabled={busy} spellCheck={false} autoComplete="new-password" maxLength={16384} />
              </label>
              <label className="ops-field"><span>{t("ops.keys.lifetime")}</span>
                <select className="ds-select" value={seconds} disabled={busy} onChange={(e) => setSeconds(Number(e.target.value))}>
                  <option value={3600}>{t("ops.keys.hour")}</option>
                  <option value={28800}>{t("ops.keys.day")}</option>
                </select>
              </label>
            </div>
            <div className="ops-agent-toolbar">
              <span className="ops-section-hint">{t("ops.keys.local")}</span>
              <Button size="small" variant="ghost" disabled={busy} onClick={cancelAdd}>{t("ops.cancel")}</Button>
              <Button size="small" variant="primary" type="submit" busy={busy}>{t("ops.keys.choose")}</Button>
            </div>
          </form>}
          {error !== undefined && <div className="ops-agent-error" role="alert">{agentError(t, error)}</div>}
          {notice && <div className="ops-agent-success" role="status">{t(notice === "added" ? "ops.keys.added" : "ops.keys.removed")}</div>}
          {busy && !keys && <div role="status">{t("ops.keys.loading")}</div>}
          {!adding && keys && <div className="ops-agent-list">
            {!keys.length && <p className="ops-section-hint"><ActionIcon name="key" />{t("ops.keys.empty")}</p>}
            {keys.length > 0 && !matches?.length && <p role="status" className="ops-section-hint">{t("ops.keys.noMatches")}</p>}
            {matches?.map((key) => <div className="ops-agent-row" key={key.algorithm + key.fingerprint}>
              <div className="ops-agent-content">
                <strong>{key.algorithm} · {key.bits}</strong>
                <code>{key.fingerprint}</code>
              </div>
              {!key.algorithm.includes("CERT") && <Button size="small" variant="ghost" disabled={busy}
                aria-label={t("ops.keys.removeLabel", { value0: key.fingerprint })}
                onClick={() => void refresh("remove", key.fingerprint)}>{t("ops.keys.remove")}</Button>}
            </div>)}
          </div>}
          <p className="ops-section-hint">{t("ops.keys.shared")}</p>
        </section>
        <section role="tabpanel" className="ops-modal-body" hidden={tab !== "hosts"} id={id + "hosts-panel"} aria-labelledby={id + "hosts"}>
          {visitedHosts && <HostIdentities agentRevision={agentRevision} hosts={hosts} runtimes={runtimes} testHost={testHost} />}
        </section>
        <DialogGrip windowKey="ssh-agent" minWidth={480} />
      </div>
    </div>
  </ModalSurface>;
}
