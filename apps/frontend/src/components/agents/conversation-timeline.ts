import type { AgentRunRecord, CodexNativeMessage } from "../code-view/agents/agent-types";
import type { NativeHistoryPage, NativePreviewItem } from "./native-session-reader";

export interface NativeConversationTurn {
  id: string;
  items: readonly NativePreviewItem[];
  codex?: NativeHistoryPage["turns"][number]["codex"];
}

export type ConversationTurn =
  | { kind: "native"; turn: NativeConversationTurn }
  | { kind: "run"; run: AgentRunRecord; runtimeContext?: string; progressNotes?: string[]; finalReply?: string;
      inputImages?: (string | null)[]; outputImages?: (string | null)[] };

const contractStart = "[Nodal Studio Lead Orchestrator Contract]";
const contractEnd = "[/Nodal Studio Lead Orchestrator Contract]";
const dbHeader = "[Read-Only Database Metadata MCP (`nodal_db`) Active]\n";
const browserHeader = /^\[Local Dev Preview Chrome Bridge MCP \(`nodal_browser` · (?:Observe-Only|Interactive)\) Active\]\n/;
const roleHeader = "Agent role: ";
const roleEnd = "\n\nTask: ";
const contextSuffixes = [
  "\n\n[Explicit target specialist(s) requested via @mention: ",
  "\n\n## Attached Evidence\n\n",
  "\n\nThe user selected these references for this message. File paths are relative to the conversation's worktree.",
  "\n\n---\nContext:\n",
];

const normalizeText = (value: string): string => value.replace(/\r\n/g, "\n").trim();

/** Only recognizes known backend prefixes in their launch order. */
export function splitNodalPrompt(text: string): { prompt: string; context?: string } {
  let prompt = text.replace(/\r\n/g, "\n");
  const contexts: string[] = [];
  for (const [header, marker] of [[browserHeader, "<untrusted_browser_content>"], [dbHeader, "<untrusted_db_metadata>"]] as const) {
    const boundary = prompt.indexOf("\n\n");
    if (boundary < 0 || boundary > 4096) continue;
    const candidate = prompt.slice(0, boundary);
    const matches = typeof header === "string" ? candidate.startsWith(header) : header.test(candidate);
    if (matches && candidate.includes(marker)) {
      contexts.push(candidate);
      prompt = prompt.slice(boundary + 2);
    }
  }
  for (const [start, end, marker] of [
    ["[Nodal Studio • Project ownership]", "[/Nodal Studio • Project ownership]", "Own the requested outcome"],
    [contractStart, contractEnd, "HARD ORCHESTRATION RULES:"],
    ["[Nodal Studio Project Queue]", "[/Nodal Studio Project Queue]", "nodal_plan_upsert"],
  ]) {
    if (!prompt.startsWith(start + "\n")) continue;
    const closing = prompt.indexOf("\n" + end + "\n\n");
    if (closing < 0) continue;
    const context = prompt.slice(start.length, closing).trim();
    const body = prompt.slice(closing + end.length + 3);
    if (context.includes(marker) && (start !== contractStart || context.includes("nodal_plan_upsert")) && body.trim()) {
      contexts.push(context);
      prompt = body;
    }
  }
  return contexts.length && prompt.trim() ? { prompt, context: contexts.join("\n\n") } : { prompt: text };
}

