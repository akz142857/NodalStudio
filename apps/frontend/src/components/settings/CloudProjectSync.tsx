import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { CloudAuditEntry, SyncDiagnostic } from "../../platform/settings-types";
import type { CloudResolution, CloudReview, NodalStudioPlatform, SyncProjectInput, SyncProjectResult } from "../../platform/types";
import { SettingsGroup } from "./SettingsControls";

type Side = CloudResolution["other"];

function ReviewValue({ value }: { value: unknown }) {
  const { t } = useI18n();
  if (value == null) return <p>{t("settings.cloudReview.absent")}</p>;
  if (typeof value !== "object") return <pre>{typeof value === "string" ? value : JSON.stringify(value)}</pre>;
  const fields: Record<string, string> = {
    description: t("business.description"), owner: t("business.owner"), tags: t("business.tags"),
    name: t("business.name"), color: t("businessSupport.color"), tableKeys: t("business.tables"),
    objectKey: t("settings.cloudReview.object"), isCore: t("settings.cloudReview.core"),
    updatedAt: t("settings.cloudReview.updated"),
  };
  const format = (field: unknown): string => {
    if (field == null || field === "") return "—";
    if (typeof field === "boolean") return t(field ? "businessMeta.yes" : "businessMeta.no");
    if (Array.isArray(field)) return field.map(format).join(", ") || "—";
    if (typeof field === "object" && "schema" in field && "name" in field
      && typeof field.schema === "string" && typeof field.name === "string") return `${field.schema}.${field.name}`;
    return typeof field === "string" ? field : JSON.stringify(field);
  };
  return <pre>{Object.entries(value).map(([name, field]) => (
    <span key={name}><strong>{Object.hasOwn(fields, name) ? fields[name] : name}</strong>{" "}{format(field)}{"\n"}</span>
  ))}</pre>;
}

function ReviewChoices({ title, selected, onSelect, item, disabled }: {
  title: string;
  selected?: Side;
  onSelect: (side: Side) => void;
  item?: CloudReview["items"][number];
  disabled: boolean;
}) {
  const { t } = useI18n();
  const name = useId();
  return <div className="sync-diagnostics" role="group" aria-label={title}>
    <h4>{title}</h4>
    <div>
      {(["local", "remote"] as const).map((side) => (
        <section key={side}>
          <label>
            <input type="radio" name={name} checked={selected === side} disabled={disabled} onChange={() => onSelect(side)} />
            {" "}{t(side === "local" ? "settings.keepLocal" : "settings.keepRemote")}
          </label>
          {item ? <ReviewValue value={item[side]} /> : null}
        </section>
      ))}
    </div>
  </div>;
}

type PublishProps = {
  platform: NodalStudioPlatform;
  input: SyncProjectInput;
  disabled: boolean;
  onStart: () => void;
  onPublished: (result: SyncProjectResult) => Promise<void>;
  onBackgroundSuccess: () => Promise<void>;
  children: ReactNode;
};

// Reviews and errors belong to this panel. A confirmed write belongs to the
// source even if the user has already navigated away.
function Publish({ platform, input, disabled, onStart, onPublished, onBackgroundSuccess, children }: PublishProps) {
  const { t } = useI18n();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [review, setReview] = useState<CloudReview>();
  const [choices, setChoices] = useState(new Map<string, Side>());
  const [other, setOther] = useState<Side>();
  const [replaced, setReplaced] = useState(false);
  const complete = other && review?.items.every(({ key }) => choices.has(key));

  async function publish() {
    if (disabled || pending || (review && !complete)) return;
    onStart();
    setPending(true);
    setError("");
    try {
      const result = review && other
        ? await platform.syncProject(input, { token: review.token, other, choices: Object.fromEntries(choices) })
        : await platform.syncProject(input);
      if (!mounted.current) {
        if (!("review" in result)) await onBackgroundSuccess();
        return;
      }
      setChoices(new Map());
      setOther(undefined);
      if ("review" in result) {
        setReview(result.review);
        setReplaced(Boolean(review));
      } else {
        setReview(undefined);
        await onPublished(result);
      }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : t("settings.operationFailed"));
    } finally {
      if (mounted.current) setPending(false);
    }
  }

  return <>
    <fieldset className="settings-group setting-action-row" disabled={pending}>
      {!review && <Button busy={pending} disabled={disabled} onClick={() => void publish()}>{t("settings.publishNow")}</Button>}
      {children}
    </fieldset>
    {review && <SettingsGroup title={t("settings.cloudReview.title", { version: review.version })}>
      <div className="project-policy">
        <p role="status">{t(replaced ? "settings.cloudReview.changed" : "settings.cloudReview.hint")}</p>
        {review.items.map((item) => (
          <ReviewChoices key={item.key} item={item} disabled={disabled || pending}
            title={t(item.kind === "annotation" ? "settings.cloudReview.annotation" : "settings.cloudReview.domain", { label: item.label })}
            selected={choices.get(item.key)} onSelect={(side) => setChoices((prev) => new Map(prev).set(item.key, side))} />
        ))}
        <ReviewChoices title={t("settings.cloudReview.other")} selected={other} onSelect={setOther} disabled={disabled || pending} />
        <div className="setting-action-row">
          <Button variant="primary" busy={pending} disabled={!complete || disabled} onClick={() => void publish()}>
            {t("settings.cloudReview.apply")}
          </Button>
          <Button disabled={pending} onClick={() => { setReview(undefined); setChoices(new Map()); setOther(undefined); setError(""); }}>
            {t("business.cancel")}
          </Button>
        </div>
      </div>
    </SettingsGroup>}
    {error && <p role="alert">{error}</p>}
  </>;
}

