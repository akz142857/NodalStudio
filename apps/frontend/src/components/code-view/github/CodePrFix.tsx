import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { DialogGrip } from "../../../design-system/DialogGrip";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import type { CodeReviewAgentHandoffPayload } from "../../agents/agent-draft-attachments";
import { roundError, type RoundContext } from "../code-review-rounds";
import { feedbackExcerpt } from "./pr-fix-evidence";
import { preparePrFix, type FixRequest } from "./pr-fix-round";
import "../code-delivery.css";
import "./pr-feedback.css";

interface Props {
  request: FixRequest;
  context?: RoundContext;
  available: boolean;
  watchKey: string;
  onCancel(this: void): void;
  onDraft(this: void, payload: CodeReviewAgentHandoffPayload): void;
}

export function CodePrFix({ request, context, available, watchKey, onCancel, onDraft }: Props) {
  const { t } = useI18n();
  const { item, feedback } = request;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReturnType<typeof roundError>>();
  const epoch = useRef(0);
  const pending = useRef(false);
  const enabled = available && context && context.branch === item.headRef && !context.historical &&
    item.headRef !== item.baseRef && !item.isFork && item.state === "open";
  useLayoutEffect(() => () => { epoch.current++; },
    [available, watchKey, context?.taskId, context?.taskRevision, context?.projectId, request]);
  const dismiss = () => { epoch.current++; onCancel(); };
  async function submit() {
    if (!context || !enabled || pending.current) return;
    pending.current = true;
    const ticket = ++epoch.current;
    setBusy(true);
    setError(undefined);
    try {
      const payload = await preparePrFix(context, request, { title: t("codeCi.title"), lead: t("codeCi.instructions") },
        () => ticket === epoch.current);
      if (ticket === epoch.current) onDraft(payload);
    } catch (cause) {
      setError(roundError(cause));
    } finally { pending.current = false; setBusy(false); }
  }
  return <ModalSurface label={t("codeCi.title")} onDismiss={dismiss}>
    <section className="code-delivery ds-surface">
      <header><strong>{t("codeCi.title")}</strong><span>PR #{item.number}</span></header>
      <div className="code-pr-fix-body">
        <p>{item.owner}/{item.repo} · {item.headRef} · <code>{item.headSha?.slice(0, 12)}</code></p>
        {context && <p>{context.path}</p>}
        <p>{t("codeCi.preview")}</p>
        <pre>{feedbackExcerpt(feedback)}</pre>
        {!enabled && <p role="status">{t("codeCi.switch", { branch: item.headRef ?? "HEAD" })}</p>}
        {error && <p role="alert">{error === "scope" || error === "stale" ?
          t("codeCi.stale") : t(`codeReview.round.${error}`)}</p>}
        <div className="code-ci-controls">
          <Button size="small" data-modal-focus onClick={dismiss}>{t("codeReview.cancel")}</Button>
          {enabled && <Button size="small" variant="primary" busy={busy} onClick={() => void submit()}>
            {t("codeCi.draft")}</Button>}
        </div>
      </div>
      <DialogGrip windowKey="pr-fix" minWidth={420} />
    </section>
  </ModalSurface>;
}
