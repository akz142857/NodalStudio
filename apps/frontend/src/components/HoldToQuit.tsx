import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";

export const QUIT_HOLD_MS = 900;

export function HoldToQuit({ confirm, onQuit }: { confirm: boolean; onQuit: () => Promise<void> }) {
  const { t } = useI18n();
  const [hint, setHint] = useState<"hold" | "release" | "failed">();
  const [hintHost, setHintHost] = useState<Element | null>(null);

  useEffect(() => {
    let held: { code: string; started: number } | undefined;
    let deadline: number | undefined;
    let dismissHint: number | undefined;
    let quitting = false;
    const clearHold = () => {
      held = undefined;
      window.clearTimeout(deadline);
    };
    const cancel = () => {
      clearHold();
      window.clearTimeout(dismissHint);
      setHint(undefined);
    };
    const quit = () => {
      clearHold();
      window.clearTimeout(dismissHint);
      setHint(undefined);
      if (quitting) return;
      quitting = true;
      void onQuit().catch(() => {
        quitting = false;
        setHint("failed");
        dismissHint = window.setTimeout(() => setHint(undefined), 1600);
      });
    };
    const isQ = (event: KeyboardEvent) => held?.code ? event.code === held.code : event.key.toLowerCase() === "q";
    const consume = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const showShortPressHint = () => {
      clearHold();
      setHint("hold");
      dismissHint = window.setTimeout(() => setHint(undefined), 1000);
    };
    const keydown = (event: KeyboardEvent) => {
      if (held && event.repeat && isQ(event)) { consume(event); return; }
      const chord = isQ(event) && event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey;
      if (!chord || event.isComposing || event.keyCode === 229) {
        if (held) cancel();
        return;
      }
      consume(event);
      if (event.repeat || quitting || held) return;
      setHintHost(document.activeElement?.closest("dialog[open]") ?? null);
      if (!confirm) { quit(); return; }
      window.clearTimeout(dismissHint);
      held = { code: event.code, started: event.timeStamp };
      setHint("hold");
      deadline = window.setTimeout(() => setHint("release"), QUIT_HOLD_MS);
    };
    const keyup = (event: KeyboardEvent) => {
      if (!held) return;
      const elapsed = event.timeStamp - held.started;
      if (isQ(event)) {
        consume(event);
        if (elapsed >= QUIT_HOLD_MS) { quit(); return; }
        showShortPressHint();
      } else if (event.key === "Meta" && !event.metaKey && elapsed < QUIT_HOLD_MS) {
        showShortPressHint();
      }
    };
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("blur", cancel);
    window.addEventListener("pointerdown", cancel, true);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("keyup", keyup, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("visibilitychange", cancel);
      window.clearTimeout(deadline);
      window.clearTimeout(dismissHint);
    };
  }, [confirm, onQuit]);

  return hint ? createPortal(<div className="hold-to-quit" role="status">
    {t(hint === "hold" ? "navigation.holdToQuit" : hint === "release" ? "navigation.releaseToQuit" : "navigation.quitFailed")}
  </div>, hintHost?.isConnected ? hintHost : document.body) : null;
}
