import { useEffect, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n, type Translate } from "../../../i18n";
import type { HostTunnelRuntime, OpsPlatform, OpsSshAuth, SshAgentApi, SshAgentKey, SshHostProfile, SshTestResult } from "../../../platform/ops";
import { ActionIcon } from "../../ActionIcon";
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

function HostIdentity({ host, runtime, testHost, disabled }: {
  host: SshHostProfile;
  runtime?: HostTunnelRuntime;
  testHost: OpsPlatform["testHost"];
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<SshTestResult>();
  const fromTunnel = runtime?.state === "connected" ? runtime.authenticatedKeys : undefined;
  const failure = test ? (!test.ok && test.message) : runtime?.lastError;
  async function check() {
    setTesting(true);
    setTest(undefined);
    try {
      setTest(await testHost({ profile: host }));
    } catch {
      setTest({ ok: false, latencyMs: 0, message: t("ops.keys.failed") });
    } finally {
      setTesting(false);
    }
  }
  return <div className="ops-agent-row">
    <div className="ops-agent-content">
      <strong>{host.name}</strong>
      <span>{host.username}@{host.host}:{host.port} · {t(host.auth === "agent" ? "ops.keys.agent" :
        host.auth === "privateKey" ? "ops.editor.authPrivateKey" : "ops.keys.password")}</span>
      <VerifiedKeys fingerprints={fromTunnel} tunnel />
      {test?.ok && <span role="status" className="ops-agent-success">
        {test.authenticatedKey ? <VerifiedKeys fingerprints={[test.authenticatedKey]} /> :
          host.auth === "password" ? t("ops.editor.testSuccess", { value0: test.latencyMs }) : t("ops.keys.unknown")}
      </span>}
      {failure && <span className="ops-agent-error" role="alert">{failure} <AuthHint auth={host.auth} message={failure} /></span>}
    </div>
    <Button size="small" busy={testing} disabled={disabled} aria-label={t("ops.keys.testLabel", { value0: host.name })}
      onClick={() => void check()}>{t(testing ? "ops.editor.testingConnection" : "ops.keys.test")}</Button>
  </div>;
}

export function OpsAgentModal({ agent, hosts, runtimes, testHost, onClose }: {
  agent: SshAgentApi;
  hosts: SshHostProfile[];
  runtimes: Record<string, HostTunnelRuntime>;
  testHost: OpsPlatform["testHost"];
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [keys, setKeys] = useState<SshAgentKey[]>();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState<"added" | "removed">();
  const [seconds, setSeconds] = useState(3600);
  const passphrase = useRef<HTMLInputElement>(null);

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
        const request = agent.add(seconds, passphrase.current.value);
        passphrase.current.value = "";
        if (!await request) return;
        setAdding(false);
        setNotice("added");
      } else if (action === "remove" && fingerprint) {
        if (!await agent.remove(fingerprint, locale === "zh-CN")) return;
        setNotice("removed");
      }
      setKeys(undefined);
      setKeys(await agent.list());
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  }

  return <ModalSurface label={t("ops.keys.title")} onDismiss={onClose}>
    <div className="ops-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="ops-modal ds-surface ops-agent">
        <header className="ops-modal-header">
          <div className="ops-modal-heading">
            <span className="ops-modal-icon-badge"><ActionIcon name="key" /></span>
            <h2>{t("ops.keys.title")}</h2>
          </div>
          <button type="button" data-modal-focus className="ops-modal-close" aria-label={t("terminal.menu.close")} onClick={onClose}>
            <ActionIcon name="close" />
          </button>
        </header>
        <div className="ops-modal-body">
          <section>
            <div className="ops-agent-toolbar">
              <h3>{keys ? t("ops.keys.loaded", { value0: keys.length }) : t("ops.keys.agent")}</h3>
              <IconButton className="terminal-header-tool" icon="refresh" label={t("ops.keys.refresh")} disabled={busy} onClick={() => void refresh()} />
              {!adding && <Button size="small" variant="primary" disabled={busy || !keys} onClick={() => { setAdding(true); setNotice(undefined); setError(undefined); }}>
                <ActionIcon name="add" />{t("ops.keys.add")}
              </Button>}
            </div>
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
                <Button size="small" variant="ghost" disabled={busy} onClick={() => { setAdding(false); setError(undefined); }}>{t("ops.cancel")}</Button>
                <Button size="small" variant="primary" type="submit" busy={busy}>{t("ops.keys.choose")}</Button>
              </div>
            </form>}
            {error !== undefined && <div className="ops-agent-error" role="alert">{agentError(t, error)}</div>}
            {notice && <div className="ops-agent-success" role="status">{t(notice === "added" ? "ops.keys.added" : "ops.keys.removed")}</div>}
            {busy && !keys && <div role="status">{t("ops.keys.loading")}</div>}
            {keys && <div className="ops-agent-list">
              {!keys.length && <p className="ops-section-hint">{t("ops.keys.empty")}</p>}
              {keys.map((key) => <div className="ops-agent-row" key={key.algorithm + key.fingerprint}>
                <div className="ops-agent-content">
                  <strong>{key.algorithm} · {key.bits}</strong>
                  <code>{key.fingerprint}</code>
                </div>
                {!key.algorithm.includes("CERT") && <Button size="small" variant="ghost" disabled={busy || adding}
                  aria-label={t("ops.keys.removeLabel", { value0: key.fingerprint })}
                  onClick={() => void refresh("remove", key.fingerprint)}>{t("ops.keys.remove")}</Button>}
              </div>)}
            </div>}
            <p className="ops-section-hint">{t("ops.keys.shared")}</p>
          </section>
          <section>
            <h3>{t("ops.keys.hosts")}</h3>
            <p className="ops-section-hint">{t(hosts.length ? "ops.keys.hostHint" : "ops.keys.noHosts")}</p>
            {hosts.length > 0 && <div className="ops-agent-list">
              {hosts.map((host) => <HostIdentity key={JSON.stringify([host.id, host.host, host.username, host.port, host.auth, host.privateKeyPath, host.proxyJumpHostId, host.proxyJumpRaw])}
                host={host} runtime={runtimes[host.id]} testHost={testHost} disabled={busy || adding} />)}
            </div>}
          </section>
        </div>
      </div>
    </div>
  </ModalSurface>;
}
