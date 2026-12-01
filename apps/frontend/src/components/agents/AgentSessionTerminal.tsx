import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { parseTerminalError, type TerminalPlatform } from "../../platform/terminal";
import type { AgentNativeTool } from "../code-view/agents/agent-types";
import { readTerminalFontFamily, readTerminalTheme } from "../terminal/terminal-theme";

const TOOL_CLI_COMMAND: Record<Exclude<AgentNativeTool, "antigravity">, string> = {
  codex: "codex",
  claude_code: "claude",
  gemini_cli: "gemini",
  opencode: "opencode",
};

export interface PendingTerminalInject {
  seq: number;
  text: string;
}

export function AgentSessionTerminal({
  terminalApi,
  tool,
  cwd,
  visible,
  colorMode = "light",
  pendingInject,
  onStatusChange,
  onCopyFallback,
}: {
  terminalApi?: TerminalPlatform;
  tool: Exclude<AgentNativeTool, "antigravity">;
  cwd: string;
  visible: boolean;
  colorMode?: "light" | "dark";
  pendingInject?: PendingTerminalInject | null;
  onStatusChange?: (status: "starting" | "running" | "exited" | "error") => void;
  onCopyFallback?: (cmd: string) => void;
}) {
  const { t } = useI18n();
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const lastInjectSeqRef = useRef<number>(0);
  const statusCallbackRef = useRef(onStatusChange);
  useEffect(() => {
    statusCallbackRef.current = onStatusChange;
  }, [onStatusChange]);

  const [restartToken, setRestartToken] = useState(0);
  const [status, setStatus] = useState<"starting" | "running" | "exited" | "error">("starting");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const cliCommand = TOOL_CLI_COMMAND[tool];

  useEffect(() => {
    if (!terminalApi || !cwd || !hostRef.current) return;
    let disposed = false;
    const container = hostRef.current;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.35,
      fontFamily: readTerminalFontFamily(),
      theme: readTerminalTheme(),
      scrollback: 5000,
      allowProposedApi: true,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    terminalRef.current = term;
    fitAddonRef.current = fitAddon;

    const safeFit = () => {
      if (disposed || !container.offsetWidth || !container.offsetHeight) return;
      try {
        fitAddon.fit();
        const sid = sessionIdRef.current;
        if (sid) {
          void terminalApi.resize(sid, term.cols, term.rows).catch(() => undefined);
        }
      } catch {
        // Ignore transient layout measurements.
      }
    };

    safeFit();

    const dataDisposable = term.onData((data) => {
      const sid = sessionIdRef.current;
      if (sid) {
        void terminalApi.write(sid, data).catch(() => undefined);
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      safeFit();
    });
    resizeObserver.observe(container);

    const start = async () => {
      setStatus("starting");
      setErrorMessage(null);
      statusCallbackRef.current?.("starting");
      try {
        const result = await terminalApi.spawn(
          {
            cwd,
            cols: Math.max(40, term.cols || 100),
            rows: Math.max(12, term.rows || 28),
            useUserShellConfig: true,
          },
          (event) => {
            if (disposed) return;
            if (event.kind === "data") {
              const bytes = event.bytes instanceof Uint8Array
                ? event.bytes
                : new Uint8Array(event.bytes);
              term.write(bytes);
            } else if (event.kind === "exit") {
              sessionIdRef.current = null;
              setStatus("exited");
              statusCallbackRef.current?.("exited");
            } else if (event.kind === "error") {
              setErrorMessage(event.message);
              setStatus("error");
              statusCallbackRef.current?.("error");
            }
          },
        );
        if (disposed) {
          void terminalApi.kill(result.sessionId).catch(() => undefined);
          return;
        }
        sessionIdRef.current = result.sessionId;
        setStatus("running");
        statusCallbackRef.current?.("running");
        safeFit();
        // Auto-launch the selected CLI coding agent inside the session.
        window.setTimeout(() => {
          if (disposed || sessionIdRef.current !== result.sessionId) return;
          void terminalApi.write(result.sessionId, `${cliCommand}\r`).catch(() => undefined);
        }, 180);
      } catch (err) {
        if (disposed) return;
        const parsed = parseTerminalError(err);
        setErrorMessage(parsed.message);
        setStatus("error");
        statusCallbackRef.current?.("error");
      }
    };

    void start();

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      dataDisposable.dispose();
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid) {
        void terminalApi.kill(sid).catch(() => undefined);
      }
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [cliCommand, colorMode, cwd, restartToken, terminalApi]);

  // Refit & focus when switching back to this session tab.
  useEffect(() => {
    if (!visible) return;
    const raf = window.requestAnimationFrame(() => {
      try {
        fitAddonRef.current?.fit();
        const sid = sessionIdRef.current;
        const term = terminalRef.current;
        if (sid && term && terminalApi) {
          void terminalApi.resize(sid, term.cols, term.rows).catch(() => undefined);
        }
        term?.focus();
      } catch {
        // Ignore transient fit errors.
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [terminalApi, visible]);

  // Inject context via bracketed paste so multi-line schema/markdown doesn't prematurely submit.
  useEffect(() => {
    if (!pendingInject || pendingInject.seq === lastInjectSeqRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid || !terminalApi) return;
    lastInjectSeqRef.current = pendingInject.seq;
    const bracketed = `\x1b[200~${pendingInject.text}\x1b[201~`;
    void terminalApi.write(sid, bracketed).catch(() => undefined);
    terminalRef.current?.focus();
  }, [pendingInject, terminalApi]);

  if (!terminalApi) {
    return (
      <div className="agent-session-fallback">
        <p>{t("agentsWorkspace.terminalUnavailableHint")}</p>
        <Button
          type="button"
          size="small"
          onClick={() => onCopyFallback?.(`cd "${cwd}" && ${cliCommand}`)}
        >
          {t("agentsWorkspace.copyCliCommand", { cmd: cliCommand })}
        </Button>
      </div>
    );
  }

  return (
    <div className="agent-session-terminal-wrap" data-visible={visible ? "true" : "false"}>
      <div ref={hostRef} className="agent-session-xterm" />
      {(status === "exited" || status === "error") && (
        <div className="agent-session-overlay" role="status">
          <span>
            {errorMessage || t("agentsWorkspace.sessionExitedHint", { tool: cliCommand })}
          </span>
          <Button
            type="button"
            variant="primary"
            size="small"
            onClick={() => setRestartToken((n) => n + 1)}
          >
            {t("agentsWorkspace.restartSession")}
          </Button>
        </div>
      )}
    </div>
  );
}
