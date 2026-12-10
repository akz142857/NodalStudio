import { createContext } from "react";

// Retained workspaces keep their effects and state. Overlays and global shortcuts follow visibility.
export const WorkspaceVisibleContext = createContext(true);
