// Browser fixture. Only the terminal transport and host catalog are test doubles.
import { Terminal } from "@xterm/xterm";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TerminalWorkspace } from "./components/terminal/TerminalWorkspace";
import { I18nProvider, useI18n } from "./i18n";
import "./styles.css";

// Benchmark only. Replay the parsed OSC payload through the application's
// registered handler without timing xterm's asynchronous byte parser or IPC.
if (window.measureProgress) {
  const open = Terminal.prototype.open;
  Terminal.prototype.open = function (...args) {
    open.apply(this, args);
    const parser = this.parser;
    const register = parser.registerOscHandler.bind(parser);
    parser.registerOscHandler = (code, handler) => {
      if (code === 9) window.progressFrame ??= handler;
      return register(code, handler);
    };
  };
}

const host = {
  id: "fixture", name: "Loopback", host: "fixture", port: 22, username: "fixture",
  auth: "agent", tagIds: [], pinned: false, autoConnectTunnels: false, autoReconnect: false,
  notifyOnStatusChange: false, tunnels: [],
};
const ops = {
  getCatalog: async () => ({ hosts: [host], tags: [], runtimes: [] }),
  getHost: async () => host,
  onTunnelStatus: async () => () => {},
  getTunnelStatuses: async () => [],
};
const events = new Map();
window.feed = (id, bytes) => events.get(id)({ kind: "data", bytes: Uint8Array.from(bytes) });
const api = {
  listProfiles: async () => [{ id: "sh", label: "sh", path: "/bin/sh", args: [], isDefault: true }],
  spawn: async (input, callback) => {
    const remote = Boolean(input.sshHostId);
    const sessionId = await window.startPty(remote);
    events.set(sessionId, callback);
    return { sessionId, shellName: remote ? host.name : "sh", sessionKind: remote ? "ssh" : "local",
      initialCwd: remote ? "" : "/tmp", sshChannelAvailable: false };
  },
  write: (id, data) => window.writePty(id, Array.from(typeof data === "string" ? new TextEncoder().encode(data) : data)),
  kill: (id) => window.endPty(id),
  resize: (id, cols, rows) => window.resizePty(id, cols, rows),
  ack: async () => {},
  getCwd: async () => "/tmp",
  reportCwd: async (_, path) => path,
  openUrl: async () => {},
};
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
function View() {
  const lang = useI18n("en");
  return <QueryClientProvider client={client}><I18nProvider value={lang}>
    <TerminalWorkspace api={api} opsApi={ops} opsMode="full" visible detailsOpen detailsId="details" />
  </I18nProvider></QueryClientProvider>;
}
createRoot(document.getElementById("root")).render(<View />);
