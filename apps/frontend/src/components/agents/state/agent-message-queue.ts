import { createStore } from "zustand";
import type { AgentDraftAttachment } from "../agent-draft-attachments";
import type { ComposerMention, ComposerReference } from "../composer-references";

export type QueuePauseReason = "stopped" | "failed" | "uncertain" | "worktree" | "review" | "database" | "reference" | "unavailable" | "authorization";
export type QueuedTurnResult = "completed" | "superseded" | QueuePauseReason;

export interface QueuedMessageDraft {
  text: string;
  quote?: { sourceLabel: string; branchNote: string; replyText: string };
  attachments: readonly AgentDraftAttachment[];
  references: readonly ComposerReference[];
  mentions?: readonly ComposerMention[];
  databaseLabel?: string;
}

export interface QueuedMessage extends QueuedMessageDraft {
  id: string;
  worktreeLabel: string;
  deliver: (message: QueuedMessage, canStart: () => QueuePauseReason | undefined) => Promise<QueuedTurnResult>;
}

export interface MessageQueue {
  messages: readonly QueuedMessage[];
  editing?: { id: string; draft: QueuedMessageDraft };
  sending?: string;
  pause?: QueuePauseReason;
}

interface AgentMessageQueueState {
  queues: Record<string, MessageQueue>;
  enqueue: (key: string, message: QueuedMessage) => void;
  enqueueFront: (key: string, message: QueuedMessage) => void;
  prioritize: (key: string, id: string) => boolean;
  edit: (key: string, id: string) => void;
  updateEdit: (key: string, draft: QueuedMessageDraft) => void;
  finishEdit: (key: string, save: boolean) => void;
  remove: (key: string, id: string) => void;
  discard: (key: string) => void;
  move: (fromKey: string, toKey: string) => void;
  begin: (key: string) => QueuedMessage | undefined;
  finish: (key: string, id: string, result: QueuedTurnResult) => void;
  pause: (key: string, reason: QueuePauseReason) => void;
  resume: (key: string) => void;
}

export function createAgentMessageQueue() {
  return createStore<AgentMessageQueueState>()((set, get) => {
    function update(key: string, change: (queue: MessageQueue) => MessageQueue) {
      const current = get().queues;
      const previous = current[key];
      const next = change(previous ?? { messages: [] });
      if (next === previous) return;
      if (next.messages.length) set({ queues: { ...current, [key]: next } });
      else if (previous) {
        const remaining = { ...current };
        delete remaining[key];
        set({ queues: remaining });
      }
    }

    return {
      queues: {},
      enqueue: (key, message) => update(key, (queue) => ({ ...queue, messages: [...queue.messages, message] })),
      enqueueFront: (key, message) => update(key, (queue) => {
        const sendingIndex = queue.sending ? queue.messages.findIndex((entry) => entry.id === queue.sending) : -1;
        const insertAt = sendingIndex >= 0 ? sendingIndex + 1 : 0;
        const messages = [...queue.messages];
        messages.splice(insertAt, 0, message);
        return { ...queue, messages, pause: undefined };
      }),
      prioritize: (key, id) => {
        let moved = false;
        update(key, (queue) => {
          if (queue.sending === id || queue.editing?.id === id) return queue;
          const index = queue.messages.findIndex((entry) => entry.id === id);
          if (index < 0) return queue;
          moved = true;
          const target = queue.messages[index];
          const remaining = queue.messages.filter((entry) => entry.id !== id);
          const sendingIndex = queue.sending ? remaining.findIndex((entry) => entry.id === queue.sending) : -1;
          const insertAt = sendingIndex >= 0 ? sendingIndex + 1 : 0;
          remaining.splice(insertAt, 0, target);
          return { ...queue, messages: remaining, pause: undefined };
        });
        return moved;
      },
      edit: (key, id) => update(key, (queue) => {
        const message = queue.messages.find((entry) => entry.id === id);
        if (!message || queue.editing || queue.sending === id) return queue;
        const { text, quote, attachments, references, mentions, databaseLabel } = message;
        return { ...queue, editing: { id, draft: { text, quote, attachments, references, mentions, databaseLabel } } };
      }),
      updateEdit: (key, draft) => update(key, (queue) => queue.editing ? { ...queue, editing: { ...queue.editing, draft } } : queue),
      finishEdit: (key, save) => update(key, (queue) => {
        if (!queue.editing) return queue;
        const { id, draft } = queue.editing;
        return { ...queue, editing: undefined,
          messages: save ? queue.messages.map((message) => message.id === id ? { ...message, ...draft } : message) : queue.messages };
      }),
      remove: (key, id) => update(key, (queue) => queue.sending === id ? queue : {
        ...queue, messages: queue.messages.filter((message) => message.id !== id),
        editing: queue.editing?.id === id ? undefined : queue.editing,
      }),
      discard: (key) => update(key, () => ({ messages: [] })),
      move: (fromKey, toKey) => {
        if (fromKey === toKey) return;
        const current = get().queues;
        const source = current[fromKey];
        if (!source?.messages.length) return;
        const target = current[toKey];
        const next = { ...current };
        delete next[fromKey];
        next[toKey] = target ? {
          ...target,
          messages: [...target.messages, ...source.messages],
          pause: target.pause ?? source.pause,
        } : source;
        set({ queues: next });
      },
      begin: (key) => {
        const queue = get().queues[key];
        const head = queue?.messages[0];
        if (!head || queue.pause || queue.sending || queue.editing?.id === head.id) return undefined;
        update(key, (current) => ({ ...current, sending: head.id }));
        return head;
      },
      finish: (key, id, result) => update(key, (queue) => {
        if (queue.sending !== id) return queue;
        return result === "completed" || result === "superseded"
          ? { ...queue, sending: undefined, messages: queue.messages.filter((message) => message.id !== id) }
          : { ...queue, sending: undefined, pause: queue.pause ?? result };
      }),
      pause: (key, reason) => update(key, (queue) => queue.pause === reason ? queue : { ...queue, pause: reason }),
      resume: (key) => update(key, (queue) => queue.pause && !queue.sending ? { ...queue, pause: undefined } : queue),
    };
  });
}
