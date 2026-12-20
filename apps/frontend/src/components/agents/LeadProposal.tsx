import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { useMutation } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import { Button } from "../../design-system/Button";
import { NATIVE_TOOL_LABELS, type ReviewEngine } from "../../platform/agent-engine-registry";
import { DocsContext } from "../docs/handoff";
import { LeadExecution } from "./lead-execution-context";
import { ConfirmProposal, TopicExecution } from "./LeadExecution";
import { Session } from "../docs/session";
import { AgentContentCanvas } from "./renderer";
import type { Discussion } from "./lead-discussion";
import { agentLabel, busyProposal, extractStructuredConstraints, proposalAgent, queuedProposal, reviewerFor, type Proposal, type ProposalAgent } from "./lead-proposal";
import { checkProposalDocument, checkSavedCopy, firstChange, ProposalConflict, proposalPath, proposalText, writeProposal } from "./proposal-document";
import "./lead-proposal.css";

const noop = () => () => undefined;
const empty = () => 0;
function fileError(err: unknown) {
  const code = err instanceof Error ? err.message : String(err);
  if (["conflict", "exists", "changed", "missing"].includes(code)) return "conflict";
  if (code === "access" || code === "baseline" || code === "private") return code;
  return "write";
}

function ProposalFile({ plan, root, store, visible, repoKey }: {
  plan: Proposal; root: string; store: Discussion; visible: boolean; repoKey: string;
}) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const session = bridge?.session;
  useSyncExternalStore(session?.subscribe ?? noop, session?.snapshot ?? empty);
  const folder = session?.root;
  const file = plan.document;
  const accepted = useContext(LeadExecution)?.pipeline.leadRequests?.some(row => row.proposal === plan.id);
  const pref = JSON.stringify(["nodalstudio:proposal-folder", repoKey, root]);
  const [remember, setRemember] = useState(() => localStorage.getItem(pref));
  const automatic = !!folder && remember === folder.key;
  const inRepo = !!folder && (!!folder.git || folder.path === root || folder.path.startsWith(root + "/") || folder.path.startsWith(root + "\\"));
  const history = !!file && (!store.isCurrent(plan) || accepted);
  const current = () => (history ? store.snapshot().proposals.some(item => item.id === plan.id &&
    item.document?.digest === file?.digest) : store.isCurrent(plan)) && !store.snapshot().saveFailed;
  const operations = useMutation({
    networkMode: "always", retry: false,
    mutationFn: async (action: "choose" | "write" | "check" | "open") => {
      if (!bridge || bridge.repo !== repoKey) throw new Error("access");
      const s = session ?? new Session();
      if (!session) bridge.register(s);
      await s.init();
      if (!current()) throw new Error("changed");
      if (action === "choose") {
        await s.switchRoot();
        return;
      }
      if (action === "write") {
        if (!folder || folder !== s.root || file) throw new Error("access");
        const document = await writeProposal(plan, s, folder, root, t, current);
        await store.annotate(plan, { document });
        return;
      }
      if (!file) throw new Error("access");
      if (action === "open" && s.root?.key !== file.folder) await s.switchRoot(file.folder);
      if (action === "open" && history) await checkSavedCopy(plan, s);
      else await checkProposalDocument(plan, s, root);
      if (!current()) throw new Error("changed");
      if (action === "open") {
        const tab = await s.open(file.path);
        if (!current() || !tab || tab.version !== file.version || tab.dirty || s.active !== tab) throw new Error("conflict");
        bridge.openDocs();
      }
      return file.digest;
    },
  });
  const { mutate } = operations;
  // I1: Never auto-write proposal files to disk on render/effect; "remember" only stores
  // the user's preferred Docs destination folder for explicit manual saves.
  void visible;
  const diff = operations.error instanceof ProposalConflict
    ? firstChange(proposalText(plan, t), operations.error.diskText) : undefined;
  const verified = !!file && !file.draft && operations.data === file.digest && !operations.isError
    && folder?.key === file.folder && !session?.tabs.some(tab => tab.path === file.path && (tab.dirty || tab.version !== file.version));
  return <div className="proposal-file">
    <small>{file ? file.path : folder ? folder.path + "/" + proposalPath(plan) : t("proposal.selection")}</small>
    {!file && inRepo && <small>{t("proposal.inside")}</small>}
    {folder && (!file || automatic) && !inRepo && plan.status === "passed" && <label>
      <input type="checkbox" checked={automatic} onChange={event => {
        if (event.target.checked) localStorage.setItem(pref, folder.key);
        else localStorage.removeItem(pref);
        setRemember(event.target.checked ? folder.key : null);
      }} /> {t("proposal.rememberDefault")}
    </label>}
    <div className="proposal-actions">
      {file ? <>
        <Button size="small" disabled={operations.isPending} onClick={() => mutate("open")}>{t("proposal.open")}</Button>
        {!history && folder?.key === file.folder && !file.draft && <Button size="small" variant="ghost" disabled={operations.isPending}
          onClick={() => mutate("check")}>{t("proposal.verify")}</Button>}
        {verified && !history && <small role="status">{t("proposal.ready")}</small>}
      </> : <>
        <Button size="small" disabled={operations.isPending} onClick={() => mutate("choose")}>{t("proposal.choose")}</Button>
        {folder && <Button size="small" variant="primary" disabled={operations.isPending}
          onClick={() => mutate("write")}>{t(plan.status === "passed" ? "proposal.save" : "proposal.saveDraft")}</Button>}
      </>}
    </div>
    {operations.isError && <small role="alert">{t(`proposal.${fileError(operations.error)}`)}</small>}
    {diff && <details>
      <summary>{t("proposal.diff", { line: diff.line })}</summary>
      <pre>{["- " + diff.before, "+ " + diff.after].join("\n")}</pre>
    </details>}
  </div>;
}

