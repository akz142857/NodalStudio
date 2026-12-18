import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { Root } from "../../platform/docs";
import { ActionIcon } from "../ActionIcon";
import { errorText } from "./error";
import { relatedDocuments, dismissSuggestion, type Evidence, type Suggestion } from "./related";
import type { Match } from "./retrieve";
import type { Session } from "./session";

export function RelatedDocuments({
  session,
  root,
  evidence,
  query,
  choose,
  manual,
  close,
}: {
  session: Session;
  root: Root;
  evidence: Evidence;
  query: string;
  choose: (match: Match) => void;
  manual: () => void;
  close: () => void;
}) {
  const { t } = useI18n();
  const [items, show] = useState<Suggestion[]>();
  const [partial, limit] = useState(false);
  const [error, fail] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void relatedDocuments(session, root, evidence, query, signal).then(
      (result) => {
        if (!signal.aborted) {
          show(result.items);
          limit(result.partial);
        }
      },
      (err) => {
        if (!signal.aborted) fail(errorText(t, err));
      },
    );
    return () => controller.abort();
  }, [session, root, evidence, query, t]);
  const title = t("docs.findRelated");
  return (
    <ModalSurface label={title} onDismiss={close}>
      <div className="docs-shade">
        <section className="ds-surface docs-dialog docs-organize">
          <h3 className="docs-row">
            <ActionIcon name="search" />
            {title}
          </h3>
          <p>
            {root.path} · {t("docs.localLookup")}
          </p>
          <div className="docs-scroll">
            {error ? (
              <p role="alert">{error}</p>
            ) : (
              !items?.length && <p role="status">{t(items ? "docs.empty" : "docs.looking")}</p>
            )}
            {items?.map(({ match, linked, id }) => (
              <div key={id}>
                <strong>
                  {match.path} · L{match.line}
                </strong>
                <p>{t(linked ? "docs.relatedSource" : "docs.relatedMatch")}</p>
                <pre>
                  {match.text.slice(0, 360)}
                  {match.text.length > 360 && "…"}
                </pre>
                <footer>
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={() => {
                      dismissSuggestion(id);
                      show(items.filter((item) => item.id !== id));
                    }}
                  >
                    {t("docs.ignoreSuggestion")}
                  </Button>
                  <Button size="small" onClick={() => choose(match)}>
                    {t("docs.reviewUpdate")}
                  </Button>
                </footer>
              </div>
            ))}
            {partial && <p role="status">{t("docs.partial")}</p>}
          </div>
          <footer>
            <Button onClick={close}>{t("docs.cancel")}</Button>
            <Button onClick={manual}>{t("docs.choose")}</Button>
          </footer>
          <DialogGrip windowKey="docs-related" />
        </section>
      </div>
    </ModalSurface>
  );
}
