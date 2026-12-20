import { DialogGrip, type DialogPlacement } from "../../design-system/DialogGrip";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { EmptyState } from "../../design-system/EmptyState";
import { ModalSurface } from "../../design-system/ModalSurface";
import { ToggleRow } from "../../design-system/forms";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { isKeyboardComposing } from "../keyboard-composition";
import type { TerminalQuickCommandsBarProps } from "./TerminalQuickCommandsBar";
import { quickCommandParameterNames, type QuickCommand, type QuickCommandParameter } from "./terminal-quick-commands";

type ManagerProps = Pick<TerminalQuickCommandsBarProps, "commands" | "tags" | "onSaveCommands"> & {
  onClose: () => void;
};

function matches(command: QuickCommand, query: string) {
  const term = query.trim().toLowerCase();
  return !term || [command.name, command.category, command.command].some(value => value.toLowerCase().includes(term));
}

export function TerminalQuickCommandManager({ commands, tags, onSaveCommands, onClose }: ManagerProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<QuickCommand | "new" | null>(null);
  const [focusId, setFocusId] = useState<string>();
  const [notice, setNotice] = useState("");
  const results = commands.filter(command => matches(command, query));
  const placement: DialogPlacement = useRef(undefined);
  const list = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);
  const focusedRow = useRef<HTMLButtonElement>(null);
  const edit = (command: QuickCommand | "new") => {
    scrollTop.current = list.current?.scrollTop ?? 0;
    setNotice("");
    setEditing(command);
  };
  useLayoutEffect(() => {
    if (!editing && list.current) {
      list.current.scrollTop = scrollTop.current;
      focusedRow.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [editing]);

  if (editing) {
    const original = editing === "new" ? undefined : editing;
    return <QuickCommandEditor
      placement={placement}
      original={original}
      tags={tags}
      onCancel={() => {
        setFocusId(original?.id);
        setEditing(null);
      }}
      onCommit={item => {
        const next = !item ? commands.filter(c => c.id !== original?.id)
          : original ? commands.map(c => c.id === item.id ? item : c) : [...commands, item];
        if (!onSaveCommands(next)) return false;
        if (item && !matches(item, query)) setQuery("");
        setNotice(item ? t("terminal.quickCommands.saved") : t("terminal.quickCommands.deleted"));
        setFocusId(item?.id);
        setEditing(null);
        return true;
      }}
    />;
  }

  return <ModalSurface label={t("terminal.quickCommands.manageTitle")} onDismiss={onClose}>
    <div className="terminal-dialog-backdrop">
      <section className="ds-surface terminal-dialog qc-manager">
        <header className="qc-header">
          <h2>{t("terminal.quickCommands.manageTitle")}</h2>
          <Button variant="ghost" className="qc-icon" aria-label={t("terminal.menu.close")} onClick={onClose}>
            <ActionIcon name="close" />
          </Button>
        </header>
        <div className="qc-toolbar">
          <label className="qc-search">
            <ActionIcon name="search" />
            <input type="search" data-modal-focus={!focusId || undefined}
              placeholder={t("terminal.quickCommands.search")} aria-label={t("terminal.quickCommands.search")}
              value={query} onChange={event => { setQuery(event.target.value); setNotice(""); }}
              onKeyDown={event => {
                if (isKeyboardComposing(event.nativeEvent)) return;
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  setQuery("");
                } else if (event.key === "Enter" && results[0]) {
                  event.preventDefault();
                  edit(results[0]);
                }
              }} />
          </label>
          <Button variant="primary" aria-label={t("terminal.quickCommands.addNew")} onClick={() => edit("new")}>
            <ActionIcon name="add" /><span>{t("terminal.quickCommands.addNew")}</span>
          </Button>
        </div>
        <div ref={list} className="qc-results">
          {results.length === 0 && <EmptyState icon={<ActionIcon name={commands.length ? "search" : "terminal"} />}
            title={commands.length ? t("terminal.quickCommands.noResults") : t("terminal.quickCommands.empty")} />}
          {results.map(command => (
            <button type="button" className="qc-item" key={command.id} title={command.command}
              ref={command.id === focusId ? focusedRow : undefined} data-modal-focus={command.id === focusId || undefined}
              onClick={() => edit(command)}>
              <ActionIcon name="terminal" />
              <span className="qc-item-text">
                <span className="qc-item-name">
                  <strong>{command.name}</strong>
                  {command.pinned !== false && <span className="qc-pin" role="img" aria-label={t("terminal.quickCommands.pinned")}>
                    <ActionIcon name="pin" />
                  </span>}
                </span>
                <code>{command.command}</code>
              </span>
              <span className="qc-category">{command.category}</span>
              <ActionIcon name="chevronRight" />
            </button>
          ))}
        </div>
        <div className="qc-status" role="status">
          {notice || t("terminal.quickCommands.count", { count: results.length })}
        </div>
        <DialogGrip windowKey="quick-commands" placement={placement} minWidth={384} minHeight={320} />
      </section>
    </div>
  </ModalSurface>;
}

