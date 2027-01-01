import { useEffect, useRef, useState } from "react";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { inspectMoves, type Move, type Impact } from "./move-impact";
import type { Session } from "./session";
import { MoveImpact } from "./MoveImpact";

export function useMoveReview(session: Session) {
  const { t } = useI18n();
  const current = useRef<AbortController | null>(null);
  const [review, show] = useState<{ moves: Move[]; report: Impact; decide: (ok: boolean) => void }>();
  const root = session.root;
  useEffect(() => () => current.current?.abort(), [root]);
  async function approve(moves: Move[]) {
    if (!root || root !== session.root || session.busy || current.current) return false;
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    try {
      const report = await inspectMoves(session, root, moves, signal);
      if (!report.partial && !report.incoming.length && !report.outgoing.length && !report.ambiguous.length) return true;
      const ok = await new Promise<boolean>(decide => {
        signal.addEventListener("abort", () => decide(false), { once: true });
        show({ moves, report, decide });
      });
      return ok && root === session.root && !signal.aborted;
    } finally {
      current.current = null;
      show(undefined);
    }
  }
  const dialog = review && <ModalSurface label={t("docs.impact.title")} onDismiss={() => review.decide(false)}>
    <div className="docs-shade">
      <section className="ds-surface docs-dialog">
        <h3>{t("docs.impact.title")}</h3>
        <ul className="docs-batch-list">
          {review.moves.slice(0, 20).map(({ path, target }) => <li key={path}>{path} → {target}</li>)}
          {review.moves.length > 20 && <li>+{review.moves.length - 20}</li>}
        </ul>
        <MoveImpact report={review.report} />
        <footer>
          <Button data-modal-focus onClick={() => review.decide(false)}>{t("docs.cancel")}</Button>
          <Button variant="primary" onClick={() => review.decide(true)}>{t("docs.impact.continue")}</Button>
        </footer>
        <DialogGrip windowKey="docs-move-review" />
      </section>
    </div>
  </ModalSurface>;
  return { approve, dialog };
}
