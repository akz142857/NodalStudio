import { createContext, type RefObject } from "react";

// Keep reports outside the scrolling task page, inside the workspace that opened them.
export const PipelineDocumentHost = createContext<RefObject<HTMLElement | null> | null>(null);
