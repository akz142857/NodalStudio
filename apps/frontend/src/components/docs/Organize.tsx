import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useState, useRef } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { cancelAgentChatRequest, parseAgentError, sendAgentChatCompletion } from "../../platform/agent-models";
import type { Root } from "../../platform/docs";
import { listAgentConnections } from "../code-view/agents/agent-storage";
import type { AgentConnectionRecord } from "../code-view/agents/agent-types";
import { ActionIcon } from "../ActionIcon";
import { Editor } from "./Editor";
import { hasActiveKeyboardComposition } from "../keyboard-composition";
import { retrieve, fitSources, type SearchProgress, type Findings } from "./retrieve";
import { citations } from "./links";
import { errorText } from "./error";
import type { Session } from "./session";
import {
  DOCS_CONTEXT_LIMIT,
  saveSelection,
  checkSources,
  prepareMessages,
  replaceTarget,
  type Source,
  type Intent,
} from "./sources";

interface Props {
  session: Session;
  root: Root;
  intent: Intent;
  initial: Source[];
  initialQuestion?: string;
  target?: Source;
  update?: {
    text: string;
    summary?: string;
    check: () => Promise<void>;
    returnToTask?: () => void;
    back: () => void;
  };
  close: () => void;
  saveAs: (text: string, sources: Source[]) => void;
}
export function Organize({ session, root, intent, initial, initialQuestion, target, update, close, saveAs }: Props) {
  const { t } = useI18n();
  const [sources, setSources] = useState(initial);
  const [keywords, setKeywords] = useState<string>();
  const [searching, progress] = useState<SearchProgress>();
  const [found, showFound] = useState<
    Pick<Findings, "partial" | "missing"> & { matched: boolean; skipped: string[] }
  >();
  const lookup = useRef<AbortController | undefined>(undefined);
  const [reading, read] = useState(false);
  const [connections, setConnections] = useState<AgentConnectionRecord[]>([]);
  const [selected, select] = useState("");
  const [instruction, prompt] = useState(initialQuestion ?? "");
  const [request, setRequest] = useState("");
  const [error, fail] = useState("");
  const [draft, edit] = useState<string>();
  const [saved, remember] = useState<Source>();
  const [running, busy] = useState(false);
  const guard = useRef({ active: true, id: "" });
  const connection = connections.find((c) => c.id === selected) ?? connections[0];
  const model = connection?.defaultModel || connection?.availableModels[0];
  const messages = prepareMessages(intent, instruction, sources, target, update);
  const overLimit = sources.length + (target ? 1 : 0) > 8 || messages[1].content.length > DOCS_CONTEXT_LIMIT;
  useEffect(() => {
    const lifecycle = guard.current;
    lifecycle.active = true;
    void listAgentConnections().then(
      (list) => {
        if (lifecycle.active) setConnections(list);
      },
      () => {
        if (lifecycle.active) setConnections([]);
      },
    );
    return () => {
      lifecycle.active = false;
      lookup.current?.abort();
      if (lifecycle.id) void cancelAgentChatRequest(lifecycle.id).catch(() => false);
    };
  }, [guard]);
  const [expired, expire] = useState(false);
  async function check() {
    if (!update) return checkSources(session, root, target ? [...sources, target] : sources);
    try {
      await update.check();
    } catch (error) {
      if (error instanceof Error && error.message === "changedEvidence") expire(true);
      throw error;
    }
  }
  function resetLookup(term?: string) {
    lookup.current?.abort();
    lookup.current = undefined;
    setKeywords(term);
    showFound(undefined);
    progress(undefined);
    fail("");
    setSources((current) => current.filter((file) => initial.includes(file)));
  }
  async function search(term: string) {
    if (running || hasActiveKeyboardComposition(document.activeElement)) return;
    resetLookup(term);
    if (!term.trim()) return;
    const manual = sources.filter((file) => initial.includes(file));
    const controller = new AbortController();
    lookup.current = controller;
    progress("looking");
    try {
      const results = await retrieve(session, root, term, controller.signal, progress);
      if (controller.signal.aborted || root !== session.root) return;
      const candidates = results.matches.filter((hit) => !manual.some((item) => item.path === hit.path));
      const { included, skipped } = fitSources(intent, instruction, manual, candidates);
      setSources(included);
      showFound({
        partial: results.partial || !!skipped.length,
        matched: results.matches.length > 0,
        missing: results.missing,
        skipped: skipped.map((file) => file.path + " · L" + file.line),
      });
    } catch (err) {
      if (!controller.signal.aborted) fail(errorText(t, err));
    } finally {
      if (lookup.current === controller) {
        progress(undefined);
        lookup.current = undefined;
      }
    }
  }
  const partial = !!found?.partial;
  const limited = partial ? "\n\n> " + t("docs.limitedAnswer") : "";
  async function jump(source: Source) {
    if (running) return;
    fail("");
    busy(true);
    try {
      await checkSources(session, root, [source]);
      if (!guard.current.active) return;
      const tab = await session.open(source.path, source.line);
      if (!tab || tab.version !== source.version || tab.revision !== source.revision) throw new Error("changed");
      read(true);
    } catch {
      fail(t("docs.changed"));
    } finally {
      busy(false);
    }
  }
  async function send() {
    if (
      !connection ||
      !model ||
      overLimit ||
      running ||
      searching ||
      guard.current.id ||
      hasActiveKeyboardComposition(document.activeElement)
    )
      return;
    busy(true);
    fail("");
    const requestId = crypto.randomUUID();
    guard.current.id = requestId;
    setRequest(requestId);
    try {
      await check();
      if (!guard.current.active || guard.current.id !== requestId) return;
      const reply = await sendAgentChatCompletion({
        requestId,
        connectionId: connection.id,
        provider: connection.provider,
        endpoint: connection.endpoint,
        model,
        messages,
      });
      if (!guard.current.active || guard.current.id !== requestId) return;
      if (!reply.content.trim() || ["length", "max_tokens"].includes(reply.finishReason ?? "")) {
        fail(t("docs.incomplete"));
        return;
      }
      edit(reply.content);
      await check();
    } catch (err) {
      if (guard.current.active && guard.current.id === requestId)
        fail(
          err instanceof Error && ["changed", "changedEvidence", "pending"].includes(err.message)
            ? errorText(t, err)
            : parseAgentError(err).message,
        );
    } finally {
      if (guard.current.active && guard.current.id === requestId) {
        guard.current.id = "";
        busy(false);
        setRequest("");
      }
    }
  }
  async function apply() {
    if (!draft?.trim() || running || hasActiveKeyboardComposition(document.activeElement)) return;
    busy(true);
    fail("");
    try {
      if (update && target) {
        const written = await saveSelection(
          session,
          root,
          saved ?? target,
          saved ? target.text : draft,
          saved ? () => checkSources(session, root, [saved]) : check,
          () => guard.current.active,
        );
        if (saved) close();
        else remember(written);
        return;
      }
      await check();
      if (!guard.current.active) return;
      if (!target) {
        saveAs(draft + limited, sources);
        return;
      }
      const tab = session.tabs.find((tab) => tab.path === target.path);
      if (!tab || tab.dirty || tab.saving || tab.version !== target.version || tab.revision !== target.revision)
        throw new Error("changed");
      const replacement = target.range
        ? draft
        : citations(
            draft,
            sources.map((file) => file.path),
            target.path,
            sources.map((file) => file.line),
          );
      session.edit(tab, replaceTarget(tab.text, target, replacement));
      await session.save(tab);
      if (tab.dirty) throw new Error(tab.error ?? "write");
      close();
    } catch (err) {
      fail(errorText(t, err));
    } finally {
      busy(false);
    }
  }
  const title = t(
    update
      ? "docs.updateExisting"
      : target?.range
        ? "docs.rewrite"
        : intent === "ask"
          ? "docs.ask"
          : intent === "compose"
            ? "docs.compose"
            : "docs.update",
  );
  const cancel = () => {
    if (running && !request) return;
    lookup.current?.abort();
    if (request) {
      guard.current.id = "";
      void cancelAgentChatRequest(request).catch(() => false);
    }
    close();
  };
  const markers = Array.from((draft ?? "").matchAll(/\[S(\d+)\](\()?/g));
  const unknown =
    !!draft && !target?.range && (!markers.length || markers.some((m) => m[2] || !sources[Number(m[1]) - 1]));
  const describe = (file: Source) =>
    file.path +
    (file.line ? " · L" + file.line + (file.endLine && file.endLine !== file.line ? "–" + file.endLine : "") : "");
  if (saved)
    return (
      <ModalSurface label={t("docs.saved")} onDismiss={cancel}>
        <div className="docs-shade">
          <section className="ds-surface docs-dialog">
            <h3>{t("docs.saved")}</h3>
            <p>{describe(saved)}</p>
            {error && <p role="alert">{error}</p>}
            <footer>
              <Button disabled={running} onClick={() => void apply()}>
                {t("docs.undoUpdate")}
              </Button>
              <Button variant="primary" data-modal-focus disabled={running} onClick={close}>
                {t("business.close")}
              </Button>
            </footer>
          </section>
        </div>
      </ModalSurface>
    );
  if (reading)
    return (
      <Button className="docs-return-answer" onClick={() => read(false)}>
        {t("docs.returnAnswer")}
      </Button>
    );
  return (
    <ModalSurface label={title} onDismiss={cancel}>
      <div className="docs-shade">
        <section className="ds-surface docs-dialog docs-organize">
          <h3 className="docs-row">
            <ActionIcon name="agent" />
            {draft === undefined ? title : t(intent === "ask" ? "docs.answer" : "docs.result")}
          </h3>
          {update && (
            <details className="docs-cited">
              <summary>
                {t("docs.excerpt")} · {update.summary ?? t("docs.replyWarning")}
              </summary>
              <pre>{update.text}</pre>
            </details>
          )}
          {draft === undefined ? (
            <>
              <div className="docs-scroll">
                <label>
                  {t("docs.engine")}
                  <select disabled={running} value={connection?.id ?? ""} onChange={(e) => select(e.target.value)}>
                    {connections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <p>{connection && model ? connection.endpoint + " · " + model : t("docs.noModel")}</p>
                <textarea
                  data-modal-focus
                  disabled={running}
                  placeholder={t("docs.question")}
                  aria-label={t("docs.question")}
                  value={instruction}
                  onChange={(e) => prompt(e.target.value)}
                />
                {intent !== "update" && (
                  <div className="docs-recall">
                    {keywords === undefined ? (
                      <Button size="small" disabled={running} onClick={() => void search(instruction)}>
                        <ActionIcon name="search" />
                        {t("docs.lookup")}
                      </Button>
                    ) : (
                      <>
                        <div className="docs-row">
                          <input
                            aria-label={t("docs.keywords")}
                            placeholder={t("docs.keywords")}
                            value={keywords}
                            disabled={running}
                            onChange={(e) => resetLookup(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                                e.preventDefault();
                                void search(keywords);
                              }
                            }}
                          />
                          <Button
                            size="small"
                            disabled={running || !keywords.trim()}
                            onClick={() => void search(keywords)}
                          >
                            {t("docs.lookup")}
                          </Button>
                          <Button size="small" variant="ghost" disabled={running} onClick={() => resetLookup()}>
                            {t(searching ? "docs.cancel" : "docs.resetScope")}
                          </Button>
                        </div>
                        <div role="status" aria-busy={!!searching}>
                          {searching
                            ? t(
                                searching === "indexing"
                                  ? "docs.indexing"
                                  : searching === "verifying"
                                    ? "docs.verifying"
                                    : "docs.looking",
                              )
                            : found && !found.matched && !found.partial
                              ? t("docs.unsupported")
                              : null}
                          {partial && <p>{t("docs.partial")}</p>}
                          {!!found?.missing.length && (
                            <p>
                              {t("docs.unavailableSources")} {found.missing.join(", ")}
                            </p>
                          )}
                          {!!found?.skipped.length && (
                            <p>
                              {t("docs.skippedSources")} {found.skipped.join(", ")}
                            </p>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )}
                <p className="docs-location">
                  <ActionIcon name="info" />
                  {t("docs.scope")}
                </p>
                <strong>
                  {t("docs.references")} · {sources.length}
                </strong>
                {sources.map((s, index) => (
                  <div className="docs-row docs-source-row" key={s.path + ":" + s.line}>
                    <details>
                      <summary>
                        S{index + 1} · {describe(s)} {s.selection && !s.range && t("docs.selection")}{" "}
                        {s.dirty && t("docs.draft")}
                      </summary>
                      <pre>{s.text}</pre>
                    </details>
                    <Button
                      size="small"
                      aria-label={t("docs.remove") + " " + describe(s)}
                      disabled={running || !!searching}
                      onClick={() => setSources(sources.filter((x) => x !== s))}
                    >
                      {t("docs.remove")}
                    </Button>
                  </div>
                ))}
                {target && (
                  <div>
                    <strong>
                      {t("docs.target")} · {describe(target)}
                    </strong>
                    {update && <pre>{target.text}</pre>}
                  </div>
                )}
                <details>
                  <summary>{t("docs.requestPreview")}</summary>
                  <pre>{messages.map((m) => m.content).join("\n\n")}</pre>
                </details>
              </div>
              {overLimit && <p role="alert">{t("docs.limit")}</p>}
            </>
          ) : (
            <>
              {target && (
                <p>
                  {target.path} · {t("docs.diff")}
                </p>
              )}
              {!!sources.length && (
                <div className="docs-cited">
                  {sources.map((file, index) => (
                    <details key={file.path + ":" + file.line}>
                      <summary>
                        {markers.some((m) => !m[2] && Number(m[1]) === index + 1)
                          ? "[S" + (index + 1) + "]"
                          : "S" + (index + 1)}{" "}
                        · {describe(file)}
                      </summary>
                      <div className="docs-row">
                        <small>
                          {t("docs.version")} {file.version.slice(-10)} {file.dirty && t("docs.draft")}
                        </small>
                        <Button size="small" disabled={running} onClick={() => void jump(file)}>
                          {t("docs.openSource")}
                        </Button>
                      </div>
                      <pre>{file.text}</pre>
                    </details>
                  ))}
                </div>
              )}
              {partial && <p role="status">{t("docs.limitedAnswer")}</p>}
              <Editor
                label={title}
                value={draft}
                onChange={edit}
                original={target?.text}
                disabled={running}
                citationCount={sources.length}
                onCitation={(index) => void jump(sources[index])}
              />
              {unknown && <p role="alert">{t("docs.unverified")}</p>}
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <footer>
            <Button disabled={running && !request} onClick={cancel}>
              {t("docs.cancel")}
            </Button>
            {!expired && update && draft === undefined && (
              <>
                <Button disabled={running} onClick={update.back}>
                  {t("business.back")}
                </Button>
                <Button disabled={running} onClick={() => edit(target?.text)}>
                  {t("docs.editManually")}
                </Button>
              </>
            )}
            {expired && update?.returnToTask ? (
              <>
                {draft && (
                  <Button disabled={running} onClick={() => saveAs(draft, sources)}>
                    {t("docs.saveAs")}
                  </Button>
                )}
                <Button variant="primary" disabled={running} onClick={update.returnToTask}>
                  {t("docs.returnTask")}
                </Button>
              </>
            ) : draft === undefined ? (
              <Button
                busy={running}
                disabled={
                  !model ||
                  overLimit ||
                  !!searching ||
                  (!target?.range && !sources.length) ||
                  (!update && !instruction.trim() && (intent === "ask" || !!target?.range))
                }
                variant="primary"
                onClick={() => {
                  void send();
                }}
              >
                {t(running ? "docs.loading" : partial ? "docs.sendPartial" : "docs.send")}
              </Button>
            ) : (
              <>
                {target && (
                  <Button disabled={running} onClick={() => saveAs(draft, sources)}>
                    {t("docs.saveAs")}
                  </Button>
                )}
                <Button
                  disabled={running || !draft.trim() || (!!update && draft === target?.text)}
                  variant="primary"
                  onClick={() => {
                    void apply();
                  }}
                >
                  {t(target ? "docs.apply" : "docs.saveReply")}
                </Button>
              </>
            )}
          </footer>
          <DialogGrip windowKey="docs-organize" />
        </section>
      </div>
    </ModalSurface>
  );
}
