import { useMemo, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { OpsTag } from "../../platform/ops";
import type { TerminalCommandRiskAssessment } from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";
import {
  expandQuickCommand,
  isQuickCommandAvailable,
  type QuickCommand,
  type QuickCommandContext,
  type QuickCommandParameter,
} from "./terminal-quick-commands";

export interface TerminalQuickCommandsBarProps {
  commands: QuickCommand[];
  context: QuickCommandContext;
  tags: OpsTag[];
  onExecute: (command: string, sendEnter: boolean, hasSecrets?: boolean) => void;
  onSaveCommands: (next: QuickCommand[]) => void;
  classifyCommand?: (command: string) => Promise<TerminalCommandRiskAssessment>;
}

export function TerminalQuickCommandsBar({
  commands,
  context,
  tags,
  onExecute,
  onSaveCommands,
  classifyCommand,
}: TerminalQuickCommandsBarProps) {
  const { t } = useI18n();
  const [selectedCategory, setSelectedCategory] = useState<string>("__all__");
  const [runningCmd, setRunningCmd] = useState<QuickCommand | null>(null);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [runRisk, setRunRisk] = useState<TerminalCommandRiskAssessment | null>(null);
  const [manageOpen, setManageOpen] = useState(false);

  // Manage modal draft state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftCommand, setDraftCommand] = useState("");
  const [draftCategory, setDraftCategory] = useState("Ops");
  const [draftDescription, setDraftDescription] = useState("");
  const [draftSendEnter, setDraftSendEnter] = useState(false);
  const [draftPinned, setDraftPinned] = useState(true);
  const [draftProtocols, setDraftProtocols] = useState<("local" | "ssh")[]>(["local", "ssh"]);
  const [draftHostPatterns, setDraftHostPatterns] = useState("");
  const [draftTagIds, setDraftTagIds] = useState<string[]>([]);
  const [draftParams, setDraftParams] = useState<QuickCommandParameter[]>([]);

  const availableCommands = useMemo(
    () => commands.filter((cmd) => isQuickCommandAvailable(cmd, context)),
    [commands, context],
  );

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const cmd of availableCommands) {
      if (cmd.category.trim()) set.add(cmd.category.trim());
    }
    return Array.from(set).sort();
  }, [availableCommands]);

  const visibleChips = useMemo(() => {
    const filtered = selectedCategory === "__all__"
      ? availableCommands.filter((c) => c.pinned !== false)
      : availableCommands.filter((c) => c.category === selectedCategory);
    return filtered.length > 0 ? filtered : availableCommands.slice(0, 8);
  }, [availableCommands, selectedCategory]);

  const openRunner = (cmd: QuickCommand) => {
    const initial: Record<string, string> = {};
    for (const p of cmd.parameters) {
      initial[p.name] = p.defaultValue ?? "";
    }
    const expanded = expandQuickCommand(cmd, initial, context);
    if (cmd.parameters.length === 0 && !cmd.confirmAlways) {
      if (classifyCommand && cmd.sendEnter) {
        void classifyCommand(expanded.command).then((assessment) => {
          if (assessment.level === "highRisk") {
            setParamValues(initial);
            setRunRisk(assessment);
            setRunningCmd(cmd);
          } else {
            onExecute(expanded.command, cmd.sendEnter, expanded.hasSecrets);
          }
        }).catch(() => onExecute(expanded.command, cmd.sendEnter, expanded.hasSecrets));
        return;
      }
      onExecute(expanded.command, cmd.sendEnter, expanded.hasSecrets);
      return;
    }
    setParamValues(initial);
    setRunRisk(null);
    setRunningCmd(cmd);
    if (classifyCommand && expanded.command.trim()) {
      void classifyCommand(expanded.command).then(setRunRisk).catch(() => {});
    }
  };

  const resetEditor = () => {
    setEditingId(null);
    setDraftName("");
    setDraftCommand("");
    setDraftCategory("Ops");
    setDraftDescription("");
    setDraftSendEnter(false);
    setDraftPinned(true);
    setDraftProtocols(["local", "ssh"]);
    setDraftHostPatterns("");
    setDraftTagIds([]);
    setDraftParams([]);
  };

  const startEdit = (cmd: QuickCommand) => {
    setEditingId(cmd.id);
    setDraftName(cmd.name);
    setDraftCommand(cmd.command);
    setDraftCategory(cmd.category || "Ops");
    setDraftDescription(cmd.description ?? "");
    setDraftSendEnter(cmd.sendEnter);
    setDraftPinned(cmd.pinned !== false);
    setDraftProtocols(cmd.availability?.protocols?.length ? [...cmd.availability.protocols] : ["local", "ssh"]);
    setDraftHostPatterns((cmd.availability?.hostPatterns ?? []).join(", "));
    setDraftTagIds([...(cmd.availability?.tagIds ?? [])]);
    setDraftParams(cmd.parameters.map((p) => ({ ...p })));
  };

  const handleSaveDraft = () => {
    const name = draftName.trim();
    const command = draftCommand;
    if (!name || !command.trim()) return;
    const hostPatterns = draftHostPatterns
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const nextItem: QuickCommand = {
      id: editingId ?? `qc_${Date.now().toString(36)}`,
      name,
      command,
      category: draftCategory.trim() || "Ops",
      description: draftDescription.trim() || undefined,
      pinned: draftPinned,
      sendEnter: draftSendEnter,
      parameters: draftParams.filter((p) => p.name.trim()),
      availability: {
        protocols: draftProtocols.length > 0 ? draftProtocols : ["local", "ssh"],
        tagIds: draftTagIds.length > 0 ? draftTagIds : undefined,
        hostPatterns: hostPatterns.length > 0 ? hostPatterns : undefined,
      },
    };
    const exists = commands.some((c) => c.id === nextItem.id);
    const nextList = exists
      ? commands.map((c) => (c.id === nextItem.id ? nextItem : c))
      : [...commands, nextItem];
    onSaveCommands(nextList);
    resetEditor();
  };

  const expandedRun = runningCmd ? expandQuickCommand(runningCmd, paramValues, context) : null;

  return (
    <>
      <div className="terminal-quick-bar" role="toolbar" aria-label={t("terminal.quickCommands.title")}>
        <select
          className="terminal-quick-bar-select"
          aria-label={t("terminal.quickCommands.categoryFilter")}
          value={selectedCategory}
          onChange={(event) => setSelectedCategory(event.target.value)}
        >
          <option value="__all__">{t("terminal.quickCommands.allGroups")}</option>
          {categories.map((cat) => (
            <option key={cat} value={cat}>{cat}</option>
          ))}
        </select>
        <div className="terminal-quick-bar-chips">
          {visibleChips.map((cmd) => (
            <button
              key={cmd.id}
              type="button"
              className="terminal-quick-chip"
              title={cmd.description ? `${cmd.description}\n${cmd.command}` : cmd.command}
              onClick={(event) => {
                if (event.shiftKey) {
                  const expanded = expandQuickCommand(cmd, {}, context);
                  if (expanded.missingParams.length === 0) {
                    onExecute(expanded.command, false, expanded.hasSecrets);
                    return;
                  }
                }
                openRunner(cmd);
              }}
            >
              <ActionIcon name="bolt" />
              <span>{cmd.name}</span>
            </button>
          ))}
        </div>
        <Button
          type="button"
          size="small"
          variant="ghost"
          onClick={() => setManageOpen(true)}
        >
          {t("terminal.quickCommands.manage")}
        </Button>
      </div>

      {runningCmd && expandedRun && (
        <ModalSurface
          label={runningCmd.name}
          onDismiss={() => setRunningCmd(null)}
        >
          <div className="terminal-dialog-backdrop">
            <div className="ds-surface terminal-dialog">
              <h2>{runningCmd.name}</h2>
              {runningCmd.description && <p>{runningCmd.description}</p>}

              {runningCmd.parameters.length > 0 && (
                <div className="terminal-qc-param-list">
                  {runningCmd.parameters.map((param) => (
                    <label key={param.name} className="terminal-qc-field">
                      <span>
                        {param.label || param.name}
                        {param.required ? " *" : ""}
                      </span>
                      {param.kind === "choice" && param.choices && param.choices.length > 0 ? (
                        <div className="terminal-qc-choices">
                          {param.choices.map((choice) => {
                            const selected = (paramValues[param.name] ?? param.defaultValue ?? "") === choice;
                            return (
                              <button
                                key={choice}
                                type="button"
                                className="terminal-inline-ai-chip"
                                aria-pressed={selected}
                                onClick={() => setParamValues((prev) => ({ ...prev, [param.name]: choice }))}
                              >
                                {choice}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <input
                          type={param.kind === "secret" ? "password" : "text"}
                          className="terminal-qc-input"
                          value={paramValues[param.name] ?? ""}
                          onChange={(event) => {
                            const nextVal = event.target.value;
                            setParamValues((prev) => ({ ...prev, [param.name]: nextVal }));
                          }}
                        />
                      )}
                    </label>
                  ))}
                </div>
              )}

              <div className="terminal-qc-preview">
                <span className="terminal-paste-meta">
                  {expandedRun.hasSecrets
                    ? t("terminal.quickCommands.previewRedacted")
                    : t("terminal.quickCommands.preview")}
                </span>
                <pre>{expandedRun.preview}</pre>
              </div>

              {runRisk?.level === "highRisk" && (
                <div className="terminal-risk-callout" role="alert">
                  <strong>{t("terminal.risk.highRiskTitle")}</strong>
                  {runRisk.reasons.length > 0 && <p>{runRisk.reasons[0]}</p>}
                </div>
              )}

              <div className="terminal-dialog-actions">
                <Button type="button" variant="ghost" onClick={() => setRunningCmd(null)}>
                  {t("ops.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={expandedRun.missingParams.length > 0}
                  onClick={() => {
                    onExecute(expandedRun.command, false, expandedRun.hasSecrets);
                    setRunningCmd(null);
                  }}
                >
                  {t("terminal.quickCommands.insertOnly")}
                </Button>
                <Button
                  type="button"
                  variant={runRisk?.level === "highRisk" ? "danger" : "primary"}
                  disabled={expandedRun.missingParams.length > 0}
                  onClick={() => {
                    onExecute(expandedRun.command, true, expandedRun.hasSecrets);
                    setRunningCmd(null);
                  }}
                >
                  {t("terminal.quickCommands.run")}
                </Button>
              </div>
            </div>
          </div>
        </ModalSurface>
      )}

      {manageOpen && (
        <ModalSurface
          label={t("terminal.quickCommands.manageTitle")}
          onDismiss={() => setManageOpen(false)}
        >
          <div className="terminal-dialog-backdrop">
            <div className="ds-surface terminal-dialog terminal-qc-manager">
              <h2>{t("terminal.quickCommands.manageTitle")}</h2>
              <div className="terminal-qc-list">
                {commands.map((cmd) => (
                  <div key={cmd.id} className="terminal-qc-row">
                    <div className="terminal-qc-row-info">
                      <strong>{cmd.name}</strong>
                      <span className="terminal-paste-meta">{cmd.category} · {cmd.command}</span>
                    </div>
                    <div className="terminal-qc-row-actions">
                      <Button type="button" size="small" variant="ghost" onClick={() => startEdit(cmd)}>
                        {t("terminal.quickCommands.edit")}
                      </Button>
                      <Button
                        type="button"
                        size="small"
                        variant="ghost"
                        onClick={() => onSaveCommands(commands.filter((c) => c.id !== cmd.id))}
                      >
                        {t("ops.delete")}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="terminal-qc-editor">
                <h3>{editingId ? t("terminal.quickCommands.edit") : t("terminal.quickCommands.addNew")}</h3>
                <div className="terminal-qc-grid">
                  <label className="terminal-qc-field">
                    <span>{t("terminal.quickCommands.nameLabel")}</span>
                    <input
                      type="text"
                      className="terminal-qc-input"
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                    />
                  </label>
                  <label className="terminal-qc-field">
                    <span>{t("terminal.quickCommands.categoryLabel")}</span>
                    <input
                      type="text"
                      className="terminal-qc-input"
                      value={draftCategory}
                      onChange={(e) => setDraftCategory(e.target.value)}
                    />
                  </label>
                </div>
                <label className="terminal-qc-field">
                  <span>{t("terminal.quickCommands.commandLabel")}</span>
                  <textarea
                    className="terminal-paste-editor"
                    rows={3}
                    placeholder="docker logs -f {{param.container|sh}}"
                    value={draftCommand}
                    onChange={(e) => {
                      const nextCmd = e.target.value;
                      setDraftCommand(nextCmd);
                      // Auto-register newly referenced {{param.<name>}} tokens not yet in draftParams.
                      const matches = nextCmd.matchAll(/\{\{\s*param\.([A-Za-z0-9_]+)(?:\|sh)?\s*\}\}/gu);
                      const detected: string[] = [];
                      for (const m of matches) {
                        const key = m[1];
                        if (key && !detected.includes(key)) detected.push(key);
                      }
                      if (detected.length > 0) {
                        setDraftParams((prev) => {
                          const existing = new Set(prev.map((p) => p.name));
                          const added: QuickCommandParameter[] = detected
                            .filter((key) => !existing.has(key))
                            .map((key) => ({ name: key, label: key, kind: "text", required: true }));
                          return added.length > 0 ? [...prev, ...added] : prev;
                        });
                      }
                    }}
                  />
                </label>
                <div className="terminal-qc-field">
                  <div className="terminal-inline-ai-header">
                    <span>{t("terminal.quickCommands.paramsLabel")}</span>
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      onClick={() => setDraftParams((prev) => [
                        ...prev,
                        { name: `arg${prev.length + 1}`, label: `arg${prev.length + 1}`, kind: "text", required: true },
                      ])}
                    >
                      + {t("terminal.quickCommands.addParam")}
                    </Button>
                  </div>
                  {draftParams.length > 0 && (
                    <div className="terminal-qc-param-list">
                      {draftParams.map((param, idx) => (
                        <div key={`${param.name}-${idx}`} className="terminal-qc-param-editor-row">
                          <input
                            type="text"
                            className="terminal-qc-input"
                            placeholder={t("terminal.quickCommands.paramNamePlaceholder")}
                            value={param.name}
                            onChange={(e) => {
                              const nextName = e.target.value.replace(/[^A-Za-z0-9_]/gu, "");
                              setDraftParams((prev) => prev.map((p, i) => (
                                i === idx ? { ...p, name: nextName, label: p.label === p.name ? nextName : p.label } : p
                              )));
                            }}
                          />
                          <select
                            className="terminal-qc-input"
                            value={param.kind}
                            onChange={(e) => {
                              const nextKind = e.target.value as QuickCommandParameter["kind"];
                              setDraftParams((prev) => prev.map((p, i) => (
                                i === idx ? { ...p, kind: nextKind } : p
                              )));
                            }}
                          >
                            <option value="text">{t("terminal.quickCommands.paramKindText")}</option>
                            <option value="choice">{t("terminal.quickCommands.paramKindChoice")}</option>
                            <option value="secret">{t("terminal.quickCommands.paramKindSecret")}</option>
                          </select>
                          <input
                            type="text"
                            className="terminal-qc-input"
                            placeholder={t("terminal.quickCommands.paramDefaultPlaceholder")}
                            value={param.kind === "choice" ? (param.choices ?? []).join(",") : (param.defaultValue ?? "")}
                            onChange={(e) => {
                              const val = e.target.value;
                              setDraftParams((prev) => prev.map((p, i) => {
                                if (i !== idx) return p;
                                if (p.kind === "choice") {
                                  const choices = val.split(",").map((s) => s.trim()).filter(Boolean);
                                  return { ...p, choices, defaultValue: choices[0] };
                                }
                                return { ...p, defaultValue: val || undefined };
                              }));
                            }}
                          />
                          <Button
                            type="button"
                            size="small"
                            variant="ghost"
                            aria-label={t("ops.delete")}
                            onClick={() => setDraftParams((prev) => prev.filter((_, i) => i !== idx))}
                          >
                            <ActionIcon name="close" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="terminal-qc-grid">
                  <label className="terminal-qc-field">
                    <span>{t("terminal.quickCommands.hostPatternsLabel")}</span>
                    <input
                      type="text"
                      className="terminal-qc-input"
                      placeholder="*.prod.internal, api-*"
                      value={draftHostPatterns}
                      onChange={(e) => setDraftHostPatterns(e.target.value)}
                    />
                  </label>
                  <div className="terminal-qc-field">
                    <span>{t("terminal.quickCommands.optionsLabel")}</span>
                    <div className="terminal-qc-choices">
                      <label className="terminal-qc-checkbox">
                        <input
                          type="checkbox"
                          checked={draftSendEnter}
                          onChange={(e) => setDraftSendEnter(e.target.checked)}
                        />
                        <span>{t("terminal.quickCommands.autoSubmit")}</span>
                      </label>
                      <label className="terminal-qc-checkbox">
                        <input
                          type="checkbox"
                          checked={draftPinned}
                          onChange={(e) => setDraftPinned(e.target.checked)}
                        />
                        <span>{t("terminal.quickCommands.pinToBar")}</span>
                      </label>
                    </div>
                  </div>
                </div>
                {tags.length > 0 && (
                  <div className="terminal-qc-field">
                    <span>{t("terminal.quickCommands.tagScopeLabel")}</span>
                    <div className="terminal-qc-choices">
                      {tags.map((tag) => {
                        const active = draftTagIds.includes(tag.id);
                        return (
                          <button
                            key={tag.id}
                            type="button"
                            className="terminal-inline-ai-chip"
                            aria-pressed={active}
                            onClick={() => setDraftTagIds((prev) => (
                              active ? prev.filter((id) => id !== tag.id) : [...prev, tag.id]
                            ))}
                          >
                            {tag.name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                <div className="terminal-dialog-actions">
                  {editingId && (
                    <Button type="button" size="small" variant="ghost" onClick={resetEditor}>
                      {t("ops.cancel")}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="small"
                    variant="primary"
                    disabled={!draftName.trim() || !draftCommand.trim()}
                    onClick={handleSaveDraft}
                  >
                    {t("ops.save")}
                  </Button>
                </div>
              </div>

              <div className="terminal-dialog-actions">
                <Button type="button" variant="ghost" data-modal-focus onClick={() => setManageOpen(false)}>
                  {t("terminal.findClose")}
                </Button>
              </div>
            </div>
          </div>
        </ModalSurface>
      )}
    </>
  );
}
