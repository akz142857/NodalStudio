import { DialogGrip } from "../../design-system/DialogGrip";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { computeWorkspaceDiffFingerprint, getAgentOrchestratorArtifact } from "../../platform/agent-cli-driver";
import {
  readPipelineResult,
  type PipelineContextSource,
  type PipelineDbGraphContext,
  type PipelineRun,
} from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { isKeyboardComposing } from "../keyboard-composition";
import { MarkdownContent, MarkdownImageLoadingProvider } from "../code-view/CodeMarkdownPreview";
import { PipelineDocumentHost } from "./pipeline-document-host";
import { finishDrawerClose } from "./drawer-motion";
import { TurnToolActivityBar } from "./TurnToolActivityBar";
import "./pipeline-detail.css";

type Page = "report" | "context";
type Result = NonNullable<ReturnType<typeof readPipelineResult>>;

interface DocumentProps {
  run: PipelineRun;
  title: string;
  context?: Result["context"];
  onUpdate?: (related?: boolean) => void;
  report?: { artifactId: string; worktreePath: string };
}

export function PipelineStepDocuments(props: DocumentProps) {
  const { t } = useI18n();
  const host = useContext(PipelineDocumentHost);
  const [viewer, setViewer] = useState<{ page: Page; trigger: HTMLButtonElement; host: HTMLElement }>();
  const pendingFocus = useRef<HTMLButtonElement | null>(null);
  const workspace = viewer?.host;
  useLayoutEffect(() => {
    if (!workspace) {
      const trigger = pendingFocus.current;
      pendingFocus.current = null;
      if (trigger?.isConnected && !trigger.closest("[hidden], [inert]")) trigger.focus({ preventScroll: true });
      return;
    }
    // Leave global navigation available while blocking the workspace behind the drawer.
    const background = workspace.querySelectorAll<HTMLElement>(":scope > :not(.pipeline-document-overlay):not([inert])");
    background.forEach(element => element.setAttribute("inert", ""));
    return () => background.forEach(element => element.removeAttribute("inert"));
  }, [workspace]);
  if (!host && viewer) setViewer(undefined);
  function open(trigger: HTMLButtonElement, page: Page) {
    if (host?.current) setViewer({ page, trigger, host: host.current });
  }
  function dismiss(restoreFocus = true) {
    pendingFocus.current = restoreFocus ? viewer?.trigger ?? null : null;
    setViewer(undefined);
  }
  if (!props.context && !props.report) return null;
  return <div className="pipeline-step-documents">
    {props.report && <Button size="small" variant="ghost" aria-haspopup="dialog" onClick={event => open(event.currentTarget, "report")}>
      <ActionIcon name="report" />{t("agentPipeline.report")}
    </Button>}
    {props.context && <Button size="small" variant="ghost" aria-haspopup="dialog" onClick={event => open(event.currentTarget, "context")}>
      <ActionIcon name="documents" />{t("agentPipeline.contextSources")}
    </Button>}
    {props.onUpdate && <Button size="small" variant="ghost" onClick={() => props.onUpdate?.(true)}>
      <ActionIcon name="search" />{t("docs.findRelated")}
    </Button>}
    {viewer && createPortal(<DocumentDrawer {...props} page={viewer.page}
      select={page => setViewer({ ...viewer, page })} dismiss={dismiss} />, viewer.host)}
  </div>;
}

function reportMarkdown(text: string) {
  // Hide standalone activity markers only. Keep the saved CLI transcript intact.
  return text.replace(/^[ \t]*::browser-complete\{title="(?:[^"\\\r\n]|\\[^\r\n])*"\}[ \t]*\r?$/gmu, "").trim();
}

function normalizeDbGraphSummary(dbGraph?: PipelineDbGraphContext): PipelineDbGraphContext | undefined {
  if (!dbGraph) return undefined;
  const tools = Array.isArray(dbGraph.tools)
    ? dbGraph.tools.filter(tool => typeof tool?.name === "string" && tool.name.trim().length > 0
      && typeof tool.calls === "number" && Number.isFinite(tool.calls) && tool.calls > 0)
    : [];
  const tableCount = typeof dbGraph.tableCount === "number" && Number.isFinite(dbGraph.tableCount)
    ? Math.max(0, dbGraph.tableCount)
    : 0;
  if (tools.length === 0 && tableCount === 0) return undefined;
  return { tools, tableCount };
}