function createDraft(command?: QuickCommand) {
  return {
    name: command?.name ?? "",
    category: command?.category || "Ops",
    command: command?.command ?? "",
    parameters: command?.parameters ?? [],
    pinned: command?.pinned !== false,
    sendEnter: command?.sendEnter ?? false,
    hosts: command?.availability?.hostPatterns?.join(", ") ?? "",
    tags: command?.availability?.tagIds ?? [],
  };
}

function newParameter(name: string): QuickCommandParameter {
  return { name, label: name, kind: "text", required: true };
}

function commaList(value: string) {
  return value.split(/[,，]/u).map(part => part.trim()).filter(Boolean);
}

function QuickCommandEditor({ placement, original, tags, onCommit, onCancel }: {
  placement: DialogPlacement;
  original?: QuickCommand;
  tags: ManagerProps["tags"];
  onCommit: (item: QuickCommand | null) => boolean;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(() => createDraft(original));
  const [confirm, setConfirm] = useState<"delete" | "discard" | null>(null);
  const [error, setError] = useState<{ field?: string; message: string }>();
  const title = original ? t("terminal.quickCommands.editTitle") : t("terminal.quickCommands.addNew");
  const confirmation = confirm === "delete" ? t("terminal.quickCommands.confirmDelete", { name: original?.name ?? "" })
    : t("terminal.quickCommands.confirmDiscard");
  const { parameters } = draft;
  const hasRestrictions = Boolean(original?.availability?.hostPatterns?.length || original?.availability?.tagIds?.length);
  const update = (change: Partial<typeof draft>) => {
    setDraft({ ...draft, ...change });
    setError(undefined);
  };
  const cancel = () => {
    if (JSON.stringify(draft) === JSON.stringify(createDraft(original))) onCancel();
    else setConfirm("discard");
  };
  const commit = (command: QuickCommand | null) => {
    if (!onCommit(command)) setError({ message: t("terminal.quickCommands.storageError") });
  };
  const invalid = (field: string, message: string) => {
    setError({ field, message });
    form.current?.querySelector<HTMLElement>(`[name="${field}"]`)?.focus();
  };
  const fieldProps = (name: string) => ({
    name,
    "aria-invalid": error?.field === name || undefined,
    "aria-describedby": error?.field === name ? id : undefined,
  });
  const save = () => {
    if (!draft.name.trim()) return invalid("name", t("terminal.quickCommands.nameRequired"));
    if (!draft.command.trim()) return invalid("command", t("terminal.quickCommands.commandRequired"));
    const names = new Set<string>();
    for (const [index, param] of parameters.entries()) {
      if (!param.name || names.has(param.name)) return invalid(`name-${index}`, t("terminal.quickCommands.uniqueParameter"));
      if (param.kind === "choice" && !param.choices?.some(value => value.trim())) {
        return invalid(`value-${index}`, t("terminal.quickCommands.choiceRequired"));
      }
      names.add(param.name);
    }
    const missing = quickCommandParameterNames(draft.command).find(name => !names.has(name));
    if (missing) return invalid("command", t("terminal.quickCommands.missingParameter", { name: missing }));
    const hostPatterns = commaList(draft.hosts);
    commit({
      ...original,
      id: original?.id ?? `qc_${crypto.randomUUID()}`,
      name: draft.name.trim(),
      category: draft.category.trim() || "Ops",
      command: draft.command,
      pinned: draft.pinned,
      sendEnter: draft.sendEnter,
      parameters: parameters.map(param => {
        if (param.kind !== "choice" || original?.parameters.includes(param)) return param;
        const choices = [...new Set((param.choices ?? []).map(value => value.trim()).filter(Boolean))];
        return { ...param, choices, defaultValue: param.defaultValue && choices.includes(param.defaultValue) ? param.defaultValue : choices[0] };
      }),
      availability: {
        ...original?.availability,
        hostPatterns: hostPatterns.length ? hostPatterns : undefined,
        tagIds: draft.tags.length ? draft.tags : undefined,
      },
    });
  };

  const updateParameter = (index: number, change: Partial<QuickCommandParameter>) => {
    update({ parameters: parameters.map((param, i) => i === index ? { ...param, ...change } : param) });
  };
  const addParameter = () => {
    let n = 1;
    while (parameters.some(param => param.name === `arg${n}`)) n++;
    update({ parameters: [...parameters, newParameter(`arg${n}`)] });
    requestAnimationFrame(() => {
      const field = form.current?.querySelector<HTMLInputElement>(`[name="name-${parameters.length}"]`);
      field?.focus();
      field?.select();
    });
  };

  return <>
    <ModalSurface label={title} onDismiss={cancel}>
      <div className="terminal-dialog-backdrop">
        <form ref={form} className="ds-surface terminal-dialog qc-manager" noValidate autoComplete="off"
          onSubmit={event => { event.preventDefault(); save(); }}
          onKeyDown={event => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !isKeyboardComposing(event.nativeEvent)) {
              event.preventDefault();
              save();
            }
          }}>
          <header className="qc-header"><h2>{title}</h2></header>
          <div className="qc-fields">
            <div className="qc-name-group">
              <label>{t("terminal.quickCommands.nameLabel")}
                <input data-modal-focus required {...fieldProps("name")} value={draft.name}
                  placeholder={t("terminal.quickCommands.nameExample")} onChange={e => update({ name: e.target.value })} />
              </label>
              <label>{t("terminal.quickCommands.categoryLabel")}
                <input value={draft.category} placeholder="Ops" onChange={e => update({ category: e.target.value })} />
              </label>
            </div>
            <div>
              <label>{t("terminal.quickCommands.commandLabel")}
                <textarea required {...fieldProps("command")} rows={3} spellCheck={false} autoCapitalize="off" autoCorrect="off"
                  placeholder="docker logs -f {{param.container|sh}}" value={draft.command} onChange={e => {
                    const command = e.target.value;
                    const added = quickCommandParameterNames(command).filter(name => !parameters.some(p => p.name === name));
                    update({ command, parameters: [...parameters, ...added.map(newParameter)] });
                  }} />
              </label>
              <div className="qc-hint">{t("terminal.quickCommands.templateHint", { param: "{{param.name|sh}}", context: "{{ctx.host}}" })}</div>
            </div>
            <section className="qc-params">
              <div className="qc-param-heading">
                <h3>{t("terminal.quickCommands.paramsLabel")}</h3>
                <Button size="small" variant="ghost" onClick={addParameter}>
                  <ActionIcon name="add" />{t("terminal.quickCommands.addParam")}
                </Button>
              </div>
              {parameters.map((param, index) => (
                <div key={index} className="qc-param">
                  <input {...fieldProps(`name-${index}`)} aria-label={t("terminal.quickCommands.paramNamePlaceholder")}
                    placeholder={t("terminal.quickCommands.paramNamePlaceholder")} value={param.name}
                    onChange={e => {
                      const name = e.target.value.replace(/[^A-Za-z0-9_]/gu, "");
                      updateParameter(index, { name, label: param.label === param.name ? name : param.label });
                    }} />
                  <select className="ds-select" value={param.kind} aria-label={t("terminal.quickCommands.paramType")}
                    onChange={e => updateParameter(index, {
                      kind: e.target.value as QuickCommandParameter["kind"], choices: undefined, defaultValue: undefined,
                      required: e.target.value === "secret" || param.required,
                    })}>
                    <option value="text">{t("terminal.quickCommands.paramKindText")}</option>
                    <option value="choice">{t("terminal.quickCommands.paramKindChoice")}</option>
                    <option value="secret">{t("terminal.quickCommands.paramKindSecret")}</option>
                  </select>
                  {param.kind === "secret" ? (
                    param.defaultValue ? <Button size="small" variant="secondary"
                      onClick={() => updateParameter(index, { defaultValue: undefined, required: true })}>
                      {t("terminal.quickCommands.clearSecret")}
                    </Button> : <span className="qc-hint">{t("terminal.quickCommands.runtimeSecret")}</span>
                  ) : <input {...fieldProps(`value-${index}`)} type="text"
                    aria-label={param.kind === "choice" ? t("terminal.quickCommands.choices") : t("terminal.quickCommands.paramDefaultPlaceholder")}
                    placeholder={param.kind === "choice" ? t("terminal.quickCommands.choices") : t("terminal.quickCommands.paramDefaultPlaceholder")}
                    value={param.kind === "choice" ? param.choices?.join(",") ?? "" : param.defaultValue ?? ""}
                    onChange={e => updateParameter(index, param.kind === "choice"
                      ? { choices: e.target.value.split(/[,，]/u) } : { defaultValue: e.target.value || undefined })} />}
                  <Button className="qc-icon" variant="ghost" aria-label={t("terminal.quickCommands.removeParam", { name: param.name })}
                    onClick={() => update({ parameters: parameters.filter((_, i) => i !== index) })}>
                    <ActionIcon name="remove" />
                  </Button>
                </div>
              ))}
              {parameters.some(param => param.kind === "secret") && <div className="qc-hint">
                {t("terminal.quickCommands.secretHint")}
              </div>}
            </section>
            <div className="qc-options" role="group" aria-label={t("terminal.quickCommands.optionsLabel")}>
              <ToggleRow label={t("terminal.quickCommands.pinToBar")} checked={draft.pinned} onChange={pinned => update({ pinned })} />
              <ToggleRow label={t("terminal.quickCommands.autoSubmit")} checked={draft.sendEnter} onChange={sendEnter => update({ sendEnter })} />
            </div>
            <details className="qc-scope" open={hasRestrictions} onToggle={event => {
              if (event.currentTarget.open && event.currentTarget.contains(document.activeElement)) {
                event.currentTarget.scrollIntoView?.({ block: "nearest" });
              }
            }}>
              <summary>{t("terminal.quickCommands.scope")}</summary>
              <div className="qc-hint">{t("terminal.quickCommands.scopeHint")}</div>
              <label>{t("terminal.quickCommands.hostPatternsLabel")}
                <input value={draft.hosts} placeholder="*.prod.internal, api-*" onChange={e => update({ hosts: e.target.value })} />
              </label>
              {tags.length > 0 && <div className="qc-tags" role="group" aria-label={t("terminal.quickCommands.tagScopeLabel")}>
                <span>{t("terminal.quickCommands.tagScopeLabel")}</span>
                {tags.map(tag => {
                  const active = draft.tags.includes(tag.id);
                  return <button type="button" key={tag.id} aria-pressed={active} onClick={() => update({
                    tags: active ? draft.tags.filter(value => value !== tag.id) : [...draft.tags, tag.id],
                  })}>{active && <ActionIcon name="check" />}{tag.name}</button>;
                })}
              </div>}
            </details>
          </div>
          <footer className="qc-footer">
            {error && <div id={id} role="alert">{error.message}</div>}
            {original && <Button variant="ghost" className="qc-delete" onClick={event => {
              event.currentTarget.focus({ preventScroll: true });
              setConfirm("delete");
            }}>
              <ActionIcon name="trash" />{t("ops.delete")}
            </Button>}
            <Button onClick={event => {
              event.currentTarget.focus({ preventScroll: true });
              cancel();
            }}>{t("ops.cancel")}</Button>
            <Button type="submit" variant="primary">{t("ops.save")}</Button>
          </footer>
          <DialogGrip windowKey="quick-commands" placement={placement} minWidth={384} minHeight={320} />
        </form>
      </div>
    </ModalSurface>
    {confirm && <ModalSurface label={confirmation} onDismiss={() => setConfirm(null)}>
      <div className="terminal-dialog-backdrop">
        <section className="ds-surface terminal-dialog qc-confirm">
          <h2>{confirmation}</h2>
          <div className="terminal-dialog-actions">
            <Button data-modal-focus onClick={() => setConfirm(null)}>{t("ops.cancel")}</Button>
            <Button variant="danger" onClick={() => {
              setConfirm(null);
              if (confirm === "delete") commit(null);
              else onCancel();
            }}>{confirm === "delete" ? t("ops.delete") : t("terminal.quickCommands.discard")}</Button>
          </div>
        </section>
      </div>
    </ModalSurface>}
  </>;
}
