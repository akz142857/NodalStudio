import { useEffect, useEffectEvent, useState } from "react";
import { shortcutDigit } from "./command-shortcuts";
import { hasActiveKeyboardComposition } from "./keyboard-composition";

type Scope = "workspace" | "terminal";

function focusScope(target: Element | null, terminalVisible: boolean): Scope {
  if (!terminalVisible || !target?.closest(".terminal-workspace:not([hidden])")) return "workspace";
  if (target.closest(".terminal-xterm-host, .terminal-tabbar")) return "terminal";
  if (target.closest("input, textarea, select, [contenteditable=true]")) return "workspace";
  return target.closest(".terminal-tab-panel:not([hidden])") ? "terminal" : "workspace";
}

interface NumberShortcuts {
  enabled: boolean;
  apple: boolean;
  terminalVisible: boolean;
  switchWorkspace: (index: number) => void;
  selectTerminalTab: (index: number, lastIfFewer: boolean) => void;
}

// Capture Mac terminal chords before xterm. Outside the terminal, keep the
// ordinary workspace bindings in the app's bubbling shortcut handler.
export function useNumberShortcuts({ enabled, apple, terminalVisible, switchWorkspace, selectTerminalTab }: NumberShortcuts) {
  const [badges, setBadges] = useState<Scope>();
  const currentScope = useEffectEvent((target: Element | null) => focusScope(target, apple && terminalVisible));
  const dispatch = useEffectEvent((event: KeyboardEvent, digit: number, scope: Scope): Scope | undefined => {
    if (!apple || !event.metaKey || event.shiftKey || (event.ctrlKey && event.altKey)
      || event.getModifierState?.("AltGraph")) return undefined;
    const forcedWorkspace = event.ctrlKey;
    if (!forcedWorkspace && !terminalVisible) return undefined;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return undefined;
    if (!forcedWorkspace && (event.altKey || scope === "terminal")) {
      selectTerminalTab(digit - 1, event.altKey && digit === 9);
      return "terminal";
    }
    switchWorkspace(digit - 1);
    return "workspace";
  });

  useEffect(() => {
    if (!enabled) return;
    const modifier = apple ? "Meta" : "Control";
    let timer: number | undefined;
    let held: Scope | undefined;
    const hide = () => {
      window.clearTimeout(timer);
      timer = undefined;
      setBadges(undefined);
    };
    const release = () => {
      held = undefined;
      hide();
    };
    const keyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : document.activeElement;
      const primary = apple ? event.metaKey : event.ctrlKey;
      if (!primary && event.key !== modifier) {
        if (held) release();
        return;
      }
      if (event.defaultPrevented || event.isComposing || hasActiveKeyboardComposition(target)
        || (event.keyCode === 229 && !target?.closest(".xterm"))
        || target?.closest(".global-note-panel, .terminal-tab-rename-input")
        || document.querySelector("dialog[open], [aria-modal=true]")) {
        release();
        return;
      }
      const otherPrimary = apple ? event.ctrlKey : event.metaKey;
      if (event.key === modifier) {
        if (!event.repeat) {
          if (!event.altKey && !event.shiftKey && !otherPrimary) {
            // Keep the same scope even when switching modes moves focus to xterm.
            held ??= currentScope(target);
            if (timer === undefined) {
              timer = window.setTimeout(() => {
                timer = undefined;
                setBadges(held);
              }, 120);
            }
          } else {
            hide();
          }
        }
        return;
      }
      const digit = shortcutDigit(event);
      if (!digit || event.altKey || event.shiftKey || otherPrimary) hide();
      if (digit) {
        const routed = dispatch(event, digit, held ?? currentScope(target));
        if (routed === "workspace" && event.ctrlKey && held !== undefined) held = "workspace";
      }
    };
    const keyUp = (event: KeyboardEvent) => {
      if (held && (event.key === modifier || !(apple ? event.metaKey : event.ctrlKey))) release();
    };
    const visibility = () => { if (document.visibilityState !== "visible") release(); };
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", release);
    document.addEventListener("compositionstart", release, true);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      release();
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("blur", release);
      document.removeEventListener("compositionstart", release, true);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [apple, enabled]);

  return enabled ? badges : undefined;
}
