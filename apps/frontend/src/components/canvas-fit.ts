/** React Flow expects unzoomed CSS pixels. Reserve room for the dock on
 * whichever edge it was dragged to, leaving space for the graph itself. */
export function canvasFitPadding(workspace: HTMLElement | null) {
  const surface = workspace?.querySelector<HTMLElement>(".schema-canvas-surface");
  if (!surface?.clientHeight) return 0.12;
  const bounds = surface.getBoundingClientRect();
  if (!bounds.height) return 0.12;
  const ratio = surface.clientHeight / bounds.height;
  let top = 0;
  let bottom = 0;
  for (const control of surface.querySelectorAll(".canvas-command-bar, .canvas-command-restore, .diagram-export-actions > div:first-child")) {
    const rect = control.getBoundingClientRect();
    if (!rect.height) continue;
    const above = rect.bottom - bounds.top;
    const below = bounds.bottom - rect.top;
    if (above < below) top = Math.max(top, above);
    else bottom = Math.max(bottom, below);
  }
  const padding = (distance: number, gap: number) => distance
    ? `${Math.ceil(Math.min(surface.clientHeight * 0.35, distance * ratio + gap))}px` as const : 0.12;
  return { top: padding(top, 12), left: 0.12, right: 0.12, bottom: padding(bottom, 32) };
}

export function canvasDuration(duration: number) {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? 0 : duration;
}
