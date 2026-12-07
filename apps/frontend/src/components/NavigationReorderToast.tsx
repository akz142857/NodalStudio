import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { navigationReorderFeedbackEvent, type NavigationReorderFeedback } from "./use-navigation-reorder";

export function NavigationReorderToast() {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<NavigationReorderFeedback | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    const show = (event: Event) => setFeedback((event as CustomEvent<NavigationReorderFeedback>).detail);
    window.addEventListener(navigationReorderFeedbackEvent, show);
    return () => window.removeEventListener(navigationReorderFeedbackEvent, show);
  }, []);

  useEffect(() => {
    if (!feedback || hovered || focused) return;
    const timer = window.setTimeout(() => setFeedback(null), 8000);
    return () => window.clearTimeout(timer);
  }, [feedback, hovered, focused]);

  const summary = feedback?.kind === "moved"
    ? t("navigation.reorderMoved", { name: feedback.label, position: feedback.position, count: feedback.count })
    : feedback?.kind === "stashed"
      ? t("navigation.stashMoved", { name: feedback.label })
      : feedback?.kind === "restored"
        ? t("navigation.stashRestored", { name: feedback.label })
        : feedback ? t("navigation.reorderUndone") : "";
  const hasUndo = feedback && feedback.kind !== "undone";
  return <>
    <span aria-live="polite" aria-atomic="true" className="visually-hidden">{summary}</span>
    {feedback && <div className="navigation-reorder-feedback operation-feedback" role="group" aria-label={t("navigation.reorderTitle")}
      onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
      <span aria-hidden="true">{summary}</span>
      {hasUndo && <button type="button" onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onClick={() => {
        setFocused(false);
        if (!feedback.undo()) { setHovered(false); setFeedback(null); }
      }}>{t("navigation.reorderUndo")}</button>}
    </div>}
  </>;
}
