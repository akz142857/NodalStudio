import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { snapshotLegacyAgentSessions } from "./platform/local-agent-sessions";
import "./styles.css";
import "./components/inspector.css";

// Suppress WebView commands (including Reload), but let application context
// menus receive the event through React.
document.addEventListener("contextmenu", (event) => { event.preventDefault(); }, true);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 30_000,
    },
  },
});

const root = document.getElementById("root");

// Project opening retries transient IPC failures using this original startup snapshot.
void snapshotLegacyAgentSessions().catch(() => {});

if (!root) {
  throw new Error("Missing #root element");
}

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);

