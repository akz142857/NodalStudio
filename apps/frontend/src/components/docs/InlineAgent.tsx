import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { cancelAgentChatRequest, parseAgentError, sendAgentChatCompletion } from "../../platform/agent-models";
import type { Root } from "../../platform/docs";
import { ActionIcon } from "../ActionIcon";
import { AgentContentCanvas } from "../agents/renderer";
import { listAgentConnections } from "../code-view/agents/agent-storage";
import { hasActiveKeyboardComposition, isKeyboardComposing } from "../keyboard-composition";
import { InlineProposal } from "./InlineProposal";
import { inlineMessages, parseProposal, type Proposal } from "./inline-assistant";
import type { DocSource } from "./handoff";
import type { Session } from "./session";
import { checkSources, DOCS_CONTEXT_LIMIT } from "./sources";
import "./inline-agent.css";

export interface InlineRequest {
  host: HTMLDivElement;
  source: DocSource;
  anchor?: Range;
  collapsed: boolean;
}

function resizePrompt(node: HTMLTextAreaElement) {
  // Measure after removing both scrollbar gutters. At fractional WebKit zoom
  // a single extra pixel can otherwise make both scrollbars appear.
  const top = node.scrollTop;
  node.style.overflowY = "hidden";
  node.style.height = "auto";
  const height = node.scrollHeight;
  node.style.height = `${height}px`;
  if (height > node.clientHeight + 1) {
    node.style.overflowY = "auto";
    node.scrollTop = top;
  }
}

