import { DialogGrip } from "../../design-system/DialogGrip";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { docs, type TaskSource } from "../../platform/docs";
import { resolveCodeProjectRepoKey } from "../../platform/code-review";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import { projectMutationScope } from "../code-view/use-startup-project";
import { changeCodeProject, isCodeWorkBlocked } from "../code-view/code-project-change";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { DocsContext, checkDocs, snapshotDoc, taskLink, useDocLinks, type DocSource } from "./handoff";

export function DocTransfer({ source: initial, close }: { source: DocSource; close: () => void }) {
  const bridge = useContext(DocsContext)!;
  const { t } = useI18n();
  const links = useDocLinks();
  const [source, bind] = useState(initial);
  const latest = useRef<typeof bridge | null>(bridge);
  useLayoutEffect(() => {
    latest.current = bridge;
    return () => {
      latest.current = null;
    };
  }, [bridge]);
  const linked = links.data?.projects.some(([f, r]) => f === source.folder && r === source.repo);
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const client = useQueryClient();
  const library = bridge.library;
  function uniqueLink(projects: [string, string][]) {
    const saved = projects.filter(([folder]) => folder === source.folder);
    return saved.length === 1 ? saved[0][1] : undefined;
  }
  const candidate = !source.repo && !bridge.repo && links.data ? uniqueLink(links.data.projects) : undefined;
  const catalog = useQuery({
    queryKey: codeReviewKeys.projects,
    queryFn: () => library!.list(),
    enabled: !!candidate && !!library,
    retry: false,
    networkMode: "always",
  });
  const matches = candidate
    ? catalog.data?.projects.filter((project) => project.reviewKey === candidate)
    : [];
  const project = matches?.length === 1 ? matches[0] : undefined;
  const restore = useMutation({
    networkMode: "always",
    scope: projectMutationScope,
    mutationFn: async () => {
      const session = bridge.session;
      if (!project || !candidate || !library || !session) throw new Error("changed");
      if (session.root?.id !== source.rootId) throw new Error("changed");
      const next = await snapshotDoc(session, candidate, source.path, source);
      const associations = await docs.links();
      if (
        latest.current?.session !== session ||
        latest.current.repo ||
        client.getQueryData(codeReviewKeys.current) !== null ||
        uniqueLink(associations.projects) !== candidate
      )
        throw new Error("changed");
      const opened = await changeCodeProject(() => library.open(project.id));
      await client.cancelQueries({ queryKey: codeReviewKeys.current, exact: true });
      client.setQueryData(codeReviewKeys.current, opened);
      void client.invalidateQueries({ queryKey: codeReviewKeys.projects });
      if (resolveCodeProjectRepoKey(opened) !== candidate) throw new Error("changed");
      return next;
    },
    onMutate: () => setError(""),
    onSuccess: bind,
    onError: error => setError(t(isCodeWorkBlocked(error) ? "codeReview.edit.pending" : "docs.changed")),
  });
  const stale = !restore.isPending && (bridge.repo ?? "") !== source.repo;
  const locked = busy || restore.isPending;
  const [choices, setChoices] = useState<{ tasks: AgentTaskRecord[]; sources: TaskSource[] }>();
  const [taskId, select] = useState("");
  const task = choices?.tasks.find((item) => item.id === taskId);
  const previous = choices?.sources.find((item) => item.repo === source.repo && item.task === taskId);
  async function relink() {
    if (!source.repo || !bridge.canTask || source.dirty || pending.current || stale) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const tasks = (await listAgentTasks(source.repo)).filter((item) => item.repoKey === source.repo);
      const sources = choices ? choices.sources : (await docs.links()).sources;
      await checkDocs(bridge.session, source.repo, [source]);
      if (
        latest.current?.repo !== source.repo ||
        latest.current.session !== bridge.session ||
        !latest.current.canTask
      )
        throw new Error("changed");
      if (!choices) {
        setChoices({ tasks, sources });
        return;
      }
      const current = tasks.find((item) => item.id === taskId);
      if (
        !current ||
        !task ||
        current.revision !== task.revision ||
        current.goal !== task.goal ||
        current.title !== task.title ||
        current.acceptanceCriteria !== task.acceptanceCriteria
      )
        throw new Error("changed");
      await links.update(taskLink(source, task, previous));
      close();
    } catch {
      setError(t("docs.changed"));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function forward(kind: "chat" | "task") {
    if (!source.repo || pending.current || stale) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await checkDocs(bridge.session, source.repo, [source]);
      if (latest.current?.repo !== source.repo) throw new Error("changed");
      if (remember && !linked) await links.update({ kind: "remember", id: source.rootId, repo: source.repo });
      const current = latest.current;
      if (!current || current.repo !== source.repo || current.session !== bridge.session)
        throw new Error("changed");
      if (!current.forward({ source, kind })) setError(t("handoff.full"));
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
        if (!pending.current && !locked) close();
      }}
    >
      <div className="docs-shade">
        <div className="docs-dialog ds-surface">
          {choices ? (
            <>
              <h3>
                {t("docs.confirmLink")} · {bridge.project}
              </h3>
              {choices.tasks.length ? (
                <label>
                  {t("docs.pickTask")}
                  <select
                    value={taskId}
                    disabled={locked || stale}
                    onChange={(event) => select(event.target.value)}
                  >
                    <option value="">—</option>
                    {choices.tasks.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title} · {t("taskEvidence.revision", { revision: item.revision })} ·{" "}
                        {item.id.slice(-8)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p>{t("codeReview.agents.handoff.noTasks")}</p>
              )}
              {task && (
                <>
                  <div className="docs-scroll">
                    {previous && (
                      <p>
                        {t("docs.relatedSource")} · {previous.path}
                        {previous.line ? "#L" + previous.line : ""} ·{" "}
                        {t("taskEvidence.revision", { revision: previous.revision })}
                      </p>
                    )}
                    <strong>{t("taskEvidence.goal")}</strong>
                    <pre>{task.goal}</pre>
                    {task.acceptanceCriteria && (
                      <>
                        <strong>{t("taskEvidence.criteria")}</strong>
                        <pre>{task.acceptanceCriteria}</pre>
                      </>
                    )}
                    <strong>
                      {source.path}
                      {source.line ? "#L" + source.line : ""} ·{" "}
                      {t(source.selection ? "docs.selection" : "docs.full")}
                    </strong>
                    <pre>{source.text}</pre>
                  </div>
                  <p>{t("docs.linkHint")}</p>
                </>
              )}
              {(error || stale) && <p role="alert">{error || t("handoff.projectChanged")}</p>}
              <footer>
                <Button
                  disabled={locked}
                  onClick={() => {
                    setChoices(undefined);
                    select("");
                    setError("");
                  }}
                >
                  {t("docs.back")}
                </Button>
                <Button variant="primary" disabled={locked || stale || !task} onClick={() => void relink()}>
                  {t("docs.confirmLink")}
                </Button>
              </footer>
            </>
          ) : (
            <>
              <h3 className="docs-row">
                <ActionIcon name="agent" />
                {t("docs.transfer")}
              </h3>
              <div className="docs-row">
                {project && library ? (
                  <Button
                    size="small"
                    disabled={locked}
                    title={project.path}
                    onClick={() => restore.mutate()}
                  >
                    <ActionIcon name="folderOpen" />
                    {t("docs.openLinked", { project: project.name })}
                  </Button>
                ) : (
                  <strong>{bridge.project || t("docs.noProject")}</strong>
                )}
                <Button
                  size="small"
                  variant="ghost"
                  disabled={locked}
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
              {source.repo &&
                bridge.canTask &&
                (source.dirty ? (
                  <p>{t("docs.saveBeforeLink")}</p>
                ) : (
                  <div>
                    <Button
                      variant="ghost"
                      size="small"
                      disabled={locked || stale}
                      onClick={() => void relink()}
                    >
                      {t("docs.linkExisting")}
                    </Button>
                  </div>
                ))}
              {source.repo && !linked && (
                <label className="docs-remember">
                  <input
                    type="checkbox"
                    disabled={locked}
                    checked={remember}
                    onChange={(e) => setRemember(e.target.checked)}
                  />
                  {t("docs.remember")}
                </label>
              )}
              {(error || stale) && <p role="alert">{error || t("handoff.projectChanged")}</p>}
              <footer>
                <Button disabled={locked} onClick={close}>
                  {t("docs.cancel")}
                </Button>
                {source.repo && bridge.canTask && (
                  <Button disabled={busy || stale} onClick={() => void forward("task")}>
                    {t("agentsWorkspace.newTask")}
                  </Button>
                )}
                {source.repo && (
                  <Button
                    data-modal-focus
                    variant="primary"
                    disabled={busy || stale}
                    onClick={() => void forward("chat")}
                  >
                    {t("docs.toChat")}
                  </Button>
                )}
              </footer>
            </>
          )}
          <DialogGrip windowKey="docs-transfer" />
        </div>
      </div>
    </ModalSurface>
  );
}
