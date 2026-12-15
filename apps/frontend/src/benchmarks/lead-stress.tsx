// Only bundled by lead-stress.vite.config.ts, never imported by the normal app.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createRoot } from "react-dom/client";
import { LeadDiscussion, LeadTopics } from "../components/agents/LeadDiscussion";
import { loadDiscussion } from "../components/agents/lead-discussion";
import { runAgentCliTurn } from "../platform/agent-cli-driver";
import { getAgentPipeline } from "../platform/agent-pipeline";
import { listWorkspaceRecords, upsertWorkspaceRecord } from "../platform/workspace-records";
import "../styles.css";

const scopeKey = "lead-desktop-stress";
const label = getCurrentWindow().label;
const root = document.querySelector<HTMLElement>("#root")!;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const report = (recordKey: string, result: object) => upsertWorkspaceRecord({
  entityType: "user_preference", scopeKey, recordKey, payloadJson: JSON.stringify({ ...result, time: Date.now() }),
});
type Fixture = { root: string; repo: string; token: string; time: number };

async function question(project: Fixture) {
  const started = Date.now();
  try {
    const result = await runAgentCliTurn({ requestId: crypto.randomUUID(), discussionOnly: true, discussionRepo: project.repo,
      tool: "claude_code", model: null, worktreePath: project.root, sandboxMode: "read_only", cliSandbox: "plan_readonly",
      prompt: "Read only marker.txt in this project. Return its single UUID. No network, edits or delegation." });
    return report(label, { repo: project.repo, started, result: result.content.includes(project.token) ? "correct" : "wrong" });
  } catch (error) {
    return report(label, { repo: project.repo, started, result: String(error).slice(0, 180) });
  }
}

// Double rAF includes a WebKit rendering opportunity after React commits.
const painted = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
async function measure(project: Fixture) {
  const pipeline = await getAgentPipeline(project.root, project.repo, 0);
  const store = await loadDiscussion("sample-" + project.repo, project.root);
  const state = store.snapshot();
  for (let i = 0; i < 100; i++) {
    const topic = crypto.randomUUID();
    state.topics.push({ id: topic, title: "Topic " + i });
    for (let j = 0; j < 100; j++) state.turns.push({ id: crypto.randomUUID(), topic, originalTopic: topic, created: i * 100 + j,
      status: "done", prompt: "Prompt " + j, answer: "Test reply **" + j + "**", tool: "codex", model: null });
  }
  state.view = state.current = state.topics[0].id;
  createRoot(root).render(<QueryClientProvider client={new QueryClient()}>
    <LeadTopics store={store} />
    <LeadDiscussion store={store} name="Lead" repoKey={project.repo} root={project.root}
      engines={["codex"]} lead={{ tool: "codex", model: null, reasoningEffort: "default", fastMode: false,
        cliSandbox: "plan_readonly", rawCliSandbox: "plan_readonly", isUsingWorkspaceDefault: true, isInheritingSandbox: false }}
      blocked={false} visible open loading unavailable={false} otherTurns={[]} pipeline={pipeline}
      git={false} inputId="question" onCopy={() => undefined} />
  </QueryClientProvider>);
  await painted();
  const input = document.querySelector<HTMLTextAreaElement>("#question")!;
  const topics = document.querySelectorAll<HTMLButtonElement>(".lead-topics button[title]");
  const switches: number[] = [], echoes: number[] = [];
  for (let i = 1; i <= 40; i++) {
    const start = performance.now();
    topics[i + 1].click();
    await painted();
    switches.push(performance.now() - start);
    if (store.snapshot().view !== state.topics[i].id) throw Error("Topic did not switch");
    store.draft("Message " + i);
    await painted();
    const sent = performance.now();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await painted();
    echoes.push(performance.now() - sent);
    if (root.querySelector(".lead-exchange:last-child .lead-question")?.textContent !== "Message " + i) throw Error("Missing echo");
  }
  const p95 = (values: number[]) => values.sort((a, b) => a - b)[37];
  await store.save();
  await report("perf", { repo: project.repo, samples: switches.length, echo: p95(echoes), switch: p95(switches),
    background: pipeline.runs.filter(run => run.state === "running").length, saved: !store.snapshot().saveFailed });
}

async function test() {
  const opened = Date.now();
  while (Date.now() - opened < 60000) {
    const rows = await listWorkspaceRecords("user_preference", scopeKey);
    const row = rows.find(item => item.recordKey === "parallel");
    const project = row && JSON.parse(row.payloadJson) as Fixture;
    if (project && project.time >= opened - 500) {
      await Promise.all([question(project), label === "main" ? measure(project) : undefined]);
      return;
    }
    await wait(100);
  }
}
// Vite's development server can also serve HTML files by name. Only the
// dedicated bundled entry should poll for fixtures or start CLI turns.
if (import.meta.env.PROD) {
  if (label === "main") void import("./resident").then(({ resident }) => resident(root));
  void test().catch(error => report("error-" + label, { message: String(error).slice(0, 180) }));
}
