// Bundled only in the isolated desktop stress app.
import { getIdentifier } from "@tauri-apps/api/app";
import { emit, listen } from "@tauri-apps/api/event";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { AgentContentCanvas } from "../components/agents/renderer";
import { createAgentTurnsStore } from "../components/agents/state/agent-turns-store";
import { listenAgentCliTurnEvents, prepareAgentChat, runAgentCliTurn } from "../platform/agent-cli-driver";
import { saveLocalAgentSession, type LocalAgentSession } from "../platform/local-agent-sessions";
import type { AgentNativeTool } from "../platform/agent-engine-registry";

type Sample = { ticket: string; id: string; repo: string; root: string; prompt: string; expected: string;
  round: number; tool: AgentNativeTool; sandbox: "plan_readonly" | "workspace_write" };

export async function resident(container: HTMLElement) {
  if (await getIdentifier() !== "com.claycosmos.nodalstudio.leadstress1214") return;
  const sessions = new Map<string, LocalAgentSession>();
  const turns = createAgentTurnsStore();
  let ticket = "";
  let active = false;
  const seen = new Set<string>();

  async function measure(item: Sample) {
    const { id, root, repo, tool, prompt, sandbox } = item;
    const input = document.createElement("textarea");
    input.value = prompt;
    const output = document.createElement("article");
    container.replaceChildren(input, output);
    const view = createRoot(output);
    const prior = sessions.get(tool);
    const local = prior?.localSessionId ?? crypto.randomUUID();
    let start = 0;
    let first = 0;
    let committed = 0;
    let visible = 0;
    const elapsed = () => Math.round(performance.now() - start);
    const unlisten = await listenAgentCliTurnEvents(event => {
      if (event.requestId !== id) return;
      turns.getState().applyCliEvent(event);
      if (event.kind !== "delta" || !event.text?.trim()) return;
      const text = turns.getState().byRequestId[id].text;
      const render = () => view.render(<AgentContentCanvas text={text} isStreaming onCopy={() => undefined} allowRemoteImages={false} />);
      if (first) {
        render();
        return;
      }
      first = elapsed();
      flushSync(render);
      if (output.textContent?.includes(text.trim())) {
        committed = elapsed();
        if (!document.hidden) requestAnimationFrame(() => requestAnimationFrame(() => {
          if (!document.hidden) visible = elapsed();
        }));
      }
    });
    try {
      await new Promise<void>(resolve => {
        input.onkeydown = event => {
          if (event.key === "Enter") {
            start = performance.now();
            resolve();
          }
        };
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      turns.getState().startTurn({ requestId: id, runId: id, repoKey: repo, sessionId: local, workspaceScopeKey: root,
        sessionToolKey: local + tool, tool, prompt, text: "", thinkingText: "", toolsUsed: [], startedAtMs: Date.now() });
      const binding = { engine: tool, source: "nodal" as const, localSessionId: local, roleId: "benchmark", title: "Speed sample",
        providerSessionId: prior?.providerSessionId, cwd: root, worktreePath: root, repoKey: repo, updatedAt: Date.now() };
      const saved = await saveLocalAgentSession(root, binding);
      if (!prior) prepareAgentChat(root, saved.localSessionId, id, tool, { cliSandbox: sandbox });
      const submit = elapsed();
      const result = await runAgentCliTurn({ tool, requestId: id, worktreePath: root, prompt: input.value,
        providerSessionId: saved.providerSessionId, localSessionId: saved.localSessionId, runtimeRoleId: "benchmark",
        nativeSession: prior ? { projectPath: root, localSessionId: saved.localSessionId } : undefined,
        cliSandbox: sandbox });
      const total = elapsed();
      if (result.content.trim() !== item.expected || !result.providerSessionId || result.exitCode !== 0 ||
        (prior && result.providerSessionId !== prior.providerSessionId)) throw Error("answer or session mismatch");
      sessions.set(tool, prior ?? await saveLocalAgentSession(root, {
        ...binding, localSessionId: saved.localSessionId, providerSessionId: result.providerSessionId, updatedAt: Date.now(),
      }));
      if (!committed || !first) throw Error("missing stream or DOM commit");
      await emit("resident-result", { id, first, total, visible: visible || null, committed, submit });
    } finally {
      unlisten();
      view.unmount();
      turns.getState().finishTurn(id);
    }
  }
  await listen<Sample>("resident-query", ({ payload }) => {
    if (!payload.id) {
      ticket = payload.ticket;
      void emit("resident-result", { ready: ticket });
      return;
    }
    if (active || !ticket || ticket !== payload.ticket || seen.has(payload.id) ||
      !payload.root.split("/").at(-1)?.startsWith("nodal-resident-") ||
      !/^No tools\. Reply with (only the code (PONG\d|[a-f0-9]{8})|just the eight-character code from my first message)\.$/.test(payload.prompt)) return;
    seen.add(payload.id);
    active = true;
    void measure(payload).catch(error => emit("resident-result", { id: payload.id, error: String(error).slice(0, 180) }))
      .finally(() => { active = false; });
  });
}
