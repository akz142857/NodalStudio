import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { SchemaObjectMenu } from "../SchemaObjectMenu";
import { isKeyboardComposing } from "../keyboard-composition";
import { composerMentionReferences, mapComposerMentions, removeComposerToken } from "./composer-references";
import type { createAgentMessageQueue, MessageQueue, QueuedMessage } from "./state/agent-message-queue";

export function AgentMessageQueue({ queueKey, queue, store, canResume, liveRunning, onSendNow, onFocusComposer }: {
  queueKey: string;
  queue?: MessageQueue;
  store: ReturnType<typeof createAgentMessageQueue>;
  canResume: boolean;
  liveRunning?: boolean;
  onSendNow?: (id: string) => void;
  onFocusComposer: () => void;
}) {
  const { t } = useI18n();
  const listId = useId();
  const [expanded, setExpanded] = useState(true);
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLButtonElement; position?: { x: number; y: number } }>();
  const header = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const actions = useRef(new Map<string, HTMLButtonElement>());
  const focusedRow = useRef<{ id: string; index: number } | undefined>(undefined);
  const restoreEditorFocus = useRef<string | undefined>(undefined);
  const editingId = queue?.editing?.id;
  const editing = queue?.editing?.draft;
  const editable = Boolean(editing && (editing.text.trim() || editing.quote || editing.attachments.length || editing.references.length));

  useLayoutEffect(() => {
    focusedRow.current = undefined;
    restoreEditorFocus.current = undefined;
  }, [queueKey]);

  useLayoutEffect(() => {
    if (editingId && expanded) editor.current?.focus();
  }, [editingId, expanded]);

  useLayoutEffect(() => {
    if (restoreEditorFocus.current) {
      const id = restoreEditorFocus.current;
      restoreEditorFocus.current = undefined;
      const target = actions.current.get(id);
      if (target && !target.disabled) { target.focus(); return; }
    }
    const last = focusedRow.current;
    if (!last || (queue?.messages.some((message) => message.id === last.id) && queue.sending !== last.id)) return;
    focusedRow.current = undefined;
    const next = queue?.messages.slice(last.index).find((message) => message.id !== queue.sending);
    const target = (next && actions.current.get(next.id)) || header.current;
    if (target) target.focus();
    else onFocusComposer();
  }, [onFocusComposer, queue?.messages, queue?.sending]);

  function finishEdit(save: boolean) {
    if (!editingId || (save && !editable)) return;
    restoreEditorFocus.current = editingId;
    store.getState().finishEdit(queueKey, save);
  }

  function removeReference(id: string) {
    if (!editing) return;
    let text = editing.text;
    let mentions = editing.mentions;
    if (mentions) {
      for (const mention of mentions.slice().reverse()) {
        if (mention.reference.id !== id) continue;
        ({ text, mentions } = removeComposerToken(text, mentions, mention));
      }
    }
    editor.current?.focus();
    store.getState().updateEdit(queueKey, { ...editing, text, mentions, references: editing.references.filter(item => item.id !== id) });
  }

  function summary(message: QueuedMessage) {
    return message.text.trim().replace(/\s+/g, " ") || message.quote?.sourceLabel
      || message.attachments[0]?.title || message.references[0]?.label || t("agentsWorkspace.queue.attachedContent");
  }

  if (!queue?.messages.length) return null;
  const menuMessage = expanded ? queue.messages.find((message) => message.id === menu?.id && message.id !== queue.sending) : undefined;
  const pauseMessage = queue.pause && t(`agentsWorkspace.queue.pause.${queue.pause}`);

  return (
    <section className="agents-message-queue" aria-label={t("agentsWorkspace.queue.title")}
      onBlurCapture={(event) => {
        if (!event.relatedTarget || (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)
          && !(event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest('[role="menu"]')))) focusedRow.current = undefined;
      }}>
      <Button ref={header} size="small" variant="ghost" className="agents-message-queue-heading"
        aria-expanded={expanded} aria-controls={listId}
        aria-description={pauseMessage || undefined}
        onFocus={() => { focusedRow.current = undefined; }}
        onClick={() => setExpanded((open) => !open)}>
        <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />
        <span>{t("agentsWorkspace.queue.count", { count: queue.messages.length })}</span>
      </Button>
      {pauseMessage && (
        <div className="agents-message-queue-pause">
          <p role="status">{pauseMessage}</p>
          <Button size="small" disabled={!canResume || Boolean(queue.sending)} onClick={() => {
            header.current?.focus();
            store.getState().resume(queueKey);
          }}>{t("agentsWorkspace.queue.resume")}</Button>
        </div>
      )}
      <ol id={listId} className="agents-message-queue-list" hidden={!expanded} data-editing={Boolean(editingId)}>
        {queue.messages.map((message, index) => {
          const sending = message.id === queue.sending;
          const brief = summary(message);
          const referenceCount = message.attachments.length + message.references.length + Number(Boolean(message.quote));
          return (
            <li key={message.id} className="agents-message-queue-row"
              onFocusCapture={() => { focusedRow.current = { id: message.id, index }; }}
              onContextMenu={(event) => {
                const anchor = actions.current.get(message.id);
                if (!anchor || sending || message.id === editingId) return;
                event.preventDefault();
                setMenu({ id: message.id, anchor, position: { x: event.clientX, y: event.clientY } });
              }}>
              {message.id === editingId && editing ? (
                <div className="agents-message-queue-editor">
                  <textarea ref={editor} rows={2} aria-label={t("agentsWorkspace.queue.editMessage")}
                    value={editing.text} onChange={(event) => {
                      const { value: text, selectionStart } = event.currentTarget;
                      const mentions = editing.mentions && mapComposerMentions(editing.mentions, editing.text, text, selectionStart);
                      store.getState().updateEdit(queueKey, { ...editing, text, mentions,
                        references: mentions ? composerMentionReferences(mentions) : editing.references });
                    }}
                    onKeyDown={(event) => {
                      if (isKeyboardComposing(event.nativeEvent)) return;
                      if (event.key === "Escape" || (event.key === "Enter" && (event.metaKey || event.ctrlKey))) {
                        event.preventDefault();
                        event.stopPropagation();
                        if (!event.repeat) finishEdit(event.key === "Enter");
                      }
                    }} />
                  <div className="agents-message-queue-references">
                    {editing.attachments.map((attachment) => (
                      <Reference key={attachment.id} label={attachment.title} onRemove={() => {
                        editor.current?.focus();
                        store.getState().updateEdit(queueKey, { ...editing, attachments: editing.attachments.filter((item) => item.id !== attachment.id) });
                      }} />
                    ))}
                    {editing.references.map(reference => <Reference key={reference.id} label={reference.label}
                      title={reference.kind === "file" ? reference.path : reference.label} onRemove={() => removeReference(reference.id)} />)}
                    {editing.quote && <Reference label={editing.quote.sourceLabel} onRemove={() => {
                      editor.current?.focus();
                      store.getState().updateEdit(queueKey, { ...editing, quote: undefined });
                    }} />}
                    {editing.databaseLabel && <Reference label={editing.databaseLabel} onRemove={() => {
                      editor.current?.focus();
                      store.getState().updateEdit(queueKey, { ...editing, databaseLabel: undefined });
                    }} />}
                  </div>
                  <div className="agents-message-queue-edit-actions">
                    <Button size="small" variant="ghost" onClick={() => finishEdit(false)}>{t("agentsWorkspace.queue.cancel")}</Button>
                    <Button size="small" variant="primary" disabled={!editable} onClick={() => finishEdit(true)}>{t("agentsWorkspace.queue.save")}</Button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="agents-message-queue-line">
                    <span className="agents-message-queue-text">{brief}</span>
                    <span className="agents-message-queue-meta">
                      {message.worktreeLabel}
                      {message.databaseLabel && ` · ${message.databaseLabel}`}
                      {referenceCount > 0 && ` · ${t("agentsWorkspace.queue.references", { count: referenceCount })}`}
                      {sending && <span role="status">{` · ${t("agentsWorkspace.queue.sending")}`}</span>}
                    </span>
                  </div>
                  <div className="agents-message-queue-row-actions">
                    {onSendNow && (
                      <Button size="small" variant="ghost" className="agents-message-queue-send-now"
                        disabled={sending || Boolean(editingId) || !canResume}
                        title={t(liveRunning ? "agentsWorkspace.queue.interruptAndSend" : "agentsWorkspace.queue.sendNow")}
                        aria-label={t(liveRunning ? "agentsWorkspace.queue.interruptAndSendFor" : "agentsWorkspace.queue.sendNowFor", { message: brief.slice(0, 65) })}
                        onClick={() => onSendNow(message.id)}>
                        <ActionIcon name={liveRunning ? "bolt" : "play"} />
                      </Button>
                    )}
                    <Button size="small" variant="ghost" className="agents-message-queue-more"
                      ref={(element) => {
                        if (element) actions.current.set(message.id, element);
                        else actions.current.delete(message.id);
                      }}
                      disabled={sending}
                      aria-label={t("agentsWorkspace.queue.actions", { message: brief.slice(0, 65) })}
                      aria-haspopup="menu" aria-expanded={menuMessage?.id === message.id}
                      onClick={(event) => setMenu({ id: message.id, anchor: event.currentTarget })}>
                      <ActionIcon name="more" />
                    </Button>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ol>
      {menu && menuMessage && (
        <SchemaObjectMenu {...(menu.position ? { ...menu.position, origin: menu.anchor } : { anchor: menu.anchor })}
          name={summary(menuMessage)} showName={false}
          onClose={(restoreFocus) => { setMenu(undefined); if (restoreFocus) menu.anchor.focus(); }}
          actions={[
            { label: t("agentsWorkspace.queue.edit"), leading: <ActionIcon name="edit" />, disabled: Boolean(editingId), run: () => store.getState().edit(queueKey, menu.id) },
            ...(onSendNow ? [{
              label: t(liveRunning ? "agentsWorkspace.queue.interruptAndSend" : "agentsWorkspace.queue.sendNow"),
              leading: <ActionIcon name={liveRunning ? "bolt" : "play"} />,
              disabled: Boolean(editingId) || !canResume,
              run: () => onSendNow(menu.id),
            }] : []),
            { label: t("agentsWorkspace.queue.remove"), leading: <ActionIcon name="trash" />, danger: true, run: () => store.getState().remove(queueKey, menu.id) },
          ]} />
      )}
    </section>
  );
}

function Reference({ label, title, onRemove }: { label: string; title?: string; onRemove: () => void }) {
  const { t } = useI18n();
  return <Button size="small" className="agents-message-queue-reference" title={title ?? label}
    aria-label={t("agentsWorkspace.queue.removeReference", { name: label })}
    onClick={onRemove}><span>{label}</span><ActionIcon name="close" /></Button>;
}
