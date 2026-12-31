import type { TerminalPlatform } from "../../platform/terminal";
import { stripTerminalControlChars } from "../agents/renderer";
import type { TerminalStore } from "./terminal-store";
import type { TerminalSyncGroupsStore } from "./terminal-sync-groups";
import type { TerminalPaneController } from "./terminal-types";
import { isQuickCommandAvailable, type ExpandedQuickCommand, type QuickCommand, type QuickCommandContext } from "./terminal-quick-commands";

export type QuickCommandError = "changed" | "busy" | "multiline" | "invalid";

export function prepareQuickCommand(
  command: QuickCommand,
  sourceId: string,
  store: TerminalStore,
  syncStore: TerminalSyncGroupsStore,
  controllers: Map<string, TerminalPaneController>,
  contextFor: (paneId: string) => QuickCommandContext,
  productionHosts: ReadonlySet<string>,
  api: TerminalPlatform,
  stopUnsafeBroadcast: (paneId: string) => void,
) {
  const sync = syncStore.getState();
  const group = sync.groups.find((item) => item.memberPaneIds.includes(sourceId));
  const targets = [sourceId, ...sync.getBroadcastTargets(sourceId)].map((id) => {
    const pane = store.getState().panes[id];
    const controller = controllers.get(id);
    return {
      id, controller, sessionId: pane?.sessionId, revision: controller?.inputRevision?.(), cwd: pane?.cwd,
      remote: Boolean(pane?.sshHostId || pane?.sessionKind === "ssh"),
      production: Boolean(pane?.sshHostId && productionHosts.has(pane.sshHostId)),
    };
  });
  const recipients = (expanded: ExpandedQuickCommand) => expanded.hasSecrets ? targets.slice(0, 1) : targets;
  const sameGroup = () => syncStore.getState().groups.find((item) => item.memberPaneIds.includes(sourceId)) === group;
  const current = (target: typeof targets[number]) => {
    const pane = store.getState().panes[target.id];
    return target.sessionId && pane?.status === "running" && pane.sessionId === target.sessionId
      && target.controller && controllers.get(target.id) === target.controller
      && target.controller.inputRevision?.() === target.revision && pane.cwd === target.cwd
      && isQuickCommandAvailable(command, contextFor(target.id));
  };

  return {
    async classify(expanded: ExpandedQuickCommand) {
      if (!api.classifyCommand) throw new Error("Command risk assessment unavailable");
      const panes = recipients(expanded);
      return api.classifyCommand(expanded.command, panes.some((p) => p.remote), panes.some((p) => p.production));
    },
    send(expanded: ExpandedQuickCommand, execute: boolean): QuickCommandError | undefined {
      const state = store.getState();
      const tab = state.tabs.find((item) => item.id === state.activeTabId);
      const panes = recipients(expanded);
      if (tab?.kind !== "terminal" || tab.activePaneId !== sourceId || !sameGroup() || !panes.every(current)) return "changed";
      const text = expanded.command.replace(/\r\n?/g, "\n");
      if (!text.trim() || expanded.missingParams.length || stripTerminalControlChars(text) !== text) return "invalid";
      if (panes.some(({ controller }) => !controller?.canSendQuickCommand?.(execute))) return "busy";
      // Without bracketed paste, a line break is an immediate Return, even for Insert only.
      const needsBrackets = !execute && /[\n\t]/.test(text);
      if (needsBrackets && panes.some(({ controller }) => !controller?.isBracketedPasteEnabled?.())) return "multiline";
      const data = text.replaceAll("\n", "\r");
      const payload = (controller: TerminalPaneController) => {
        if (execute) return data + "\r";
        return controller.isBracketedPasteEnabled?.() ? "\x1b[200~" + data + "\x1b[201~" : data;
      };
      const source = panes[0].controller;
      if (!source?.writeRawInput?.(payload(source), () => {
        if (!sameGroup() || source.isInputPaused?.()) return;
        const mirrors = panes.slice(1);
        if (mirrors.some(target => !current(target) || !target.controller?.canSendQuickCommand?.(execute)
          || (needsBrackets && !target.controller.isBracketedPasteEnabled?.()))) {
          stopUnsafeBroadcast(sourceId);
          return;
        }
        for (const { controller } of mirrors) {
          if (!controller?.writeRawInput?.(payload(controller), undefined, sameGroup)) {
            if (sameGroup()) stopUnsafeBroadcast(sourceId);
            return;
          }
        }
      })) return "busy";
      // The next edit or Return belongs to the private draft as well.
      if (expanded.hasSecrets && !execute && targets.length > 1) {
        syncStore.getState().setPaneIsolated(sourceId, true);
      }
      source.focus();
    },
  };
}

export type QuickCommandDelivery = ReturnType<typeof prepareQuickCommand>;
