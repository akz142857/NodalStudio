import { useEffect, useRef, type RefObject } from "react";
import type { CardFoil } from "./card-foil";
import { isDocumentVisible, isReducedMotionPreferred } from "./avatar-motion-scheduler";

const REVEAL_MS = 600;
const FOIL_READY_MS = 90;

export function useCardReveal(
  cardRef: RefObject<HTMLDivElement | null>,
  foilHostRef: RefObject<HTMLDivElement | null>,
  { active, reduceMotion, enableFoil }: { active: boolean; reduceMotion: boolean; enableFoil: boolean },
) {
  const played = useRef(false);

  useEffect(() => {
    const card = cardRef.current;
    const host = foilHostRef.current;
    if (!card || !host || !active || played.current) return;
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const contrast = window.matchMedia?.("(forced-colors: active)");
    if (reduceMotion || isReducedMotionPreferred() || contrast?.matches || !isDocumentVisible()) {
      played.current = true;
      return;
    }

    let frame: number | undefined;
    let foil: CardFoil | undefined;
    let finished = false;
    const start = performance.now();

    function settle() {
      if (!card || finished) return;
      finished = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
      foil?.dispose();
      delete card.dataset.foil;
      delete card.dataset.revealing;
      card.style.removeProperty("--portrait-card-lift");
      card.style.removeProperty("--portrait-card-tilt");
      card.style.removeProperty("--portrait-card-sweep");
      card.style.removeProperty("--portrait-card-light");
    }

    function paint(now: number) {
      if (!card || finished) return;
      played.current = true;
      const progress = Math.min(1, Math.max(0, (now - start) / REVEAL_MS));
      if (progress === 1) { settle(); return; }

      const shine = Math.max(0, (progress - 0.16) / 0.84);
      const intensity = Math.sin(Math.PI * shine);
      const tilt = Math.sin(2 * Math.PI * progress) * 8;
      const sweep = 2 * shine - 1;
      card.dataset.revealing = "true";
      card.style.setProperty("--portrait-card-lift", `${6 * (1 - progress) ** 3}px`);
      card.style.setProperty("--portrait-card-tilt", `${tilt}deg`);
      card.style.setProperty("--portrait-card-sweep", `${69 * sweep}%`);
      card.style.setProperty("--portrait-card-light", String(0.52 * intensity));
      try { foil?.draw(tilt, sweep, intensity); }
      catch { settle(); return; }
      frame = requestAnimationFrame(paint);
    }

    const cancelWhenHidden = () => { if (!isDocumentVisible()) settle(); };
    const cancelWhenReduced = (event: MediaQueryListEvent) => { if (event.matches) settle(); };
    document.addEventListener("visibilitychange", cancelWhenHidden);
    motion?.addEventListener("change", cancelWhenReduced);
    contrast?.addEventListener("change", cancelWhenReduced);
    frame = requestAnimationFrame(paint);

    if (enableFoil && host.clientWidth >= 140 && typeof WebGL2RenderingContext !== "undefined") {
      // Pick a renderer during the shared arrival motion, before the highlight sweeps in.
      const canActivate = () => !finished && performance.now() - start < FOIL_READY_MS;
      void import("./card-foil").then(({ createCardFoil }) => {
        if (!canActivate()) return;
        const candidate = createCardFoil(host, settle);
        if (!candidate) return;
        if (!canActivate()) { candidate.dispose(); return; }
        foil = candidate;
        card.dataset.foil = "true";
      }).catch(() => { /* The CSS animation is already running. */ });
    }

    return () => {
      settle();
      document.removeEventListener("visibilitychange", cancelWhenHidden);
      motion?.removeEventListener("change", cancelWhenReduced);
      contrast?.removeEventListener("change", cancelWhenReduced);
    };
  }, [active, cardRef, enableFoil, foilHostRef, reduceMotion]);
}
