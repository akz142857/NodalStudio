import { useContext, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { DocsContext, checkDocs, useDocLinks, type DocSource } from "./handoff";

export function DocTransfer({ source, close }: { source: DocSource; close: () => void }) {
  const bridge = useContext(DocsContext)!;
  const { t } = useI18n();
  const links = useDocLinks();
  const linked = links.data?.projects.some(([f, r]) => f === source.folder && r === source.repo);
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const stale = (bridge.repo ?? "") !== source.repo;
  async function forward(kind: "chat" | "task") {
    if (!source.repo || pending.current || stale) return;
    pending.current = true;
    setBusy(true);
    try {
      await checkDocs(bridge.session, source.repo, [source]);
      if (remember && !linked) await links.update({ kind: "remember", id: source.rootId, repo: source.repo });
      if (!bridge.forward({ source, kind })) setError(t("handoff.full"));
      else close();
    } catch {
      setError(t("docs.changed"));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <ModalSurface
      label={t("docs.transfer")}
      onDismiss={() => {
        if (!pending.current) close();
      }}
    >
      <div className="docs-shade">
        <div className="docs-dialog ds-surface">
          <h3 className="docs-row">
            <ActionIcon name="agent" />
            {t("docs.transfer")}
          </h3>
          <div className="docs-row">
            <strong>{bridge.project || t("docs.noProject")}</strong>
            <Button
              size="small"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                close();
                bridge.openCode();
              }}
            >
              {t("docs.changeProject")}
            </Button>
          </div>
          <details>
            <summary>
              {source.path} · {t(source.selection ? "docs.selection" : "docs.full")}
            </summary>
            <pre>{source.text}</pre>
          </details>
          {source.repo && <p>{t("docs.transferHint")}</p>}
          {source.repo && !linked && (
            <label className="docs-remember">
              <input
                type="checkbox"
                disabled={busy}
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
              />
              {t("docs.remember")}
            </label>
          )}
          {(error || stale) && <p role="alert">{error || t("handoff.projectChanged")}</p>}
          <footer>
            <Button disabled={busy} onClick={close}>
              {t("docs.cancel")}
            </Button>
            {source.repo && bridge.canTask && (
              <Button disabled={busy || stale} onClick={() => void forward("task")}>
                {t("agentsWorkspace.newTask")}
              </Button>
            )}
            {source.repo && (
              <Button data-modal-focus variant="primary" disabled={busy || stale} onClick={() => void forward("chat")}>
                {t("docs.toChat")}
              </Button>
            )}
          </footer>
        </div>
      </div>
    </ModalSurface>
  );
}
