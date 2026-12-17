import { useState } from "react";
import { useI18n, type Translate } from "../../i18n";
import type { PortForwardRule } from "../../platform/ops";
import type { PendingSyncReviewItem } from "../../platform/types";

const fields = {
  name: "ops.editor.name",
  host: "ops.editor.host",
  port: "ops.editor.port",
  username: "ops.editor.username",
  auth: "ops.editor.auth",
  proxyJumpHostId: "ops.editor.proxyJump",
  proxyJumpRaw: "ops.editor.proxyJump",
  tunnels: "ops.editor.tabTunnels",
  tagIds: "ops.editor.tags",
  pinned: "ops.pinnedSection",
  autoConnectTunnels: "ops.editor.autoConnect",
  autoReconnect: "ops.editor.autoReconnect",
  notifyOnStatusChange: "ops.editor.notifyStatus",
  "$": "connectionFolder.record",
} as const;

function endpoint(host: string | null | undefined, port: number | null | undefined) {
  const address = host?.trim() || "127.0.0.1";
  return (address.includes(":") && !address.startsWith("[") ? "[" + address + "]" : address) + ":" + (port ?? "—");
}

function isRule(value: unknown): value is PortForwardRule {
  if (!value || typeof value !== "object") return false;
  const rule = value as Partial<PortForwardRule>;
  return (rule.kind === "local" || rule.kind === "remote" || rule.kind === "dynamic")
    && typeof rule.bindPort === "number" && typeof rule.bindHost === "string"
    && typeof rule.enabled === "boolean" && typeof rule.name === "string"
    && (rule.targetHost == null || typeof rule.targetHost === "string")
    && (rule.targetPort == null || typeof rule.targetPort === "number");
}

function renderValue(field: string, value: unknown, t: Translate) {
  if (value == null || value === "") return "—";
  if (field === "auth") {
    if (value === "agent") return t("ops.keys.agent");
    if (value === "privateKey") return t("ops.editor.authPrivateKey");
    if (value === "password") return t("ops.keys.password");
  }
  if (typeof value === "boolean") return t(value ? "settings.enabled" : "businessMeta.disabled");
  if (Array.isArray(value) && !value.length) return t("businessMeta.none");
  if (field === "tunnels" && Array.isArray(value) && value.every(isRule)) {
    return value.map((rule, index) => <div className="sync-review-route" key={index}>
      <span>{rule.name && rule.name + " · "}{t(rule.kind === "local" ? "ops.editor.addLocal" :
        rule.kind === "remote" ? "ops.editor.addRemote" : "ops.editor.addDynamic")}
        {" · "}{t(rule.enabled ? "settings.enabled" : "businessMeta.disabled")}</span>
      <code dir="ltr">{endpoint(rule.bindHost, rule.bindPort)}
        {rule.kind !== "dynamic" && " → " + endpoint(rule.targetHost, rule.targetPort)}</code>
    </div>);
  }
  if (typeof value === "object") {
    return <details><summary>{t("connectionFolder.details")}</summary><pre>{JSON.stringify(value, null, 2)}</pre></details>;
  }
  return <bdi>{typeof value === "string" || typeof value === "number" ? value : "—"}</bdi>;
}

export function SyncReviewDiff({ item }: { item: PendingSyncReviewItem }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  if (!item.diffs.length) return null;
  const localLabel = t("connectionFolder.localVersion");
  const remoteLabel = t("connectionFolder.fromDevice", { device: item.remoteDeviceName });
  const visible = expanded || item.warnings.length ? item.diffs : item.diffs.slice(0, 6);
  return <>
    <table className="sync-review-diff">
      <thead><tr>
        <th scope="col">{t("connectionFolder.field")}</th>
        <th scope="col">{localLabel}</th>
        <th scope="col">{remoteLabel}</th>
      </tr></thead>
      <tbody>{visible.map(({ field, local, remote }) => <tr key={field}>
        <th scope="row">{Object.hasOwn(fields, field) ? t(fields[field as keyof typeof fields]) : field}</th>
        <td><span aria-hidden="true">{localLabel}</span>{renderValue(field, local, t)}</td>
        <td><span aria-hidden="true">{remoteLabel}</span>{renderValue(field, remote, t)}</td>
      </tr>)}</tbody>
    </table>
    {visible.length < item.diffs.length && <button className="sync-review-more" type="button" onClick={() => setExpanded(true)}>
      {t("connectionFolder.showMoreDiffs", { count: item.diffs.length - visible.length })}
    </button>}
  </>;
}
