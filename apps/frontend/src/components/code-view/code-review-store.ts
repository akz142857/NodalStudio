import { workspaceStorage } from "../../platform/workspace-storage";
import { syncWorkspaceRecordInBackground } from "../../platform/workspace-records";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import { readPanelWidth, WORKSPACE_DETAIL_WIDTH, writePanelWidth } from "../../design-system/workspace-layout";

export type ReviewDock = "checks" | "note" | "languages" | "debug";

export const codeReviewSidebarMinWidth = 280;
export const codeReviewSidebarMaxWidth = 420;
const layoutKey = "nodalstudio:code:layout";

const wordWrapKey = "nodalstudio:code-review:word-wrap";

export function readFileViewPreference(key: string, fallback: boolean) {
  try {
    const value = workspaceStorage.getItem(key);
    return value === "true" || (value !== "false" && fallback);
  } catch { return fallback; }
}

export function writeFileViewPreference(recordKey: string, enabled: boolean) {
  const value = String(enabled);
  try {
    workspaceStorage.setItem(recordKey, value);
    syncWorkspaceRecordInBackground({
      entityType: "user_preference", scopeKey: "global", recordKey, payloadJson: JSON.stringify({ value }),
    });
  } catch { /* The current workspace can still use the setting. */ }
}

export interface CodeReviewLayoutState {
  wordWrap: boolean;
  toggleWordWrap: () => void;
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
    wordWrap: readFileViewPreference(wordWrapKey, false),
    toggleWordWrap: () => {
      const wordWrap = !get().wordWrap;
      writeFileViewPreference(wordWrapKey, wordWrap);
      set({ wordWrap });
    },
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
