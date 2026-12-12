// Keep the contents mounted through the slide. Hidden and reduced-motion drawers close immediately.
export function finishDrawerClose(drawer: HTMLElement | null, onClosed: () => void) {
  const transitions = drawer?.getAnimations?.() ?? [];
  if (!transitions.length) {
    onClosed();
    return;
  }
  let cancelled = false;
  void Promise.allSettled(transitions.map(animation => animation.finished)).then(() => {
    if (!cancelled) onClosed();
  });
  return () => { cancelled = true; };
}
