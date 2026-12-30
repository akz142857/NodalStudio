import { useEffect, useEffectEvent, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { isKeyboardComposing } from "./keyboard-composition";

export const QUIT_CONFIRM_MS = 1000;

export function ConfirmQuitShortcut({ confirm, onQuit, onNativeQuit }: {
  confirm: boolean;
  onQuit: () => Promise<void | string>;
  onNativeQuit?: (callback: () => void) => Promise<() => void>;
}) {
  const { t } = useI18n();
  const [hint, setHint] = useState<string>();
  const [hintHost, setHintHost] = useState<Element | null>(null);
  const requestQuit = useEffectEvent(onQuit);

  useEffect(() => {
    let pressedCode: string | undefined;
    let confirmUntil: number | undefined;
    let dismissHint: number | undefined;
    let confirmed = false;
    let quitting = false;
    let disposed = false;
    const clearPrompt = () => {
      window.clearTimeout(dismissHint);
      confirmUntil = undefined;
      setHint(undefined);
    };
    const cancel = () => {
      pressedCode = undefined;
      confirmed = false;
      clearPrompt();
    };
    const showQuitFailure = (message: string) => {
      if (disposed) return;
      quitting = false;
      window.clearTimeout(dismissHint);
      setHint(message);
      dismissHint = window.setTimeout(clearPrompt, 1600);
    };
    const quit = () => {
      if (disposed) return;
      cancel();
      if (quitting) return;
      quitting = true;
      void requestQuit().then((message) => {
        if (message) showQuitFailure(message);
      }).catch(() => showQuitFailure(t("navigation.quitFailed")));
    };
    const isQ = (event: KeyboardEvent) => event.key.toLowerCase() === "q";
    const isPressedQ = (event: KeyboardEvent) => pressedCode !== undefined &&
      (pressedCode ? event.code === pressedCode : isQ(event));
    const consume = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const keydown = (event: KeyboardEvent) => {
      if (isKeyboardComposing(event)) { cancel(); return; }
      if (event.repeat && isPressedQ(event)) { consume(event); return; }
      const chord = isQ(event) && event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey;
      if (!chord) {
        if (event.key !== "Meta" && (confirmUntil !== undefined || confirmed)) cancel();
        return;
      }
      consume(event);
      if (event.repeat || quitting || confirmed) return;
      setHintHost(document.activeElement?.closest("dialog[open]") ?? null);
      if (!confirm) { quit(); return; }

      // WebKit can omit the first keyup while Command stays down. A fresh keydown still counts.
      pressedCode = event.code;
      if (confirmUntil !== undefined && event.timeStamp < confirmUntil) {
        clearPrompt();
        confirmed = true;
        return;
      }
      window.clearTimeout(dismissHint);
      confirmUntil = event.timeStamp + QUIT_CONFIRM_MS;
      setHint(t("navigation.pressQuitAgain"));
      dismissHint = window.setTimeout(clearPrompt, QUIT_CONFIRM_MS);
    };
    const keypress = (event: KeyboardEvent) => {
      if (isKeyboardComposing(event)) { cancel(); return; }
      if (pressedCode !== undefined && event.metaKey && isQ(event)) consume(event);
    };
    const keyup = (event: KeyboardEvent) => {
      if (isKeyboardComposing(event)) { cancel(); return; }
      const releasedQ = isPressedQ(event);
      const releasedCommand = event.key === "Meta" && !event.metaKey;
      if (!releasedQ && !releasedCommand) return;
      if (releasedQ) consume(event);
      pressedCode = undefined;
      // Wait for the chord to be released so repeats cannot reach the next app.
      if (confirmed) quit();
    };
    const native = onNativeQuit?.(() => {
      if (disposed) return;
      setHintHost(document.activeElement?.closest("dialog[open]") ?? null);
      quit();
    });
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keypress", keypress, true);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("blur", cancel);
    window.addEventListener("pointerdown", cancel, true);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      disposed = true;
      void native?.then(unlisten => unlisten()).catch(() => {});
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("keypress", keypress, true);
      window.removeEventListener("keyup", keyup, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("visibilitychange", cancel);
      window.clearTimeout(dismissHint);
    };
  }, [confirm, onNativeQuit, t]);

  return hint ? createPortal(<div className="quit-shortcut-hint" role="status">
    {hint}
  </div>, hintHost?.isConnected ? hintHost : document.body) : null;
}
