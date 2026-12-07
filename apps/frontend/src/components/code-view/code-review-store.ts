import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import { readPanelWidth, WORKSPACE_DETAIL_WIDTH, writePanelWidth } from "../../design-system/workspace-layout";

export type ReviewDock = "checks" | "note" | "languages" | "debug";

export const codeReviewSidebarMinWidth = 280;
export const codeReviewSidebarMaxWidth = 420;
const layoutKey = "nodalstudio:code:layout";

export interface CodeReviewLayoutState {
  sidebarWidth: number;
  outlineWidth: number;
  dockSizes: Record<ReviewDock, number>;
  setSidebarWidth: (width: number) => void;
  setOutlineWidth: (width: number) => void;
  setDockSize: (dock: ReviewDock, height: number) => void;
}

const codeReviewOutlineMinWidth = 132;
const codeReviewOutlineMaxWidth = 480;
const codeReviewDockMinHeight = 144;
const codeReviewDockMaxHeight = 700;

function clampSize(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function createCodeReviewStore() {
  return createStore<CodeReviewLayoutState>((set, get) => ({
    sidebarWidth: readPanelWidth(`${layoutKey}:sidebar`, WORKSPACE_DETAIL_WIDTH, codeReviewSidebarMinWidth, codeReviewSidebarMaxWidth),
    outlineWidth: readPanelWidth(`${layoutKey}:outline`, 280, codeReviewOutlineMinWidth, codeReviewOutlineMaxWidth),
    dockSizes: {
      checks: readPanelWidth(`${layoutKey}:checks`, 300, codeReviewDockMinHeight, codeReviewDockMaxHeight),
      note: readPanelWidth(`${layoutKey}:note`, 270, codeReviewDockMinHeight, codeReviewDockMaxHeight),
      languages: readPanelWidth(`${layoutKey}:languages`, 225, codeReviewDockMinHeight, codeReviewDockMaxHeight),
      debug: readPanelWidth(`${layoutKey}:debug`, 330, codeReviewDockMinHeight, codeReviewDockMaxHeight),
    },
    setSidebarWidth: (width) => {
      const sidebarWidth = clampSize(width, codeReviewSidebarMinWidth, codeReviewSidebarMaxWidth);
      if (get().sidebarWidth === sidebarWidth) return;
      writePanelWidth(`${layoutKey}:sidebar`, sidebarWidth);
      set({ sidebarWidth });
    },
    setOutlineWidth: (width) => {
      const outlineWidth = clampSize(width, codeReviewOutlineMinWidth, codeReviewOutlineMaxWidth);
      if (get().outlineWidth === outlineWidth) return;
      writePanelWidth(`${layoutKey}:outline`, outlineWidth);
      set({ outlineWidth });
    },
    setDockSize: (dock, rawHeight) => {
      const height = clampSize(rawHeight, codeReviewDockMinHeight, codeReviewDockMaxHeight);
      if (get().dockSizes[dock] === height) return;
      writePanelWidth(`${layoutKey}:${dock}`, height);
      set((state) => ({ dockSizes: { ...state.dockSizes, [dock]: height } }));
    },
  }));
}

export type CodeReviewStore = ReturnType<typeof createCodeReviewStore>;

export function useCodeReviewLayout<T>(store: CodeReviewStore, selector: (state: CodeReviewLayoutState) => T): T {
  return useStore(store, selector);
}