function DocumentDrawer({ run, title, context, report, page, select, dismiss, onUpdate }: DocumentProps & {
  page: Page; select: (page: Page) => void; dismiss: (restoreFocus?: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const drawer = useRef<HTMLElement>(null);
  const [closing, setClosing] = useState(false);
  const close = () => setClosing(true);
  useLayoutEffect(() => {
    if (closing) return finishDrawerClose(drawer.current, dismiss);
  }, [closing, dismiss]);
  const reader = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    reader.current?.focus({ preventScroll: true });
  }, []);
  const offsets = useRef({ report: 0, context: 0 });
  useLayoutEffect(() => {
    if (reader.current) reader.current.scrollTop = offsets.current[page];
  }, [page]);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2400);
    return () => window.clearTimeout(timer);
  }, [notice]);
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(t("codeReview.copied"));
    } catch {
      setNotice(t("codeReview.copyFailed"));
    }
  }

  const activeReport = page === "report" && !!report;
  const artifact = useQuery({
    queryKey: ["agent-pipeline-report", report?.artifactId],
    queryFn: report ? () => getAgentOrchestratorArtifact(report.artifactId) : skipToken,
    enabled: activeReport, networkMode: "always", retry: false,
  });
  const checkout = useQuery({
    queryKey: ["agent-pipeline-report-checkout", report?.worktreePath, run.id],
    queryFn: report ? () => computeWorkspaceDiffFingerprint(report.worktreePath) : skipToken,
    enabled: activeReport, networkMode: "always", retry: false, refetchInterval: activeReport ? 5_000 : false,
  });
  const result = readPipelineResult(run);
  const stale = checkout.data
    && (result?.headCommit !== checkout.data.headCommit || result?.afterFingerprint !== checkout.data.fingerprint);
  const nativeStatus = run.engine !== "local_test" ? result?.executionStatus : undefined;
  const toolActivities = result?.toolOutcomes?.map((tool, index) => ({
    ...tool, id: `${run.id}:${index}`, label: tool.category,
  }));
  const reportText = artifact.data?.planId === run.planId && artifact.data.stepId === run.stepId
    ? reportMarkdown(artifact.data.content) : "";
  const sourceLabel = (source: PipelineContextSource) =>
    t("agentPipeline.sourceLabel", {
      step: source.stepId.replace(/[\r\n]+/g, " ").replace(/[\\[\]<>*`]/g, "\\$&"),
      engine: t(`agentPipeline.engine.${source.engine}`), version: source.planVersion, attempt: source.attempt,
    });
  const contextSources = Array.isArray(context?.sources) ? context.sources : [];
  const dbGraph = normalizeDbGraphSummary(context?.dbGraph);
  const dbGraphTablesLabel = dbGraph
    ? t(dbGraph.tableCount === 1 ? "agentPipeline.dbGraphTables.one" : "agentPipeline.dbGraphTables.other", { count: dbGraph.tableCount })
    : "";
  const contextText = context ? [
    context.resumed ? t("agentPipeline.resumed", { source: sourceLabel(context.resumed) }) : t("agentPipeline.fresh"),
    ...(contextSources.length ? ["", "### " + t("agentPipeline.summaries"), "",
      ...contextSources.map(source => "- " + sourceLabel(source) + (source.brief ? " · " + t(`agentPipeline.pair.${source.brief}`) : ""))] : []),
  ].join("\n") : "";
  const dbGraphCopyText = dbGraph ? [
    "### " + t("agentPipeline.dbGraph"),
    "",
    dbGraphTablesLabel,
    ...(dbGraph.tools.length ? ["", ...dbGraph.tools.map(tool => `- \`${tool.name}\` ${t("agentPipeline.dbGraphCalls", { count: tool.calls })}`)] : []),
  ].join("\n") : "";
  const copyText = activeReport ? reportText : [contextText, dbGraphCopyText].filter(Boolean).join("\n\n");
  const labels = { report: t("agentPipeline.document.report"), context: t("agentPipeline.contextSources") };
  const tabs = report && context;
  return (
    <div className="pipeline-document-overlay" data-closing={closing || undefined} onMouseDown={event => {
      if (event.target === event.currentTarget && event.button === 0) close();
    }}>
      <section ref={drawer} className="ds-surface pipeline-document-drawer" role="dialog" aria-label={`${labels[page]} · ${title}`}
        data-closing={closing || undefined} inert={closing} tabIndex={-1}
        onBlur={event => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) dismiss(false);
        }}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}>
        <header>
          <h2 title={title}>{title}</h2>
          <IconButton icon="close" label={t("business.close")} onClick={close} />
        </header>
        <div className="pipeline-tabbar">
          {tabs ? <div role="tablist" aria-label={title}>
            {(["report", "context"] as const).map(item => <button type="button" role="tab" key={item} id={id + item}
              aria-selected={item === page} tabIndex={item === page ? 0 : -1} aria-controls={id + "-panel"}
              onClick={() => select(item)} onKeyDown={event => {
                if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
                const next = event.key === "Home" ? "report" : event.key === "End" ? "context"
                  : ["ArrowLeft", "ArrowRight"].includes(event.key) ? (item === "report" ? "context" : "report") : null;
                if (!next) return;
                event.preventDefault();
                select(next);
                document.getElementById(id + next)?.focus();
              }}>{labels[item]}</button>)}
          </div> : <strong>{labels[page]}</strong>}
          <span role="status">{notice}</span>
          {activeReport && onUpdate && reportText && checkout.data && !stale && !checkout.isError &&
            <Button size="small" variant="ghost" onClick={() => { dismiss(); onUpdate(); }}>
              <ActionIcon name="edit" />{t("docs.updateExisting")}
            </Button>}
          <IconButton icon="copy" label={t("codeReview.copy")} disabled={!copyText} onClick={() => void copy(copyText)} />
        </div>
        <div ref={reader} key={page} className="pipeline-document-reader" id={id + "-panel"} tabIndex={0}
          onScroll={event => { offsets.current[page] = event.currentTarget.scrollTop; }}
          role={tabs ? "tabpanel" : "region"} aria-labelledby={tabs ? id + page : undefined} aria-label={tabs ? undefined : labels[page]}>
          <div className="pipeline-document-meta">
            <div>{t("agentPipeline.sourceLabel", {
              step: run.stepId, engine: t(`agentPipeline.engine.${run.engine}`), version: run.planVersion, attempt: run.attempt,
            })}</div>
            {activeReport && <>
              {stale && <div role="status">{t("agentPipeline.staleReport")}</div>}
              {nativeStatus && <div>
                {t(`agentPipeline.nativeTurn.${nativeStatus}`)}
                {typeof result?.exitCode === "number" && ` · ${t("agentPipeline.testExitCode", { code: result.exitCode })}`}
              </div>}
              {toolActivities && <TurnToolActivityBar toolsUsed={[]} running={false} activities={toolActivities} evidence />}
              {nativeStatus === "completed" && toolActivities?.some(activity => activity.phase === "failed")
                && <small>{t("agentPipeline.review.tools")}</small>}
            </>}
          </div>
          {activeReport ? (
            reportText ? <MarkdownImageLoadingProvider allowLinkedImages={false}>
              <MarkdownContent headingPrefix={id} text={reportText} onCopy={value => void copy(value)} />
            </MarkdownImageLoadingProvider> : <p role="status">{t(artifact.isPending ? "business.loading" : "agentPipeline.reportUnavailable")}</p>
          ) : <>
            {contextText && <MarkdownImageLoadingProvider allowLinkedImages={false}>
              <MarkdownContent headingPrefix={id} text={contextText} onCopy={value => void copy(value)} />
            </MarkdownImageLoadingProvider>}
            {dbGraph && <section className="pipeline-context-db-graph" aria-labelledby={id + "-db-graph"}>
              <div className="pipeline-context-db-graph-header">
                <h3 id={id + "-db-graph"} className="pipeline-context-db-graph-title">
                  <ActionIcon name="database" />
                  <span>{t("agentPipeline.dbGraph")}</span>
                </h3>
                <span className="pipeline-context-db-graph-tables">{dbGraphTablesLabel}</span>
              </div>
              {dbGraph.tools.length > 0 && <ul className="pipeline-context-db-graph-tools">
                {dbGraph.tools.map((tool, index) => (
                  <li key={`${tool.name}:${index}`} className="pipeline-context-db-graph-tool">
                    <code>{tool.name}</code>
                    <span className="pipeline-context-db-graph-calls">{t("agentPipeline.dbGraphCalls", { count: tool.calls })}</span>
                  </li>
                ))}
              </ul>}
            </section>}
          </>}
        </div>
        <DialogGrip windowKey="pipeline-documents" minWidth={440} contained />
      </section>
    </div>
  );
}
