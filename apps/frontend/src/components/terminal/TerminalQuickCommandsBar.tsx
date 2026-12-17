import { DialogGrip } from "../../design-system/DialogGrip";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { OpsTag } from "../../platform/ops";
import type { TerminalCommandRiskAssessment } from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";
import { TerminalQuickCommandManager } from "./TerminalQuickCommandManager";
import {
  expandQuickCommand,
  isQuickCommandAvailable,
  type QuickCommand,
  type QuickCommandContext,
} from "./terminal-quick-commands";

export interface TerminalQuickCommandsBarProps {
  commands: QuickCommand[];
  context: QuickCommandContext;
  tags: OpsTag[];
  onExecute: (command: string, sendEnter: boolean, hasSecrets?: boolean) => void;
  onSaveCommands: (next: QuickCommand[]) => boolean;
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
  const manageTrigger = useRef<HTMLButtonElement | null>(null);

  // Switching between the list, editor and confirmations replaces the native dialog.
  // Return to the original trigger after the final dialog has left the top layer.
  useLayoutEffect(() => {
    if (!manageOpen) {
      manageTrigger.current?.focus({ preventScroll: true });
      manageTrigger.current = null;
    }
  }, [manageOpen]);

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

  const activeCategory = categories.includes(selectedCategory) ? selectedCategory : "__all__";
  const visibleChips = useMemo(() => availableCommands.filter(command =>
    activeCategory === "__all__" ? command.pinned !== false : command.category.trim() === activeCategory,
  ), [availableCommands, activeCategory]);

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

  const expandedRun = runningCmd ? expandQuickCommand(runningCmd, paramValues, context) : null;

  return (
    <>
      <div className="terminal-quick-bar" role="toolbar" aria-label={t("terminal.quickCommands.title")}>
        <select
          className="terminal-quick-bar-select"
          aria-label={t("terminal.quickCommands.categoryFilter")}
          value={activeCategory}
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
          onClick={event => {
            manageTrigger.current = event.currentTarget;
            setManageOpen(true);
          }}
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
              <DialogGrip windowKey="quick-run" />
            </div>
          </div>
        </ModalSurface>
      )}

      {manageOpen && (
        <TerminalQuickCommandManager
          commands={commands}
          tags={tags}
          onSaveCommands={onSaveCommands}
          onClose={() => setManageOpen(false)}
        />
      )}
    </>
  );
}