interface Props {
  topic: string;
  store: Discussion;
  plans: Proposal[];
  author?: ProposalAgent;
  engines: ReviewEngine[];
  starting?: boolean;
  choice?: ReviewEngine;
  onChoose: (engine: ReviewEngine) => void;
  disabled: boolean;
  visible: boolean;
  root: string;
  repoKey: string;
  onCopy: (text: string) => void;
}

export function ProposalCard({ topic, store, plans, author, engines, starting, choice, onChoose, disabled, visible, root, repoKey, onCopy }: Props) {
  const { t } = useI18n();
  const last = plans.at(-1);
  const leadExecution = useContext(LeadExecution);
  const request = leadExecution?.pipeline.leadRequests?.find(row => row.topic === topic);
  const linkedTask = request ? leadExecution?.tasks.get(request.taskId) : undefined;
  const pair = linkedTask?.options?.collaboration ?? leadExecution?.defaultCollaboration;
  const [history, setHistory] = useState<{ id: string; latest: string }>();
  const plan = plans.find(item => item.id === history?.id && history.latest === last?.id) ?? last;
  const current = !!plan && store.isCurrent(plan);
  const reviewer = choice ?? last?.reviewer.tool ?? author?.tool;
  const pending = last && (busyProposal(last) || queuedProposal(last));
  const active = plan && pending && current;
  const available = !!reviewer && engines.includes(reviewer);
  const [expanded, setExpanded] = useState(false);
  const body = plan?.candidate;
  const topicConstraints = author
    ? extractStructuredConstraints(store.snapshot().turns, topic, author.tool)
    : undefined;
  const withheldTurnIds = topicConstraints?.withheldTurnIds ?? [];
  const truncatedTurnIds = topicConstraints?.truncatedTurnIds ?? [];
  useEffect(() => {
    if (expanded && visible && current && plan?.digest && plan.document && !plan.document.draft && !plan.display) {
      void store.markDisplayed(plan);
    }
  }, [expanded, visible, current, plan, store]);
  return <section className="lead-proposal" aria-label={t("proposal.review")}>
    <TopicExecution topic={topic} visible={visible} />
    {plan && <>
      <header>
        <strong>{body?.title ?? t("proposal.review")}</strong>
        {plans.length > 1 ? <select aria-label={t("proposal.version")} value={plan.id} onChange={event => setHistory({ id: event.target.value, latest: last!.id })}>
          {plans.map(item => <option key={item.id} value={item.id}>v{item.revision}</option>)}
        </select> : <small>v{plan.revision}</small>}
        <span role="status" data-state={current ? plan.status : "outdated"}>
          {t(`proposal.${!current ? "outdated" : plan.status === "failed" && body ? "failedReview" : plan.status}`)}
        </span>
      </header>
      <small>
        Lead · {agentLabel(plan.author)} · {t("proposal.reviewer")} · {agentLabel(plan.reviewer)}
        {pair ? ` · ${t("agentPipeline.team.developer")} · ${NATIVE_TOOL_LABELS[pair.developer.engine]} · ${t("agentPipeline.team.reviewer")} · ${NATIVE_TOOL_LABELS[pair.reviewer.engine]}` : ""}
      </small>
      {plan.author.tool === plan.reviewer.tool && (plan.author.model ?? null) === (plan.reviewer.model ?? null) && (
        <small>{t("proposal.sameModelDowngrade")}</small>
      )}
      {plan.blockingGaps?.map(code => (
        <small key={code} role="alert">{t(`proposal.gap.${code}`)}</small>
      ))}
      {plan.advisoryGaps?.map(code => (
        <small key={code}>{t(`proposal.gap.${code}`)}</small>
      ))}
      {withheldTurnIds.length > 0 && (
        <div className="proposal-actions">
          <small>{t("proposal.crossEngineWithheld")}</small>
          <Button size="small" variant="ghost" disabled={disabled}
            onClick={() => void store.authorizeCrossEngineShare(topic, withheldTurnIds)}>
            {t("proposal.authorizeCrossEngineShare")}
          </Button>
        </div>
      )}
      {truncatedTurnIds.length > 0 && plan.blockingGaps?.includes("middle_truncated") && (
        <div className="proposal-actions">
          <Button size="small" variant="ghost" disabled={disabled}
            onClick={() => void store.acknowledgeTruncation(topic, truncatedTurnIds)}>
            {t("proposal.acknowledgeTruncation")}
          </Button>
        </div>
      )}
      {body && <>
        <p>{body.goal}</p>
        <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
          <summary>{t("proposal.details")} · {t("proposal.checkCount", { count: body.checks.length })}</summary>
          <AgentContentCanvas text={request?.proposal === plan.id && plan.status === "passed"
            ? proposalText(plan, t).replace(t("proposal.reviewed"), t("execution.accepted")) : proposalText(plan, t)} onCopy={onCopy} allowRemoteImages={false} />
        </details>
      </>}
      {plan.review?.issues.map((issue, index) => <div key={index} className="proposal-issue">
        <strong>{t(`proposal.${issue.severity}`)} · {issue.problem}</strong>
        <p>{issue.evidence}</p><p>{issue.recommendation}</p>
      </div>)}
      {plan.error && <small role="alert">{t(`proposal.${plan.error}`)}</small>}
      {active && (!engines.includes(proposalAgent(plan).tool) || author?.tool !== plan.author.tool
        || author.model !== plan.author.model) && <small>{t("proposal.agentChanged")}</small>}
    </>}
    {pending && last ? <div className="proposal-actions">
      <Button size="small" onClick={() => store.stopPlan(last)}>{t("proposal.stop")}</Button>
    </div> : !starting && <details className="lead-options">
      <summary>{t("lead.options")}</summary>
      {visible && expanded && current && plan?.status === "passed" && plan.document && !plan.document.draft &&
        <ConfirmProposal key={`confirm-${plan.id}`} store={store} plan={plan} plans={plans} disabled={disabled || !author ||
          author.tool !== plan.author.tool || author.model !== plan.author.model} />}
      {plan && body && (plan.document || current) && <ProposalFile key={`file-${plan.id}`} plan={plan} root={root} store={store} visible={visible} repoKey={repoKey} />}
      {!plan && withheldTurnIds.length > 0 && (
        <div className="proposal-actions">
          <small>{t("proposal.crossEngineWithheld")}</small>
          <Button size="small" variant="ghost" disabled={disabled}
            onClick={() => void store.authorizeCrossEngineShare(topic, withheldTurnIds)}>
            {t("proposal.authorizeCrossEngineShare")}
          </Button>
        </div>
      )}
      <div className="proposal-actions">
        <label>{t("proposal.reviewer")}
          <select value={reviewer ?? ""} onChange={event => {
            const engine = engines.find(tool => tool === event.target.value);
            if (engine) onChoose(engine);
          }}>
            {reviewer && !available && <option disabled value={reviewer}>{NATIVE_TOOL_LABELS[reviewer]} · {t("agentsWorkspace.sessions.engineMissing")}</option>}
            {engines.map(tool => <option key={tool} value={tool}>{NATIVE_TOOL_LABELS[tool]}</option>)}
          </select>
        </label>
        {current && body && plan && (plan.status === "failed" || plan.status === "stopped") && plan.error !== "baseline"
          && author && reviewer && author.tool === plan.author.tool && author.model === plan.author.model &&
          <Button size="small" variant="primary" disabled={disabled || !available}
            onClick={() => store.retryReview(plan, reviewerFor(reviewer, author))}>{t("proposal.retryReview")}</Button>}
        <Button size="small" title={t("proposal.startHelp")} disabled={disabled || !author || !available}
          onClick={() => {
            if (!author || !reviewer) return;
            setHistory(undefined);
            store.propose(topic, author, reviewerFor(reviewer, author));
          }}>{t(last ? "proposal.revise" : "proposal.start")}</Button>
      </div>
      {author && <small>{t(author.tool === reviewer
        ? (reviewerFor(reviewer, author).model === author.model ? "proposal.sameModelDowngrade" : "proposal.same")
        : "proposal.cross")}</small>}
    </details>}
  </section>;
}
