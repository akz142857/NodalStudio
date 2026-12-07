import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { worktreePathKey, worktreeReasons, type ManagedWorktreeItem, type WorktreeInspectRequest } from "./managed-worktree-items";

export function ManagedWorktreeList({
  items, request, onInspectHandled, actionPath, onOpenChanges, onPreserve, onClean, linkedAgentIds, onOpenAgent,
}: {
  items: readonly ManagedWorktreeItem[];
  request?: WorktreeInspectRequest | null;
  onInspectHandled?: (nonce: number) => void;
  actionPath?: string | null;
  onOpenChanges?: (path: string, view: "local" | "branch") => void;
  onPreserve?: (path: string, head: string) => void;
  onClean?: (path: string, force: boolean) => void;
  linkedAgentIds?: readonly string[];
  onOpenAgent?: (id: string) => void;
}) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const lastHandledRequest = useRef<number | null>(null);
  const lastFallbackFocus = useRef<number | null>(null);
  const [confirmation, setConfirmation] = useState<{ path: string; force: boolean; evidence: string } | null>(null);

  useLayoutEffect(() => {
    if (!request || lastHandledRequest.current === request.nonce) return;
    const list = listRef.current;
    if (!list) return;
    const path = request.path ? worktreePathKey(request.path) : null;
    const row = path
      ? Array.from(list.querySelectorAll<HTMLElement>("[data-worktree-path]"))
        .find((element) => element.dataset.worktreePath === path) ?? null
      : null;
    if (row) {
      row.scrollIntoView?.({ block: "nearest" });
      row.focus({ preventScroll: true });
      lastHandledRequest.current = request.nonce;
      onInspectHandled?.(request.nonce);
      return;
    }
    if (lastFallbackFocus.current !== request.nonce) {
      list.scrollIntoView?.({ block: "nearest" });
      list.focus({ preventScroll: true });
      lastFallbackFocus.current = request.nonce;
    }
    if (!path || items.length > 0) {
      lastHandledRequest.current = request.nonce;
      onInspectHandled?.(request.nonce);
    }
  }, [items, onInspectHandled, request]);

  return (
    <div ref={listRef} className="agents-managed-worktree-list" tabIndex={-1}
      aria-label={t("agentsWorkspace.worktreeHygieneTitle")}>
      {items.length === 0 && <p>{t("agentsWorkspace.worktreeEmpty")}</p>}
      {items.map(({ entry, reference, agents }) => {
        const reasons = worktreeReasons(entry, t);
        const inUse = entry.activeCliSessions > 0 || entry.activeTerminalSessions > 0
          || entry.blockReasons.includes("active_workspace");
        const canForce = !inUse && !entry.safeToClean && entry.needsAttention
          && (entry.exists || !entry.headSha);
        const evidence = JSON.stringify(entry);
        const confirming = confirmation?.path === entry.path && confirmation.evidence === evidence;
        const cleanLabel = entry.safeToClean
          ? t(entry.exists ? "agentsWorkspace.worktreeHygieneClean" : "agentsWorkspace.worktreeRemoveRegistration")
          : t("agentsWorkspace.worktreeHygieneForceClean");
        return (
          <article key={entry.path} data-worktree-path={worktreePathKey(entry.path)}
            className="agents-managed-worktree-item" tabIndex={-1} aria-label={entry.name}
            data-attention={entry.needsAttention || undefined}>
            <header>
              <ActionIcon name="folder" />
              <strong title={entry.path}>{entry.name}</strong>
              {reference && <span>{reference}</span>}
              {entry.needsAttention && (
                <span className="agents-worktree-roster-indicator" title={t("agentsWorkspace.worktreeNeedsInspection")}>
                  <ActionIcon name="warning" />
                </span>
              )}
            </header>
            {entry.exists && (
              <p>{entry.branch ?? t("agentsWorkspace.worktreeHygieneDetached")}
                {entry.headSha && <code>{entry.headSha.slice(0, 8)}</code>}
              </p>
            )}
            {reasons && <p>{reasons}</p>}
            <div className="agents-managed-worktree-links">
              {agents.length === 0 && <span>{t("agentsWorkspace.worktreeNoLinkedAgent")}</span>}
              {agents.map((agent) => linkedAgentIds?.includes(agent.id) && onOpenAgent ? (
                <button key={agent.id} type="button" className="agents-workspace-link-btn"
                  aria-label={t("agentsWorkspace.worktreeOpenAgent", { name: agent.label })}
                  onClick={() => onOpenAgent(agent.id)}>
                  <ActionIcon name="agent" /> {agent.label}
                </button>
              ) : <span key={agent.id}>{agent.label}</span>)}
            </div>
            <div className="agents-managed-worktree-actions">
              {onOpenChanges && entry.exists && (
                <Button type="button" variant="ghost" size="small" disabled={Boolean(actionPath)}
                  onClick={() => onOpenChanges(entry.path,
                    entry.unpushedCommits > 0 && entry.dirtyFiles === 0 && entry.untrackedFiles === 0 ? "branch" : "local")}>
                  {t("agentsWorkspace.worktreeViewChanges")}
                </Button>
              )}
              {onPreserve && entry.headSha && !entry.branch && entry.unpushedCommits > 0 && (
                <Button type="button" variant="secondary" size="small" disabled={Boolean(actionPath)}
                  onClick={() => onPreserve(entry.path, entry.headSha!)}>
                  {t("agentsWorkspace.worktreeKeepBranch")}
                </Button>
              )}
              {onClean && (entry.safeToClean || canForce) && !confirming && (
                <Button type="button" variant={canForce ? "danger" : "ghost"} size="small" disabled={Boolean(actionPath)}
                  onClick={() => setConfirmation({ path: entry.path, force: canForce, evidence })}>
                  {cleanLabel}
                </Button>
              )}
              {onClean && confirming && (
                <>
                  <Button type="button" variant="ghost" size="small" onClick={() => setConfirmation(null)}>
                    {t("agentsWorkspace.worktreeCancel")}
                  </Button>
                  <Button type="button" variant="danger" size="small" disabled={Boolean(actionPath)} onClick={() => {
                    setConfirmation(null);
                    onClean(entry.path, confirmation.force);
                  }}>
                    {t(confirmation.force ? "agentsWorkspace.worktreeHygieneForceConfirm" : "agentsWorkspace.worktreeConfirmClean")}
                  </Button>
                </>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}
