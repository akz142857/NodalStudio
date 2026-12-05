import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AppSettings, NodalStudioPlatform, RuntimeInfo, UpgradeCelebration } from "../../platform";
import { ILLUSTRATED_AVATAR_PORTRAIT_IDS } from "../agents/avatar/avatar-registry";

const modalSelector = 'dialog[open], :not(dialog)[aria-modal="true"]';

export function isQuietHours(settings: AppSettings["notifications"]) {
  if (!settings.quietHoursEnabled) return false;
  const current = new Date().toTimeString().slice(0, 5);
  return settings.quietHoursStart <= settings.quietHoursEnd
    ? current >= settings.quietHoursStart && current < settings.quietHoursEnd
    : current >= settings.quietHoursStart || current < settings.quietHoursEnd;
}

export function useUpgradeCelebration(
  platform: NodalStudioPlatform,
  runtime: RuntimeInfo | undefined,
  workspaceReady: boolean,
  notifications: AppSettings["notifications"],
) {
  const { data: pending } = useQuery({
    queryKey: ["upgrade-celebration", runtime?.distribution, runtime?.version],
    queryFn: () => platform.prepareUpgradeCelebration(ILLUSTRATED_AVATAR_PORTRAIT_IDS),
    enabled: runtime?.kind === "desktop",
    networkMode: "always",
    retry: 1,
    staleTime: Infinity,
  });
  const [visible, setVisible] = useState<UpgradeCelebration | null>();
  const [dismissed, setDismissed] = useState(false);
  const claim = useRef<{ pending: UpgradeCelebration; result: Promise<boolean> } | undefined>(undefined);

  useEffect(() => {
    if (!pending || !workspaceReady || visible !== undefined || runtime?.kind !== "desktop") return;
    let active = true;
    let awaitingResult = false;
    const canPresent = () =>
      document.visibilityState === "visible" && document.hasFocus() && !isQuietHours(notifications)
      && !Array.from(document.querySelectorAll(modalSelector)).some((dialog) => !dialog.closest('[hidden], [inert], [aria-hidden="true"]'));

    const present = () => {
      if (awaitingResult || !canPresent()) return;
      if (claim.current?.pending !== pending) {
        claim.current = { pending, result: platform.claimUpgradeCelebration(pending) };
      }
      const current = claim.current;
      awaitingResult = true;
      void current.result.then((accepted) => {
        if (active && (!accepted || canPresent())) setVisible(accepted ? pending : null);
      }, () => {
        if (claim.current === current) claim.current = undefined;
      }).finally(() => { awaitingResult = false; });
    };

    const observer = new MutationObserver(present);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open", "hidden", "inert", "aria-hidden", "aria-modal"],
    });
    window.addEventListener("focus", present);
    document.addEventListener("visibilitychange", present);
    // Quiet hours can end while the foreground window is idle.
    const timer = window.setInterval(present, 30_000);
    present();
    return () => {
      active = false;
      observer.disconnect();
      window.removeEventListener("focus", present);
      document.removeEventListener("visibilitychange", present);
      window.clearInterval(timer);
    };
  }, [notifications, pending, platform, runtime?.kind, visible, workspaceReady]);

  return {
    celebration: dismissed ? undefined : visible ?? undefined,
    dismiss: () => setDismissed(true),
  };
}
