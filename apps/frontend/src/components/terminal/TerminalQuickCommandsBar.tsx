import { DialogGrip } from "../../design-system/DialogGrip";
import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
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
import type { QuickCommandDelivery } from "./quick-command-delivery";

type Runner = {
  cmd: QuickCommand;
  delivery: QuickCommandDelivery;
  values: Record<string, string>;
  context: QuickCommandContext;
  risk?: TerminalCommandRiskAssessment;
  error?: string;
};

export interface TerminalQuickCommandsBarProps {
  commands: QuickCommand[];
  context: QuickCommandContext;
  tags: OpsTag[];
  prepare: (cmd: QuickCommand) => QuickCommandDelivery;
  launcher?: Ref<(cmd: QuickCommand) => void>;
  showBar?: boolean;
  onSaveCommands: (next: QuickCommand[]) => boolean;
}

export function TerminalQuickCommandsBar({
  commands,
  context,
  tags,
  prepare, launcher, showBar = true,
  onSaveCommands,
}: TerminalQuickCommandsBarProps) {
  const { t } = useI18n();
  const [selectedCategory, setSelectedCategory] = useState<string>("__all__");
  const [runner, setRunner] = useState<Runner>();
  const [checking, setChecking] = useState(false);
  const request = useRef(0);
  useLayoutEffect(() => () => { request.current++; }, []);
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

  const closeRunner = () => {
    request.current++;
    setChecking(false);
    setRunner(undefined);
  };

  const submit = async (run: Runner, execute: boolean) => {
    const expanded = expandQuickCommand(run.cmd, run.values, run.context);
    const id = ++request.current;
    if (execute && !run.risk) {
      setChecking(true);
      try {
        const risk = await run.delivery.classify(expanded);
        if (id !== request.current) return;
        if (risk.level === "highRisk" || risk.requiresExplicitConfirmation === true) {
          setRunner({ ...run, risk, error: undefined });
          return;
        }
        if ((risk.level !== "standardWrite" && risk.level !== "readOnly") || risk.requiresExplicitConfirmation !== false) {
          throw new Error("Unknown command risk");
        }
      } catch {
        if (id === request.current) setRunner({ ...run, error: t("terminal.quickCommands.checkFailed") });
        return;
      } finally {
        if (id === request.current) setChecking(false);
      }
    }
    const error = run.delivery.send(expanded, execute);
    if (error) {
      setRunner({ ...run, risk: undefined, error: t(`terminal.quickCommands.${error}`) });
    } else {
      closeRunner();
    }
  };

  const openRunner = (cmd: QuickCommand, insertOnly = false) => {
    closeRunner();
    const values = Object.fromEntries(cmd.parameters.map((param) => [param.name, param.defaultValue ?? ""]));
    const run = { cmd, values, context, delivery: prepare(cmd) };
    if (insertOnly && !expandQuickCommand(cmd, values, context).missingParams.length) {
      void submit(run, false);
    } else if (cmd.parameters.length || cmd.confirmAlways) {
      setRunner(run);
    } else {
      void submit(run, cmd.sendEnter);
    }
  };
  useImperativeHandle(launcher, () => openRunner);
  const changeValue = (name: string, value: string) => {
    if (!runner) return;
    request.current++;
    setChecking(false);
    setRunner({ ...runner, values: { ...runner.values, [name]: value }, risk: undefined, error: undefined });
  };
  const runningCmd = runner?.cmd;
  const expandedRun = runner && expandQuickCommand(runner.cmd, runner.values, runner.context);
  const runRisk = runner?.risk;

  return (
    <>
      {showBar && <div className="terminal-quick-bar" role="toolbar" aria-label={t("terminal.quickCommands.title")}>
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
              onClick={(event) => openRunner(cmd, event.shiftKey)}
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
      </div>}

      {runner && runningCmd && expandedRun && (
        <ModalSurface
          label={runningCmd.name}
          onDismiss={closeRunner}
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
                            const selected = (runner.values[param.name] ?? param.defaultValue ?? "") === choice;
                            return (
                              <button
                                key={choice}
                                type="button"
                                className="terminal-inline-ai-chip"
                                aria-pressed={selected}
                                onClick={() => changeValue(param.name, choice)}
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
                          value={runner.values[param.name] ?? ""}
                          onChange={(event) => {
                            const nextVal = event.target.value;
                            changeValue(param.name, nextVal);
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

              {runner.error && <div role="alert" className="terminal-risk-callout">{runner.error}</div>}
              {runRisk && (
                <div className="terminal-risk-callout" role="alert">
                  <strong>{t("terminal.risk.highRiskTitle")}</strong>
                  {runRisk.reasons?.length > 0 && <p>{runRisk.reasons[0]}</p>}
                </div>
              )}

              <div className="terminal-dialog-actions">
                <Button type="button" variant="ghost" onClick={closeRunner}>
                  {t("ops.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={expandedRun.missingParams.length > 0}
                  onClick={() => void submit(runner, false)}
                >
                  {t("terminal.quickCommands.insertOnly")}
                </Button>
                <Button
                  type="button"
                  variant={runRisk ? "danger" : "primary"}
                  busy={checking}
                  disabled={expandedRun.missingParams.length > 0}
                  onClick={() => void submit(runner, true)}
                >
                  {t(runRisk ? "terminal.quickCommands.confirmRun" : "terminal.quickCommands.run")}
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
