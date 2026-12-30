import { useContext, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import { projectMutationScope } from "../code-view/use-startup-project";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { NATIVE_TOOL_LABELS } from "../../platform/agent-engine-registry";
import { listLocalAgentSessions } from "../../platform/local-agent-sessions";
import { workspaceGeneration } from "../../platform/workspace-storage";
import { listAgentTasks, saveAgentTask } from "../code-view/agents/agent-storage";
import { segmentUserMessage } from "../agents/lead-action";
import { pipelineTaskDraft } from "../agents/pipeline-task-draft";
import { formatCollaborationSummary, parseBudgetFromInstruction, parseTeamAssignmentFromInstruction } from "../agents/pipeline-team";
import { ActionIcon } from "../ActionIcon";
import { hasActiveKeyboardComposition } from "../keyboard-composition";
import { checkDocs, DocsContext, snapshotDoc, taskLink, useDocLinks, type DocSource, type DocTaskReturnTarget } from "./handoff";
import type { Proposal } from "./inline-assistant";
import { errorText } from "./error";
import { changeCodeProject } from "../code-view/code-project-change";
import type { Session } from "./session";

type Draft = Exclude<Proposal, { kind: "answer" }>;

export function InlineProposal({ value, change, source, session, pending, setPending, complete, manual = false }: {
  value: Draft;
  change: (next: Draft) => void;
  source: DocSource;
  session: Session;
  pending: boolean;
  setPending: (busy: boolean) => void;
  manual?: boolean;
  complete: (label: string, result?: DocTaskReturnTarget) => void;
}) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const repo = bridge?.repo;
  const links = useDocLinks(value.kind !== "chat");
  const [editing, edit] = useState(manual);
  const [confirmedRepo, confirmRepo] = useState(repo);
  const needsConfirmation = manual && !!repo && confirmedRepo !== repo;
  const generation = workspaceGeneration();
  const [selection, setSelection] = useState<{ id: string; generation: typeof generation }>();
  const select = (id: string) => setSelection({ id, generation });
  const target = value.kind === "chat" && selection?.generation !== generation ? "" : selection?.id ?? "";
  const [error, fail] = useState("");
  const [keep, retain] = useState(!source.dirty);
  const [saved, remember] = useState<ReturnType<typeof pipelineTaskDraft>>();
  const lock = useRef(false);
  const live = useRef(bridge);
  useLayoutEffect(() => {
    live.current = bridge;
    return () => { live.current = null; };
  }, [bridge]);

  const client = useQueryClient();
  const library = bridge?.library;
  const catalog = useQuery({
    queryKey: codeReviewKeys.projects, queryFn: () => library!.list(), enabled: !!library,
    networkMode: "always", retry: false,
  });
  const switchProject = useMutation({
    networkMode: "always",
    scope: projectMutationScope,
    mutationFn: async (id: string) => {
      if (!library || !live.current || live.current.repo !== repo) throw new Error("changed");
      const project = await changeCodeProject(() => library.open(id));
      await client.cancelQueries({ queryKey: codeReviewKeys.current, exact: true });
      client.setQueryData(codeReviewKeys.current, project);
      void client.invalidateQueries({ queryKey: codeReviewKeys.projects });
    },
    onMutate: () => { setPending(true); fail(""); select(""); },
    onError: err => fail(errorText(t, err)),
    onSettled: () => setPending(false),
  });
  const project = catalog.data?.projects.find(p => p.id === bridge?.savedProjectId);
  const projectRoot = project?.path ?? bridge?.projectRoot;
  const conversations = useQuery({
    queryKey: ["docs-conversations", repo, projectRoot, generation],
    enabled: value.kind === "chat" && !!repo && !!projectRoot && generation !== undefined,
    queryFn: async () => {
      return (await listLocalAgentSessions(projectRoot!)).filter(row =>
        row.source === "nodal" && row.worktreePath && row.worktreeId !== null &&
        row.engine !== "model_api" && !row.compareRunId && !row.pipelineReadOnly);
    }, retry: false, networkMode: "always",
  });
  const tasks = useQuery({
    queryKey: ["docs-link-tasks", repo], queryFn: () => listAgentTasks(repo!),
    enabled: value.kind === "link" && !!repo && !!bridge?.canTask,
    retry: false, networkMode: "always",
  });
  const task = tasks.data?.find(item => item.id === target && item.repoKey === repo);
  const previous = links.data?.sources.find(item => item.task === target && item.repo === repo);
  const conversation = conversations.data?.find(item => item.localSessionId === target);
  const valid = value.kind === "task" ? !!(value.title.trim() && value.goal.trim() && value.criteria.some(c => c.trim()))
    : value.kind === "link" ? !!task && !source.dirty && !!links.data
    : !!value.message.trim() && (!target || !!conversation);

  async function confirm() {
    if (needsConfirmation || !bridge || !repo || (saved && saved.repoKey !== repo) || !valid || pending || lock.current || hasActiveKeyboardComposition(document.activeElement)) return;
    lock.current = true;
    setPending(true);
    fail("");
    try {
      const file = source.repo === repo ? source : await snapshotDoc(session, repo, source.path, source);
      const verify = async () => {
        await checkDocs(session, repo, [file]);
        if (live.current?.repo !== repo || live.current.session !== session ||
            (value.kind !== "chat" && !live.current.canTask)) throw new Error("changed");
      };
      if (value.kind === "chat") {
        if (generation !== workspaceGeneration()) throw new Error("changed");
        if (conversation) {
          const latest = (await conversations.refetch({ throwOnError: true })).data?.find(row => row.localSessionId === target);
          if (!latest || latest.engine !== conversation.engine || latest.worktreePath !== conversation.worktreePath ||
              latest.cwd !== conversation.cwd || latest.providerSessionId !== conversation.providerSessionId)
            throw new Error("changed");
        }
        await verify();
        if (generation !== workspaceGeneration()) throw new Error("changed");
        if (!live.current?.forward({ source: { ...file, id: crypto.randomUUID() }, kind: "chat", draft: { message: value.message.trim(), conversation } })) {
          fail(t("handoff.full"));
        }
        return;
      }
      if (value.kind === "link") {
        const current = (await listAgentTasks(repo)).find(row => row.id === target && row.repoKey === repo);
        if (!current || !task || task.revision !== current.revision || current.goal !== task.goal ||
            current.title !== task.title || current.acceptanceCriteria !== task.acceptanceCriteria) throw new Error("changed");
        await verify();
        await links.update(taskLink(file, task, previous));
        complete(t("docs.inline.linked"), { repo, taskId: task.id, revision: task.revision, title: task.title });
        return;
      }
      await verify();
      // A selected quotation is document content, never a command to configure a team or budget.
      const instructionText = manual ? "" : segmentUserMessage(value.goal.trim()).instructionText;
      const teamCheck = parseTeamAssignmentFromInstruction(instructionText, ["codex", "claude_code", "antigravity"]);
      if (teamCheck.source === "invalid") {
        const engineName = teamCheck.invalidEngine ? NATIVE_TOOL_LABELS[teamCheck.invalidEngine] : "";
        const alternatives = teamCheck.alternatives.map(formatCollaborationSummary).join(" / ");
        fail(teamCheck.reason === "reviewer_unsupported"
          ? t("agentPipeline.pair.invalidReviewer", {
            engine: engineName,
            alternatives: alternatives || t("agentPipeline.pair.chooseOther"),
          })
          : t("agentPipeline.pair.chooseOther"));
        return;
      }
      const budgetCheck = parseBudgetFromInstruction(instructionText);
      if (budgetCheck.specified && !budgetCheck.valid) {
        fail(t("agentPipeline.settings.budgetHelp"));
        return;
      }
      const draftOptions = (teamCheck.source === "explicit" || budgetCheck.specified)
        ? {
          priority: 0,
          confirmEach: false,
          ...(teamCheck.source === "explicit" ? { collaboration: teamCheck.pair } : {}),
          ...(budgetCheck.specified && budgetCheck.valid ? { budget: budgetCheck.budget } : {}),
        }
        : undefined;
      const draft = saved ?? pipelineTaskDraft({
        repoKey: repo, title: value.title.trim(), goal: value.goal.trim(),
        acceptanceCriteria: value.criteria.map(c => c.trim()).filter(Boolean).join("\n"),
        ...(draftOptions ? { options: draftOptions } : {}),
      });
      if (!saved) await saveAgentTask(draft);
      if (keep) {
        remember(draft);
        try {
          await links.update(taskLink(file, draft));
        } catch {
          fail(t("docs.bindFailed"));
          return;
        }
      }
      complete(t("docs.inline.saved"), { repo, taskId: draft.id, revision: draft.revision, title: draft.title });
    } catch (err) {
      fail(errorText(t, err));
    } finally {
      lock.current = false;
      setPending(false);
    }
  }

  return <div className="docs-inline-proposal">
    {value.kind === "task" && (editing ? <fieldset disabled={pending || !!saved}>
      <label>{t("agentPipeline.board.taskTitle")}<input value={value.title} onChange={e => change({ ...value, title: e.target.value })} /></label>
      <label>{t("taskEvidence.goal")}<textarea rows={2} value={value.goal} onChange={e => change({ ...value, goal: e.target.value })} /></label>
      <label>{t("taskEvidence.criteria")}<textarea rows={3} value={value.criteria.join("\n")} onChange={e => change({ ...value, criteria: e.target.value.split("\n") })} /></label>
    </fieldset> : <>
      <strong>{value.title}</strong>
      <div>{value.goal}</div>
      <div className="docs-inline-note"><b>{t("taskEvidence.criteria")}</b> {value.criteria.join("\n")}</div>
    </>)}
    {value.kind === "chat" && <textarea disabled={pending} aria-label={t("handoff.body")} rows={3} value={value.message}
      onChange={e => change({ ...value, message: e.target.value })} />}
    {value.kind === "link" && <>
      <strong>{t("docs.linkExisting")}</strong>
      <select disabled={pending} aria-label={t("docs.pickTask")} value={target} onChange={e => select(e.target.value)}>
        <option value="">{tasks.data?.length === 0 ? t("codeReview.agents.handoff.noTasks") : t("docs.pickTask")}</option>
        {tasks.data?.map(item => <option key={item.id} value={item.id}>{item.title} · {t("taskEvidence.revision", { revision: item.revision })}</option>)}
      </select>
      {task && <div>{task.goal}{"\n"}{task.acceptanceCriteria}</div>}
      {previous && <div className="docs-inline-note">{t("docs.inline.replace", { path: previous.path })}</div>}
      {tasks.isError && <span role="alert">{t("docs.failed")}</span>}
    </>}
    <div className="docs-inline-row">
      {library && catalog.data?.projects.length ? (
        <select aria-label={t("docs.inline.project")} title={t("docs.inline.project")} disabled={pending || !!saved}
          value={project?.id ?? ""} onChange={e => {
            if (e.target.value === "open-code") bridge?.openCode();
            else switchProject.mutate(e.target.value);
          }}>
          {!project && <option value="" disabled>{bridge?.project ?? t("docs.noProject")}</option>}
          {catalog.data.projects.map(item => <option key={item.id} value={item.id} title={item.path}>
            {item.name}{catalog.data.projects.some(other => other.id !== item.id && other.name === item.name) ? " · " + item.path : ""}
          </option>)}
          <option value="open-code">{t("docs.changeProject")}</option>
        </select>
      ) : <Button size="small" variant="ghost" disabled={pending || !!saved || !bridge} onClick={() => bridge?.openCode()} title={t("docs.changeProject")}>
        <ActionIcon name="folder" />{bridge?.project ?? t("docs.changeProject")}<ActionIcon name="externalLink" />
      </Button>}
      {value.kind === "chat" && <select disabled={pending} value={target} aria-label={t("docs.toChat")} onChange={e => select(e.target.value)}>
        <option value="">{t("agentsWorkspace.sessions.new")}</option>
        {conversations.data?.map(item => <option key={item.localSessionId} value={item.localSessionId}>
          {item.title} · {item.engine} · {item.branch ?? item.worktreePath}
        </option>)}
      </select>}
      {!manual && value.kind === "task" && !saved && <Button size="small" variant="ghost" disabled={pending} onClick={() => edit(!editing)}>
        {t(editing ? "docs.back" : "docs.inline.edit")}
      </Button>}
      {manual && repo && projectRoot && <span title={projectRoot}>{projectRoot}</span>}
      {needsConfirmation && <Button size="small" disabled={pending || !!saved} onClick={() => confirmRepo(repo)}>
        {t("docs.confirmProject", { project: bridge?.project ?? repo })}
      </Button>}
      <Button className="docs-inline-primary" variant="primary" size="small" disabled={needsConfirmation || !valid || !repo || (!!saved && saved.repoKey !== repo) || (value.kind !== "chat" && !bridge?.canTask)}
        busy={pending} onClick={() => void confirm()}>
        {t(saved ? "docs.retry" : value.kind === "task" ? "agentPipeline.board.saveDraft" :
          value.kind === "chat" ? "docs.inline.open" : "docs.confirmLink")}
      </Button>
    </div>
    {value.kind === "task" && !source.dirty && editing && <label>
      <input type="checkbox" checked={keep} disabled={pending || !!saved} onChange={e => retain(e.target.checked)} /> {t("docs.keepSource")}
    </label>}
    {(!manual || !repo || !bridge?.canTask) && <div className="docs-inline-note">{!repo ? t("docs.noProject") : value.kind !== "chat" && !bridge?.canTask ? t("docs.inline.noPipeline") :
      value.kind === "chat" ? t("docs.inline.unsent") : value.kind === "task" ? t("docs.inline.history") :
      t(source.dirty ? "docs.saveBeforeLink" : "docs.linkHint")}</div>}
    {saved && saved.repoKey !== repo && <div role="alert">{t("handoff.projectChanged")}</div>}
    {error && <div role="alert">{error}</div>}
  </div>;
}