export function InlineAgent({ request, active, session, root, collapse, saveAs, advanced, manual, useFull }: {
  request: InlineRequest;
  active: boolean;
  session: Session;
  root: Root;
  collapse: () => void;
  manual?: () => void;
  useFull: () => void;
  saveAs: (text: string) => void;
  advanced: (question: string) => void;
}) {
  const { t } = useI18n();
  const { host, source } = request;
  const input = useRef<HTMLTextAreaElement>(null);
  const details = useRef<HTMLDetailsElement>(null);
  const current = useRef("");
  const opened = useRef(false);
  const [question, setQuestion] = useState("");
  const [questionSent, sent] = useState("");
  const [revision, revise] = useState(0);
  const [result, change] = useState<Proposal>();
  const [connectionId, select] = useState("");
  const [error, fail] = useState("");
  const [running, busy] = useState(false);
  const [pending, setPending] = useState(false);
  const [done, complete] = useState("");
  const connections = useQuery({
    queryKey: ["docs-inline-connections"], queryFn: listAgentConnections,
    enabled: active, networkMode: "always", retry: false,
  });
  const connection = connectionId ? connections.data?.find(c => c.id === connectionId) : connections.data?.[0];
  const model = connection?.defaultModel || connection?.availableModels[0];
  const messages = inlineMessages(source, question, result);
  const citations = result?.kind === "answer" ? [...result.text.matchAll(/\[S(\d+)\](\()?/g)] : [];
  const over = messages[1].content.length > DOCS_CONTEXT_LIMIT;
  const tab = session.tabs.find(item => item.path === source.path);
  const stale = !!tab && (tab.version !== source.version || tab.revision !== source.revision || !!tab.conflict);
  const disabled = !question.trim() || !model || over || stale || running || pending;
  useEffect(() => () => {
    const id = current.current;
    current.current = "";
    if (id) void cancelAgentChatRequest(id).catch(() => false);
  }, []);
  useLayoutEffect(() => {
    if (!active) {
      opened.current = false;
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (!host.isConnected || host.closest("[hidden]")) return;
      if (opened.current && document.activeElement !== document.body && !host.contains(document.activeElement)) return;
      opened.current = true;
      if (!host.contains(document.activeElement)) input.current?.focus({ preventScroll: true });
      host.scrollIntoView?.({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, host, running, done]);
  useLayoutEffect(() => {
    const node = input.current;
    if (node && active) resizePrompt(node);
  }, [active, question, running]);
  useLayoutEffect(() => {
    const node = input.current;
    if (!active || !node || typeof ResizeObserver === "undefined") return;
    let width = node.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (node.offsetWidth === width) return;
      width = node.offsetWidth;
      resizePrompt(node);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, running]);

  function stop() {
    const id = current.current;
    current.current = "";
    busy(false);
    if (id) void cancelAgentChatRequest(id).catch(() => false);
  }
  async function send() {
    if (disabled || !connection || !model || current.current || hasActiveKeyboardComposition(document.activeElement)) return;
    const id = crypto.randomUUID();
    current.current = id;
    select(connection.id);
    busy(true);
    fail("");
    if (details.current) details.current.open = false;
    try {
      await checkSources(session, root, [source]);
      if (current.current !== id) return;
      const reply = await sendAgentChatCompletion({
        requestId: id, messages, model, connectionId: connection.id,
        endpoint: connection.endpoint, provider: connection.provider,
      });
      if (current.current !== id) return;
      if (["length", "max_tokens"].includes(reply.finishReason ?? "")) throw new Error("incomplete");
      const next = parseProposal(reply.content);
      await checkSources(session, root, [source]);
      if (current.current !== id) return;
      sent(question);
      revise(number => number + 1);
      change(next);
      setQuestion("");
      complete("");
    } catch (error) {
      if (current.current !== id) return;
      const message = parseAgentError(error).message;
      fail(message === "changed" ? t("docs.changed") : message === "incomplete" ? t("docs.incomplete") : message);
    } finally {
      if (current.current === id) {
        current.current = "";
        busy(false);
      }
    }
  }

  function reset() {
    change(undefined);
    complete("");
    sent("");
    fail("");
    setQuestion("");
    input.current?.focus();
  }
  return createPortal(
    <section className="docs-inline-agent ds-surface" aria-label={t("docs.ask")} onKeyDown={e => {
      if (e.key !== "Escape" || isKeyboardComposing(e.nativeEvent)) return;
      e.stopPropagation();
      e.preventDefault();
      if (details.current?.open) { details.current.open = false; input.current?.focus(); }
      else collapse();
    }}>
      {result && <div className="docs-inline-output" aria-live="polite">
        <div className="docs-inline-row docs-inline-note">
          <span title={questionSent}>{questionSent}</span>
          <Button size="small" variant="ghost" onClick={reset} disabled={running || pending}>{t("docs.inline.new")}</Button>
        </div>
        {done ? <div role="status"><ActionIcon name="check" /> {done}</div> : result.kind === "answer" ? <>
          <AgentContentCanvas text={result.text} allowLocalImages={false} allowRemoteImages={false}
            enableCitations={false} useHostExternalUrl={false}
            onCopy={text => { void navigator.clipboard.writeText(text).catch(() => fail(t("codeReview.copyFailed"))); }} />
          {(!citations.length || citations.some(match => match[1] !== "1" || match[2])) &&
            <div className="docs-inline-note">{t("docs.unverified")}</div>}
          <div className="docs-inline-row">
            <Button size="small" variant="ghost" disabled={running || !!question.trim()} onClick={() => {
              setQuestion(t("docs.inline.taskPrompt")); input.current?.focus();
            }}>{t("docs.inline.makeTask")} <ActionIcon name="chevronRight" /></Button>
            <Button size="small" variant="ghost" disabled={running} onClick={() => saveAs(result.text)}>{t("docs.saveReply")}</Button>
          </div>
        </> : <InlineProposal key={revision} session={session} value={result} change={change}
          source={source} pending={pending || running || stale} setPending={setPending} complete={complete} />}
      </div>}
      {running ? <div className="docs-inline-row docs-inline-input" role="status">
        <ActionIcon name="agent" /><span>{t("docs.inline.wait")}</span>
        <Button size="small" onClick={stop}><ActionIcon name="stop" />{t("docs.inline.stop")}</Button>
      </div> : <div className="docs-inline-row docs-inline-input">
        <ActionIcon name="agent" />
        <textarea ref={input} rows={1} disabled={pending} value={question} aria-label={t("docs.ask")}
          placeholder={t(result ? "docs.inline.follow" : "docs.inline.prompt")}
          onChange={e => setQuestion(e.target.value)}
          onKeyDown={e => {
            if (e.key !== "Enter" || e.shiftKey || isKeyboardComposing(e.nativeEvent)) return;
            e.preventDefault();
            if (!e.repeat) void send();
          }} />
        <button type="button" className="docs-inline-send" aria-label={t("docs.send")} disabled={disabled} onClick={() => void send()}>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10 17V3m-6 6 6-6 6 6" />
          </svg>
        </button>
      </div>}
      <div className="docs-inline-bottom">
        <details ref={details}>
          <summary title={connection?.endpoint}>
            <ActionIcon name="shield" />{connection?.name ?? t("docs.engine")} · {t(source.selection ? "docs.selection" : "docs.full")}
            {result && " · " + t("docs.inline.previous")}<ActionIcon name="chevronDown" />
          </summary>
          <div className="docs-inline-scope">
            <select aria-label={t("docs.engine")} value={connection?.id ?? ""} disabled={running || pending} onChange={e => select(e.target.value)}>
              {!connection && <option value="">{t("docs.engine")}</option>}
              {connections.data?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <div>{connection?.provider} · {connection?.endpoint} · {model}</div>
            <div>{t("docs.scope")}</div>
            <details>
              <summary>S1 · {source.path}{source.line && " · L" + source.line +
                (source.endLine && source.endLine !== source.line ? "–" + source.endLine : "")}<ActionIcon name="chevronDown" /></summary>
              <pre>{source.text}</pre>
            </details>
            <strong>{t("docs.requestPreview")}</strong>
            <pre>{messages.map(m => m.content).join("\n\n")}</pre>
            <div className="docs-inline-row">
              {source.selection && <Button size="small" disabled={running || pending} onClick={useFull}>{t("docs.inline.full")}</Button>}
              <Button size="small" disabled={running || pending} onClick={() => advanced(question)}>{t("docs.lookup")}</Button>
              {manual && <Button size="small" disabled={running || pending} onClick={manual}>{t("docs.inline.manual")}</Button>}
            </div>
          </div>
        </details>
        <button type="button" aria-label={t("docs.close")} disabled={pending} onClick={collapse}><ActionIcon name="close" /></button>
      </div>
      {(error || stale || over || (!model && !connections.isPending)) && <div className="docs-inline-error" role="alert">
        {stale ? t("docs.changed") : error || t(over ? "docs.limit" : "docs.noModel")}
        {!model && manual && !stale && <Button size="small" variant="ghost" onClick={manual}>{t("docs.inline.manual")}</Button>}
      </div>}
    </section>, host);
}