export async function fingerprintSubmittedPrompt(prompt: string): Promise<string | undefined> {
  try {
    const bytes = await globalThis.crypto?.subtle?.digest("SHA-256", new TextEncoder().encode(normalizeText(prompt)));
    return bytes && Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}

export async function withNativePromptDigests(page: NativeHistoryPage): Promise<NativeHistoryPage> {
  const turns = await Promise.all(page.turns.map(async (turn) => {
    if (turn.items.filter((item) => item.role === "user").length !== 1 || turn.items[0]?.role !== "user") return turn;
    const [user, ...items] = turn.items;
    const { prompt, context } = splitNodalPrompt(user.text);
    const candidates = context === undefined ? [user.text] : [user.text, prompt];
    const digests = await Promise.all(candidates.map(fingerprintSubmittedPrompt));
    const promptDigests = digests.filter((digest) => digest !== undefined);
    return promptDigests.length ? { ...turn, items: [{ ...user, promptDigests }, ...items] } : turn;
  }));
  return { ...page, turns };
}

function matchesLegacyPrompt(prompt: string, run: AgentRunRecord): boolean {
  let candidate = normalizeText(prompt);
  const saved = normalizeText(run.prompt);
  if (candidate === saved) return true;
  if (candidate.startsWith(roleHeader)) {
    const end = candidate.indexOf(roleEnd, roleHeader.length);
    if (end > 0 && end < 4096) candidate = candidate.slice(end + roleEnd.length);
  }
  if (candidate.startsWith(saved)) {
    const suffix = candidate.slice(saved.length);
    return !suffix || contextSuffixes.some((prefix) => suffix.startsWith(prefix));
  }
  return false;
}

export function collectNativeTurns(pages: readonly NativeHistoryPage[]): NativeConversationTurn[] {
  const turns = new Map<string, { items: Map<string, NativePreviewItem>; codex?: NativeConversationTurn["codex"] }>();
  for (const page of [...pages].reverse()) {
    for (const turn of page.turns) {
      const stored = turns.get(turn.id) ?? { items: new Map<string, NativePreviewItem>() };
      for (const item of turn.items) stored.items.set(item.id, item);
      if (turn.codex) stored.codex = turn.codex;
      turns.set(turn.id, stored);
    }
  }
  return [...turns].map(([id, { items, codex }]) => ({ id, items: [...items.values()], ...(codex ? { codex } : {}) }));
}

function combinedReplies(replies: readonly string[]): string[] {
  return ["\n\n", "\n", ""].map((separator) => replies.join(separator));
}

/** Older app-server sessions do not tag the assistant's final message. */
export function codexAnswerItems(messages: readonly CodexNativeMessage[]): CodexNativeMessage[] {
  const answers = messages.filter((item) =>
    (item.phase === "final_answer" || item.phase === "partial_answer") && item.text.trim());
  return answers.length ? answers : messages.filter((item) => !item.phase && item.text.trim()).slice(-1);
}

function reconcileReply(run: AgentRunRecord, turn: NativeConversationTurn): ConversationTurn {
  const input = turn.items.find((item) => item.role === "user")?.text;
  const inputImages = turn.items.flatMap((item) => item.role === "user" ? item.images ?? [] : []);
  const outputImages = turn.items.flatMap((item) => item.role === "assistant" ? item.images ?? [] : []);
  const images = { ...(inputImages.length ? { inputImages } : {}), ...(outputImages.length ? { outputImages } : {}) };
  if (run.nativeTurnId === turn.id || turn.codex?.clientMessageId === run.id) {
    const messages = new Map(run.nativeMessages?.map(item => [item.id, item]));
    for (const item of turn.items) {
      if (item.role !== "assistant" || !item.text.trim()) continue;
      messages.set(item.id, { id: item.id, text: item.text, phase: turn.codex?.phases[item.id] ?? messages.get(item.id)?.phase });
    }
    const nativeMessages = [...messages.values()];
    const activities = new Map(turn.codex?.toolActivities?.map(item => [item.id, item]));
    for (const item of run.toolActivities ?? []) {
      const recovered = activities.get(item.id);
      activities.set(item.id, {
        ...recovered,
        ...item,
        output: item.output ?? recovered?.output,
        outputTruncated: item.output !== undefined ? item.outputTruncated : recovered?.outputTruncated,
      });
    }
    const status = turn.codex?.status;
    const recoveredStatus = run.status === "running"
      ? status === "completed" ? "completed" : status === "interrupted" ? "cancelled" : status === "failed" ? "failed" : run.status
      : run.status;
    const answer = codexAnswerItems(nativeMessages).map(item => item.text).join("\n\n");
    return {
      kind: "run",
      ...images,
      run: {
        ...run, codexAppServer: true, nativeTurnId: turn.id, nativeMessages, status: recoveredStatus,
        toolActivities: activities.size ? [...activities.values()] : undefined,
      },
      finalReply: answer || undefined,
      runtimeContext: input === run.prompt ? undefined : input,
    };
  }
  const replies = turn.items.filter((item) => item.role === "assistant" && item.text.trim()).map((item) => item.text);
  const lastReply = replies.at(-1);
  return {
    kind: "run",
    ...images,
    run,
    runtimeContext: input === run.prompt ? undefined : input,
    progressNotes: replies.slice(0, -1),
    finalReply: lastReply,
  };
}

/** Reconcile only unambiguous pairs from the same linked local conversation. */
export function mergeConversationTurns(
  nativeTurns: readonly NativeConversationTurn[],
  runs: readonly AgentRunRecord[],
): ConversationTurn[] {
  const localByReply = new Map<string, number[]>();
  runs.forEach((run, index) => {
    const reply = run.responseText && normalizeText(run.responseText);
    if (run.status === "running" || run.codexAppServer || !reply || !run.prompt.trim()) return;
    const previous = localByReply.get(reply) ?? [];
    previous.push(index);
    localByReply.set(reply, previous);
  });
  const byRunId = new Map(runs.map((run, index) => [run.id, index]));
  const byTurnId = new Map(runs.flatMap((run, index) => run.nativeTurnId ? [[run.nativeTurnId, index] as const] : []));
  const matches = nativeTurns.map(({ id, codex, items }) => {
    const linked = byTurnId.get(id);
    const client = codex?.clientMessageId ? byRunId.get(codex.clientMessageId) : undefined;
    if (linked !== undefined || client !== undefined) return [...new Set([linked, client].filter(index => index !== undefined))];
    const users = items.filter((item) => item.role === "user");
    if (users.length !== 1 || items[0] !== users[0]) return [];
    const user = users[0];
    const replies = items.slice(1).map((item) => normalizeText(item.text)).filter(Boolean);
    if (!replies.length) return [];
    const { prompt } = splitNodalPrompt(user.text);
    const candidates = new Set([replies[replies.length - 1], ...combinedReplies(replies)]
      .flatMap((reply) => localByReply.get(reply) ?? [])
      .filter((index) => {
        const run = runs[index];
        return run.nativePromptDigest && user.promptDigests?.length
          ? user.promptDigests.includes(run.nativePromptDigest)
          : matchesLegacyPrompt(prompt, run);
      }));
    return [...candidates];
  });
  const matchCounts = new Map<number, number>();
  for (const candidates of matches) {
    for (const index of candidates) matchCounts.set(index, (matchCounts.get(index) ?? 0) + 1);
  }

  const timeline: ConversationTurn[] = [];
  let nextLocal = 0;
  nativeTurns.forEach((turn, nativeIndex) => {
    const [match] = matches[nativeIndex];
    if (matches[nativeIndex].length !== 1 || match < nextLocal || matchCounts.get(match) !== 1) {
      timeline.push({ kind: "native", turn });
      return;
    }
    while (nextLocal < match) timeline.push({ kind: "run", run: runs[nextLocal++] });
    timeline.push(reconcileReply(runs[nextLocal++], turn));
  });
  while (nextLocal < runs.length) timeline.push({ kind: "run", run: runs[nextLocal++] });
  return timeline;
}