type CloudProjectSyncProps = {
  platform: NodalStudioPlatform;
  input: SyncProjectInput;
  settingsKey: string;
  disabled: boolean;
  offline: boolean;
  formatTimestamp: (value: string) => string;
  onReload: () => Promise<void>;
};

// Keep the refreshed diagnostics when a successful publish advances the base
// version. The parent keys this scope by the actual source and cloud target.
export function CloudProjectSync({ platform, input, settingsKey, disabled, offline, formatTimestamp, onReload }: CloudProjectSyncProps) {
  const { t } = useI18n();
  const [diagnostics, setDiagnostics] = useState<SyncDiagnostic[]>([]);
  const [audit, setAudit] = useState<CloudAuditEntry[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function refreshQueue() {
    setDiagnostics(await platform.listSyncDiagnostics(input.sourceId));
  }

  async function run(action: () => Promise<void>, success = "") {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
      setMessage(success);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("settings.operationFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function onPublished({ skippedChangeSet }: SyncProjectResult) {
    const notice = t(skippedChangeSet ? "settings.cloudReview.skippedChangeSet" : "settings.metadataPublished");
    await run(async () => {
      setDiagnostics([]);
      const results = await Promise.allSettled([onReload(), refreshQueue()]);
      if (results.some((result) => result.status === "rejected")) {
        const failure = t("settings.cloudReview.refreshFailed");
        throw new Error(skippedChangeSet ? `${notice} ${failure}` : failure);
      }
    }, notice);
  }

  return <>
    <Publish key={settingsKey} input={input} platform={platform} disabled={disabled || offline || busy}
      onStart={() => { setMessage(""); setError(""); }} onPublished={onPublished} onBackgroundSuccess={onReload}>
      <Button disabled={busy || !input.sourceId} onClick={() => void run(refreshQueue)}>{t("settings.inspectOfflineQueue")}</Button>
      <Button disabled={busy || !diagnostics.length} onClick={() => void run(
        () => navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2)), t("settings.redactedQueueDiagnosticsCopied"),
      )}>{t("settings.copyDiagnostics")}</Button>
      <Button disabled={busy || !input.sourceId || !input.projectId || offline} onClick={() => void run(async () => {
        setAudit(await platform.listCloudAudit(input.sourceId));
      })}>{t("settings.viewAudit")}</Button>
    </Publish>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
    {diagnostics.length > 0 && <div className="sync-diagnostics">{diagnostics.map((item) => (
      <div key={item.id}><span>{item.eventKind}</span><b>{item.state} · {item.attempts} {t("settings.attempts")}</b></div>
    ))}</div>}
    {audit.length > 0 && <div className="sync-diagnostics" aria-label={t("settings.cloudAuditEvents")}>
      {audit.map((item, index) => <div key={`${item.createdAt}:${index}`}>
        <span>{item.action.replaceAll(".", " ").replace(/([A-Z])/g, " $1").replace(/^./, (letter) => letter.toUpperCase())}</span>
        <b>{formatTimestamp(item.createdAt)}</b>
      </div>)}
    </div>}
  </>;
}
