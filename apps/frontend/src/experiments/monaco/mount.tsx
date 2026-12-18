import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MonacoLab } from "./MonacoLab";

/** Renders the isolated Monaco lab in place of the app; returns the teardown. */
export function mountMonacoLab(root: HTMLElement): () => void {
  const reactRoot = createRoot(root);
  reactRoot.render(
    <StrictMode>
      <MonacoLab />
    </StrictMode>,
  );
  return () => reactRoot.unmount();
}
