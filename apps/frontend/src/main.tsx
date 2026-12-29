import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { isMonacoLabRequested, startMonacoLabIfRequested } from "./experiments/monaco/lab-gate";
import { snapshotLegacyAgentSessions } from "./platform/local-agent-sessions";
import { initializeWorkspaceStorage } from "./platform/workspace-records";
import { installTextInputDefaults } from "./platform/text-input";
import "./styles.css";
import "./components/inspector.css";

// Suppress WebView commands (including Reload), but let application context
// menus receive the event through React.
document.addEventListener("contextmenu", (event) => { event.preventDefault(); }, true);
installTextInputDefaults();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 30_000,
    },
  },
});

const root = document.getElementById("root");

if (!root) {
  throw new Error("Missing #root element");
}

const monacoLabFlag = import.meta.env.VITE_MONACO_LAB as string | undefined;
// The URL query only opens the lab in dev builds, so the shipped web viewer and desktop app ignore it.
const monacoLabSearch = import.meta.env.DEV ? window.location.search : "";

if (isMonacoLabRequested(monacoLabSearch, monacoLabFlag)) {
  // M1 Monaco prototype: isolated, in-memory only. Monaco is fetched solely here.
  startMonacoLabIfRequested(root, monacoLabSearch, monacoLabFlag).catch((error: unknown) => {
    root.textContent = `Monaco lab failed to load: ${error instanceof Error ? error.message : String(error)}`;
  });
} else {
  // Verify the SQLite generation before any workspace cache is read.
  void initializeWorkspaceStorage().then(() => {
    // Project opening retries transient IPC failures using this original startup snapshot.
    void snapshotLegacyAgentSessions().catch(() => {});

    createRoot(root).render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </StrictMode>,
    );
  });
}
