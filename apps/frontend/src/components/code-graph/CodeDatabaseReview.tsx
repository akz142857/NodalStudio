import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { ConnectionEnvironment, DatabaseSnapshot, DataSourceProfile, NodalStudioPlatform } from "../../platform/types";
import type { CodeDatabasePlatform, VerificationTarget } from "../../platform/code-database";
import { targetName, validSample, type Visit, type SampleReceipt } from "./code-database-session";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import "./code-database.css";

export function SampleSummary({ receipt }: { receipt: SampleReceipt }) {
  const { t } = useI18n();
  return <div className="code-db-result" role="status">
    <strong>{receipt.label}</strong>
    <span>{receipt.sampled === 0 ? t("codeDb.empty") : receipt.nulls === null
      ? t("codeDb.rows", { count: receipt.sampled })
      : t("codeDb.counts", { count: receipt.sampled, nulls: receipt.nulls })}</span>
    <span>{new Date(receipt.at).toLocaleTimeString()} · {receipt.durationMs} ms</span>
  </div>;
}

function checkError(cause: unknown) {
  switch (cause) {
    case "stale": case "unsupported": case "cancelled": case "timeout": case "busy": return cause;
    default: return "failed";
  }
}

interface CheckProps {
  api: CodeDatabasePlatform;
  platform: Pick<NodalStudioPlatform, "codeDatabase" | "cancelQuery">;
  snapshot: DatabaseSnapshot;
  profile: DataSourceProfile;
  parent?: DataSourceProfile;
  environment?: ConnectionEnvironment;
  visit: Visit;
  back(this: void): void;
}

export function DatabaseCheck({ api, platform, snapshot, profile, parent, environment, visit, back }: CheckProps) {
  const { t } = useI18n();
  const { table, origin } = visit;
  const [column, setColumn] = useState(visit.column ?? "");
  const [receipt, setReceipt] = useState<SampleReceipt>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReturnType<typeof checkError>>();
  const running = useRef<AbortController | null>(null);
  const target: VerificationTarget = {
    sourceId: snapshot.sourceId, snapshotId: snapshot.id, connectionRevision: profile.updatedAt,
    parentRevision: parent?.updatedAt, schema: table.key.schema, table: table.key.name, column: column || undefined,
  };
  const preview = useQuery({
    queryKey: ["code-db-preview", visit.binding, target],
    queryFn: async () => {
      const draft = await api.preview(target);
      if (!draft?.binding || !draft.sql) throw new Error("failed");
      return draft;
    },
    gcTime: 0, networkMode: "always", retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  useLayoutEffect(() => () => running.current?.abort(), []);
  const stop = () => {
    running.current?.abort();
    running.current = null;
    setBusy(false);
    setError("cancelled");
  };
  const run = async () => {
    if (running.current || !preview.data || preview.isFetching || preview.isError) return;
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setBusy(true);
    setReceipt(undefined);
    setError(undefined);
    origin.publish();
    let registered = false;
    const queryId = crypto.randomUUID();
    const cancel = () => { if (registered) void platform.cancelQuery(queryId).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    const verify = async () => {
      if (!origin.current() || !(await origin.verify()) || !origin.current() || signal.aborted) throw new Error("stale");
    };
    try {
      await verify();
      if (signal.aborted || !origin.current()) return;
      const result = await api.execute({ ...target, sql: preview.data.sql, binding: preview.data.binding, queryId }, () => {
        registered = true;
        if (signal.aborted) cancel();
      });
      if (signal.aborted) return;
      if (!validSample(result, queryId, target.column)) throw new Error("failed");
      await verify();
      if (signal.aborted || !origin.current()) return;
      // Deliberately copy only aggregate counts. Never forward raw result objects to Code.
      const value = { queryId, label: targetName(table, column), at: Date.now(),
        durationMs: result.durationMs, sampled: result.sampled, nulls: result.nulls };
      origin.publish(value);
      setReceipt(value);
    } catch (cause) {
      if (!signal.aborted) setError(checkError(cause instanceof Error ? cause.message : cause));
    } finally {
      signal.removeEventListener("abort", cancel);
      if (running.current === controller) {
        running.current = null;
        setBusy(false);
      }
    }
  };
  const failure = preview.isError ? checkError(preview.error) : error;
  return <ModalSurface label={t("codeDb.title")} onDismiss={back}>
    <div className="code-check-dialog ds-surface">
      <h2>{t("codeDb.title")}</h2>
      <p>{origin.label}</p>
      <div className="code-check-target">
        <strong>{profile.displayName} · {snapshot.database.name}</strong>
        <ConnectionEnvironmentBadge environment={environment} />
      </div>
      <p>{targetName(table)} · {new Date(snapshot.capturedAt).toLocaleString()}</p>
      <label>{t("codeDb.column")}
        <select className="ds-select" value={column} disabled={busy} onChange={event => {
          setColumn(event.target.value);
          origin.publish();
          setReceipt(undefined);
          setError(undefined);
        }}>
          <option value="">{t("codeDb.tableOnly")}</option>
          {table.columns.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
        </select>
      </label>
      {preview.isPending ? <p role="status">{t("codeDb.loading")}</p>
        : preview.data && <pre><code>{preview.data.sql}</code></pre>}
      <p>{t("codeDb.scope")}</p>
      {failure && <p role="alert">{t(`codeDb.${failure}`)}</p>}
      {receipt && <SampleSummary receipt={receipt} />}
      <footer>
        <Button data-modal-focus onClick={back}>{t("codeDb.back")}</Button>
        {busy ? <Button onClick={stop}>{t("codeDb.stop")}</Button>
          : preview.isError ? <Button disabled={preview.isFetching} onClick={() => void preview.refetch()}>{t("codeDb.retry")}</Button>
            : <Button variant="primary" disabled={!preview.data || preview.isFetching || error === "stale"} onClick={() => void run()}>
                {t("codeDb.run")}
              </Button>}
      </footer>
      <DialogGrip windowKey="code-db-review" minWidth={420} />
    </div>
  </ModalSurface>;
}
