import { useEffect, useState, useRef } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { cancelAgentChatRequest, parseAgentError, sendAgentChatCompletion } from "../../platform/agent-models";
import { docs, type Root } from "../../platform/docs";
import { listAgentConnections } from "../code-view/agents/agent-storage";
import type { AgentConnectionRecord } from "../code-view/agents/agent-types";
import { ActionIcon } from "../ActionIcon";
import { Editor } from "./Editor";
import { citations } from "./links";
import { errorText } from "./error";
import type { Session } from "./session";
import { prepareMessages, type Source, type Intent } from "./sources";

interface Props {
  session: Session;
  root: Root;
  intent: Intent;
  initial: Source[];
  target?: Source;
  close: () => void;
  saveAs: (text: string, sources: Source[]) => void;
}
export function Organize({ session, root, intent, initial, target, close, saveAs }: Props) {
  const { t } = useI18n();
  const [sources, setSources] = useState(initial);
  const [connections, setConnections] = useState<AgentConnectionRecord[]>([]);
  const [selected, select] = useState("");
  const [instruction, prompt] = useState("");
  const [request, setRequest] = useState("");
  const [error, fail] = useState("");
  const [draft, edit] = useState<string>();
  const [running, busy] = useState(false);
  const guard = useRef({ active: true, id: "" });
  const connection = connections.find((c) => c.id === selected) ?? connections[0];
  const model = connection?.defaultModel || connection?.availableModels[0];
  const messages = prepareMessages(intent, instruction, sources, target);
  const overLimit = sources.length + (target ? 1 : 0) > 8 || messages[1].content.length > 28000;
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
      if (lifecycle.id) void cancelAgentChatRequest(lifecycle.id).catch(() => false);
    };
  }, [guard]);
  async function check() {
    if (root !== session.root) throw new Error("changed");
    for (const file of [...sources, ...(target ? [target] : [])]) {
      const tab = session.tabs.find((tab) => tab.path === file.path);
      const disk = await docs.read(root, file.path);
      if (
        file.version !== disk.version ||
        file.version !== (tab?.version ?? disk.version) ||
        file.revision !== (tab?.revision ?? 0) ||
        tab?.conflict
      )
        throw new Error("changed");
    }
  }
  async function send() {
    if (!connection || !model || overLimit || running) return;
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
      edit(
        target
          ? citations(
              reply.content,
              sources.map((s) => s.path),
              target.path,
            )
          : reply.content,
      );
      await check();
    } catch (err) {
      if (guard.current.active && guard.current.id === requestId)
        fail(String(err) === "Error: changed" ? t("docs.changed") : parseAgentError(err).message);
    } finally {
      if (guard.current.active && guard.current.id === requestId) {
        guard.current.id = "";
        busy(false);
        setRequest("");
      }
    }
  }
  async function apply() {
    if (!draft?.trim() || running) return;
    busy(true);
    fail("");
    try {
      await check();
      if (!guard.current.active) return;
      if (!target) {
        saveAs(draft, sources);
        return;
      }
      const tab = session.tabs.find((tab) => tab.path === target.path);
      if (!tab || tab.dirty || tab.saving || tab.version !== target.version || tab.revision !== target.revision)
        throw new Error("changed");
      session.edit(tab, draft);
      await session.save(tab);
      if (tab.dirty) throw new Error(tab.error ?? "write");
      close();
    } catch (err) {
      fail(errorText(t, err));
    } finally {
      busy(false);
    }
  }
  const title = t(intent === "ask" ? "docs.ask" : intent === "compose" ? "docs.compose" : "docs.update");
  const cancel = () => {
    if (running && !request) return;
    if (request) {
      guard.current.id = "";
      void cancelAgentChatRequest(request).catch(() => false);
    }
    close();
  };
  return (
    <ModalSurface label={title} onDismiss={cancel}>
      <div className="docs-shade">
        <section className="ds-surface docs-dialog docs-organize">
          <h3 className="docs-row">
            <ActionIcon name="agent" />
            {draft === undefined ? title : t(intent === "ask" ? "docs.answer" : "docs.result")}
          </h3>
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
                <p className="docs-location">
                  <ActionIcon name="info" />
                  {t("docs.scope")}
                </p>
                <strong>
                  {t("docs.references")} · {sources.length}
                </strong>
                {sources.map((s, index) => (
                  <div className="docs-row" key={s.path}>
                    <details>
                      <summary>
                        S{index + 1} · {s.path} {s.selection && t("docs.selection")} {s.dirty && t("docs.draft")}
                      </summary>
                      <pre>{s.text}</pre>
                    </details>
                    <Button
                      size="small"
                      aria-label={t("docs.remove") + " " + s.path}
                      disabled={running}
                      onClick={() => setSources(sources.filter((x) => x !== s))}
                    >
                      {t("docs.remove")}
                    </Button>
                  </div>
                ))}
                {target && (
                  <strong>
                    {t("docs.target")} · {target.path}
                  </strong>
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
              <details>
                <summary>{t("docs.references")}</summary>
                {sources.map((file, index) => (
                  <p key={file.path}>
                    S{index + 1} · {file.path}
                  </p>
                ))}
              </details>
              <Editor label={title} value={draft} onChange={edit} original={target?.text} disabled={running} />
              {/\[S(\d+)\](?!\()/g.test(
                citations(
                  draft,
                  sources.map((s) => s.path),
                  "out.md",
                ),
              ) && <p role="alert">{t("docs.unknown")}</p>}
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <footer>
            <Button disabled={running && !request} onClick={cancel}>
              {t("docs.cancel")}
            </Button>
            {draft === undefined ? (
              <Button
                busy={running}
                disabled={!model || overLimit || !sources.length || (!instruction.trim() && intent === "ask")}
                variant="primary"
                onClick={() => {
                  void send();
                }}
              >
                {t(running ? "docs.loading" : "docs.send")}
              </Button>
            ) : (
              <>
                {target && (
                  <Button disabled={running} onClick={() => saveAs(draft, sources)}>
                    {t("docs.saveAs")}
                  </Button>
                )}
                <Button
                  disabled={running || !draft.trim()}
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
        </section>
      </div>
    </ModalSurface>
  );
}
