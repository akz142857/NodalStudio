import { useEffect, useEffectEvent } from "react";
import { useI18n } from "../../i18n";
import { protectClose } from "../../platform/docs";
import { useUpdateBlocker } from "../../platform/update-guard";
import { useCodeWorkGuard } from "./code-project-change";
import { flushCodeRecovery } from "./code-recovery";

// Cover project changes, Cmd-Q, updater restart and native window close together.
// Only file edits are written by flushCodeRecovery. Review text stays in memory.
export function useCodeExitGuard(pending: boolean, onCloseRequest: () => void) {
  const { t } = useI18n();
  useCodeWorkGuard(pending);
  useUpdateBlocker(t("codeReview.edit.pending"), pending);
  const warn = useEffectEvent(onCloseRequest);
  useEffect(() => {
    if (!pending) return;
    const stop = protectClose(() => {
      flushCodeRecovery();
      window.dispatchEvent(new Event("nodalstudio:code-pending"));
      warn();
    });
    const guard = (event: BeforeUnloadEvent) => {
      flushCodeRecovery();
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", guard);
    return () => {
      stop?.();
      window.removeEventListener("beforeunload", guard);
    };
  }, [pending]);
}
