import { createTerminalOutputAcks } from "../terminal/terminal-output";
import { DIRECT_SUBMIT_ENGINES, engineDefinition } from "../../platform/agent-engine-registry";
import { createPortal } from "react-dom";
import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Button } from "../../design-system/Button";
import { useEventTranslator, useI18n } from "../../i18n";
import type { CodeFileOpenRequest } from "../../platform/code-review";
import { defaultAppSettings } from "../../platform/settings-defaults";
import type { TerminalSettings } from "../../platform/settings-types";
import { parseTerminalError, type TerminalPlatform } from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";
import { SCOPED_SELECT_ALL_EVENT } from "../editor-selection";
import { stripTerminalControlChars } from "./renderer";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { usesAppleKeyboard } from "../command-shortcuts";
import { isKeyboardComposing } from "../keyboard-composition";
import type { AgentNativeTool } from "../code-view/agents/agent-types";
import {
  buildInteractiveCliCommand,
  type InteractiveCliRuntimeOptions,
} from "./agent-cli-command";
import type { TerminalCodeNavigation } from "../terminal/TerminalPane";
import { TerminalPasteReview } from "../terminal/TerminalPasteReview";
import { terminalPasteNeedsReview, attachTerminalContextClick, attachTerminalPointerCopy, registerTerminalProgramClipboard, writeTerminalClipboard } from "../terminal/terminal-clipboard";
import { createTerminalInputWriter, listenForTerminalInput, terminalCompositionKeyResult, terminalFallbackKey } from "../terminal/terminal-input";
import { attachTerminalInputPerf } from "../terminal/terminal-input-perf";
import { TerminalInputPausedBanner } from "../terminal/TerminalInputPausedBanner";
import { useRegisterTerminalFocusTarget } from "../terminal/terminal-focus-bridge";
import { terminalCellAtPoint, terminalPathAtPoint, terminalTextAtRow, type TerminalPath } from "../terminal/terminal-paths";
import {
  applyTerminalSettings,
  applyTerminalTheme,
  attachTerminalWebgl,
  clampTerminalFontSize,
  createTerminalInstance,
} from "../terminal/terminal-xterm-core";

export interface PendingTerminalInject {
  seq: number;
  text: string;
}

const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = defaultAppSettings().terminal ?? {
  fontFamily: "",
  fontSize: 13,
  cursorStyle: "block",
  cursorWidth: 1,
  cursorBlink: true,
  cursorInactiveStyle: "outline",
  cursorColor: "",
  cursorTextColor: "",
  palette: "application",
  scrollback: 5000,
  defaultShell: "",
  copyOnSelect: false,
  optionAsMeta: false,
  defaultCwd: "",
  customHomeDir: "",
  useUserShellConfig: false,
};

export function AgentSessionTerminal({
  terminalApi,
  tool,
  cwd,
  visible,
  toolbar,
  offlineMode = false,
  remoteAiAllowed = true,
  settings = DEFAULT_TERMINAL_SETTINGS,
  colorMode = "light",
  codeNavigation,
  pendingInject,
  providerSessionId = null,
  nativeSession,
  localSessionId,
  runtime = null,
  canInjectContext = false,
  onInjectContext,
  onStatusChange,
  onClose,
  onCopyFallback,
}: {
  terminalApi?: TerminalPlatform;
  tool: AgentNativeTool;
  cwd: string;
  visible: boolean;
  toolbar?: HTMLElement | null;
  offlineMode?: boolean;
  remoteAiAllowed?: boolean;
  settings?: TerminalSettings;
  colorMode?: "light" | "dark";
  codeNavigation?: TerminalCodeNavigation;
  pendingInject?: PendingTerminalInject | null;
  providerSessionId?: string | null;
  nativeSession?: import("../../platform/agent-cli-driver").NativeSessionExecution;
  localSessionId?: string;
  runtime?: InteractiveCliRuntimeOptions | null;
  canInjectContext?: boolean;
  onInjectContext?: () => void;
  onStatusChange?: (status: "starting" | "running" | "exited" | "error") => void;
  onClose?: () => void;
  onCopyFallback?: (cmd: string) => void;
}) {
  const { t } = useI18n();
  const eventT = useEventTranslator(t);
  const hostRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const webglAddonRef = useRef<{ dispose: () => void } | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const inputWriterRef = useRef<ReturnType<typeof createTerminalInputWriter> | null>(null);
  const settingsRef = useRef(settings);
  const fontSizeDeltaRef = useRef(0);
  const lastInjectSeqRef = useRef<number>(0);
  const runtimeRef = useRef(runtime);
  useEffect(() => {
    runtimeRef.current = runtime;
  }, [runtime]);
  const codeNavRef = useRef(codeNavigation);
  const statusCallbackRef = useRef(onStatusChange);
  const providerSessionIdRef = useRef(providerSessionId);
  const nativeSessionRef = useRef(nativeSession);
  const localSessionIdRef = useRef(localSessionId);
  const visibleRef = useRef(visible);
  const programClipboardSession = useRef<string | undefined>(undefined);
  const [allowProgramClipboard, setAllowProgramClipboard] = useState(false);
  const [clipboardFeedback, setClipboardFeedback] = useState<"failed" | "programCopied" | "pasteFailed" | "changed">();
  const pasteGeneration = useRef(0);
  const [pasteReview, setPasteReview] = useState<{ text: string; current: () => boolean }>();
  const classifyPaste = useCallback((value: string) => terminalApi!.classifyCommand!(value, false, false), [terminalApi]);

  if (!visible && pasteReview) setPasteReview(undefined);
  useLayoutEffect(() => {
    visibleRef.current = visible;
    if (!visible) pasteGeneration.current++;
  }, [visible]);

  useEffect(() => {
    if (!clipboardFeedback) return;
    const timer = window.setTimeout(() => setClipboardFeedback(undefined), 2200);
    return () => window.clearTimeout(timer);
  }, [clipboardFeedback]);

  const copyText = useCallback((text: string | undefined) => {
    if (text) void writeTerminalClipboard(text, terminalApi).then((ok) => {
      if (!ok && visibleRef.current) setClipboardFeedback("failed");
    });
  }, [terminalApi]);

  useEffect(() => {
    settingsRef.current = settings;
    codeNavRef.current = codeNavigation;
    statusCallbackRef.current = onStatusChange;
    providerSessionIdRef.current = providerSessionId;
    nativeSessionRef.current = nativeSession;
    localSessionIdRef.current = localSessionId;
  }, [codeNavigation, localSessionId, nativeSession, onStatusChange, providerSessionId, settings]);

  const [restartToken, setRestartToken] = useState(0);
  const [closing, setClosing] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(undefined);
  const [status, setStatus] = useState<"starting" | "running" | "exited" | "error">("starting");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [inputPaused, setInputPaused] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeDraft, setComposeDraft] = useState("");
  const composeInputRef = useRef<HTMLTextAreaElement>(null);
  const composeDeliveringRef = useRef(false);
  const composeSubmitTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (composeSubmitTimerRef.current !== null) {
        window.clearTimeout(composeSubmitTimerRef.current);
        composeSubmitTimerRef.current = null;
      }
    };
  }, []);
  const [searchQuery, setSearchQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [paneMenu, setPaneMenu] = useState<{
    x: number;
    y: number;
    selection: string;
    lineText?: string;
    path?: TerminalPath;
    canResolveCodeFile?: boolean;
    codeFile?: CodeFileOpenRequest;
  } | null>(null);

  const cliCommand = engineDefinition(tool).binaryName;
  const cliSandbox = runtime?.cliSandbox;
  const terminalBlocked = offlineMode || !remoteAiAllowed;
  useRegisterTerminalFocusTarget(hostRef, {
    terminalId: activeSessionId ?? localSessionId ?? `agent-${tool}`,
    sessionId: activeSessionId,
    interactive: visible && status === "running" && !terminalBlocked && Boolean(activeSessionId),
  });
  const supportsDirectSubmit = DIRECT_SUBMIT_ENGINES.some(engine => engine === tool);

  const deliverComposeDraft = useCallback((submitAfterWrite: boolean) => {
    const trimmed = composeDraft.trim();
    const writer = inputWriterRef.current;
    const activeSid = sessionIdRef.current;
    if (!trimmed || composeDeliveringRef.current || !writer || writer.paused || !activeSid || status !== "running" || terminalBlocked) {
      return;
    }
    const safeText = stripTerminalControlChars(trimmed);
    if (!safeText.trim()) return;
    const payload = `\x1b[200~${safeText}\x1b[201~`;
    const writtenRevision = writer.revision;
    const generation = ++pasteGeneration.current;
    if (composeSubmitTimerRef.current !== null) {
      window.clearTimeout(composeSubmitTimerRef.current);
      composeSubmitTimerRef.current = null;
    }
    composeDeliveringRef.current = true;
    const queued = writer.write(payload, () => {
      composeDeliveringRef.current = false;
      if (!mountedRef.current || sessionIdRef.current !== activeSid || inputWriterRef.current !== writer || writer.paused || writer.revision !== writtenRevision) {
        return;
      }
      if (generation !== pasteGeneration.current || !visibleRef.current) return;
      setComposeDraft("");
      setComposeOpen(false);
      terminalRef.current?.focus();
      if (!submitAfterWrite) return;
      composeSubmitTimerRef.current = window.setTimeout(() => {
        composeSubmitTimerRef.current = null;
        if (!mountedRef.current || sessionIdRef.current !== activeSid || inputWriterRef.current !== writer || writer.paused || writer.revision !== writtenRevision) {
          return;
        }
        if (generation === pasteGeneration.current && visibleRef.current) writer.write("\r");
      }, 24);
    });
    if (!queued) {
      composeDeliveringRef.current = false;
    }
  }, [composeDraft, status, terminalBlocked]);

  async function closeInteractiveSession() {
    if (!onClose || closing || (status === "starting" && !terminalBlocked)) return;
    setClosing(true);
    try {
      const session = sessionIdRef.current;
      if (session) await terminalApi?.kill(session);
      sessionIdRef.current = null;
      setActiveSessionId(undefined);
      onClose();
    } catch (error) {
      setClosing(false);
      setStatus("error");
      statusCallbackRef.current?.("error");
      setErrorMessage(parseTerminalError(error).message);
    }
  }

  const pasteFromClipboard = useCallback(async (snapshot?: string) => {
    const term = terminalRef.current;
    const writer = inputWriterRef.current;
    const sid = sessionIdRef.current;
    if (!term || !writer || writer.paused || !sid || !visibleRef.current) return;
    const revision = writer.revision;
    const generation = ++pasteGeneration.current;
    const current = () => visibleRef.current && sessionIdRef.current === sid && terminalRef.current === term
      && inputWriterRef.current === writer && writer.revision === revision && pasteGeneration.current === generation;
    try {
      const text = snapshot ?? await navigator.clipboard.readText();
      if (!current()) return;
      if (!text) setClipboardFeedback("pasteFailed");
      else if (terminalPasteNeedsReview(text, term)) setPasteReview({ text, current });
      else term.paste(text);
    } catch {
      if (current()) setClipboardFeedback("pasteFailed");
    }
  }, []);

  const clearTerminal = useCallback(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.clear();
  }, []);

  const runFind = useCallback(
    (direction: "next" | "previous", query = searchQuery, opts = { caseSensitive, regex: useRegex }) => {
      const searchAddon = searchAddonRef.current;
      if (!searchAddon) return;
      if (!query) {
        searchAddon.clearDecorations?.();
        return;
      }
      if (direction === "next") searchAddon.findNext(query, opts);
      else searchAddon.findPrevious(query, opts);
    },
    [caseSensitive, searchQuery, useRegex],
  );

  useEffect(() => {
    if (!terminalApi || !cwd || !hostRef.current || terminalBlocked) return;
    setInputPaused(false);
    programClipboardSession.current = undefined;
    setAllowProgramClipboard(false);
    let disposed = false;
    const container = hostRef.current;
    const apple = usesAppleKeyboard();
    const initialSettings = settingsRef.current;

    const openLinkWithModifier = (event: globalThis.MouseEvent, uri: string) => {
      const modifierPressed = apple ? event.metaKey : event.ctrlKey;
      if (!modifierPressed) return;
      void terminalApi.openUrl(uri).catch(() => {});
    };

    const { term, fitAddon, searchAddon } = createTerminalInstance(
      container,
      initialSettings,
      fontSizeDeltaRef.current,
      openLinkWithModifier,
    );
    terminalRef.current = term;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;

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

    const adjustFontSize = (delta: number | "reset") => {
      fontSizeDeltaRef.current = delta === "reset"
        ? 0
        : Math.min(12, Math.max(-4, fontSizeDeltaRef.current + delta));
      term.options.fontSize = clampTerminalFontSize(settingsRef.current.fontSize, fontSizeDeltaRef.current);
      safeFit();
    };

    const inputPerf = attachTerminalInputPerf(term);
    const inputWriter = createTerminalInputWriter((bytes) => {
      const sid = sessionIdRef.current;
      return sid ? inputPerf.measureWrite(() => terminalApi.write(sid, bytes)) : Promise.resolve();
    }, () => {
      composeDeliveringRef.current = false;
      setInputPaused(true);
    });
    inputWriterRef.current = inputWriter;

    const inputDisposable = listenForTerminalInput(term, apple, (data, fromKey) => {
      if (fromKey || !data.startsWith("\x1b")) pasteGeneration.current++;
      if (composeSubmitTimerRef.current !== null) {
        window.clearTimeout(composeSubmitTimerRef.current);
        composeSubmitTimerRef.current = null;
      }
      if (sessionIdRef.current) inputWriter.write(data, inputPerf.synchronousCommitSample());
    });

    const osc52Disposable = registerTerminalProgramClipboard(term, terminalApi,
      () => Boolean(visibleRef.current && sessionIdRef.current && sessionIdRef.current === programClipboardSession.current),
      (ok) => setClipboardFeedback(ok ? "programCopied" : "failed"),
    );

    const selectionDisposable = attachTerminalPointerCopy(term, container,
      () => visibleRef.current && settingsRef.current.copyOnSelect, copyText);

    term.attachCustomKeyEventHandler((event) => {
      const fallback = terminalFallbackKey(event, term.modes.applicationCursorKeysMode);
      if (fallback) {
        event.preventDefault();
        term.input(fallback);
        return false;
      }
      const composition = terminalCompositionKeyResult(event);
      if (composition !== undefined) return composition;
      if (event.type !== "keydown") return true;
      const key = event.key.toLowerCase();
      const sendEditingSequence = (sequence: string) => {
        if (term.buffer.active.type !== "normal") return true;
        event.preventDefault();
        if (term.buffer.active.viewportY !== term.buffer.active.baseY) term.scrollToBottom();
        if (sessionIdRef.current) inputWriter.write(sequence);
        return false;
      };

      if (apple) {
        if (event.altKey && !event.metaKey && !event.shiftKey && !event.ctrlKey) {
          if (event.key === "ArrowLeft") return sendEditingSequence("\x1bb");
          if (event.key === "ArrowRight") return sendEditingSequence("\x1bf");
          if (event.key === "Delete") return sendEditingSequence("\x1bd");
          return true;
        }
        if (!event.metaKey) return true;
        if (event.shiftKey && !event.altKey && !event.ctrlKey) {
          if (event.key === "+" || event.code === "Equal") { event.preventDefault(); adjustFontSize(1); return false; }
          if (key === "e") { event.preventDefault(); if (!event.repeat) setComposeOpen((prev) => !prev); return false; }
          if (key === "i" || key === "p") return false;
        }
        if (!event.shiftKey && !event.altKey && !event.ctrlKey) {
          if (event.key === "ArrowLeft") return sendEditingSequence("\x01");
          if (event.key === "ArrowRight") return sendEditingSequence("\x05");
          if (event.key === "Backspace") return sendEditingSequence("\x15");
          if (key === "k") { event.preventDefault(); if (!event.repeat) clearTerminal(); return false; }
          if (key === "f") { event.preventDefault(); if (!event.repeat) setSearchOpen(true); return false; }
          if (key === "a") { event.preventDefault(); term.selectAll(); return false; }
          if (event.key === "=" || event.key === "+" || event.code === "Equal") { event.preventDefault(); adjustFontSize(1); return false; }
          if (event.key === "-" || event.code === "Minus") { event.preventDefault(); adjustFontSize(-1); return false; }
          if (key === "0") { event.preventDefault(); adjustFontSize("reset"); return false; }
          if (key === "c") {
            event.preventDefault();
            if (term.hasSelection()) copyText(term.getSelection());
            return false;
          }
          if (key === "v") return true;
          // Let global workspace shortcuts Mod+1..6, Mod+B (sidebar), and settings Mod+, bubble up to App
          if (/^[1-6,b]$/.test(key)) return false;
        }
        return true;
      }

      // Windows / Linux
      if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && /^[1-6,b]$/.test(key)) {
        return false;
      }
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
        if (key === "a") { event.preventDefault(); term.selectAll(); return false; }
        if (key === "k") { event.preventDefault(); if (!event.repeat) clearTerminal(); return false; }
        if (key === "f") { event.preventDefault(); if (!event.repeat) setSearchOpen(true); return false; }
        if (key === "e") { event.preventDefault(); if (!event.repeat) setComposeOpen((prev) => !prev); return false; }
        if (key === "c") {
          event.preventDefault();
          if (term.hasSelection()) copyText(term.getSelection());
          return false;
        }
        if (key === "v") { event.preventDefault(); if (!event.repeat) void pasteFromClipboard(); return false; }
        if (key === "i" || key === "p") return false;
      }
      if (event.ctrlKey && !event.altKey && !event.metaKey) {
        if (event.key === "=" || event.key === "+" || event.code === "Equal") { event.preventDefault(); adjustFontSize(1); return false; }
        if (event.key === "-" || event.code === "Minus") { event.preventDefault(); adjustFontSize(-1); return false; }
        if (key === "0") { event.preventDefault(); adjustFontSize("reset"); return false; }
      }
      return true;
    });

    const resizeObserver = new ResizeObserver(() => {
      safeFit();
    });
    const handleScopedSelectAll = (event: Event) => {
      event.preventDefault();
      term.selectAll();
    };
    container.addEventListener(SCOPED_SELECT_ALL_EVENT, handleScopedSelectAll);
    resizeObserver.observe(container);

    const contextClick = attachTerminalContextClick(container, apple);

    const acks = createTerminalOutputAcks((sid, count, total) => terminalApi.ack(sid, count, total));

    const start = async () => {
      setStatus("starting");
      setErrorMessage(null);
      statusCallbackRef.current?.("starting");
      try {
        const launchCommand = buildInteractiveCliCommand(tool, providerSessionIdRef.current, runtimeRef.current);
        let stoppedDuringSpawn = false;
        const result = await terminalApi.spawn(
          {
            cwd,
            agent: { tool, localSessionId: localSessionIdRef.current, providerSessionId: providerSessionIdRef.current,
              nativeSession: nativeSessionRef.current, runtime: runtimeRef.current ?? undefined },
            cols: Math.max(40, term.cols || 100),
            rows: Math.max(12, term.rows || 28),
            shell: initialSettings.defaultShell || undefined,
            useUserShellConfig: true,
            customHomeDir: initialSettings.customHomeDir?.trim() || undefined,
          },
          (event) => {
            if (disposed) return;
            if (event.kind === "data") {
              const bytes = event.bytes instanceof Uint8Array
                ? event.bytes
                : new Uint8Array(event.bytes);
              term.write(bytes, () => {
                acks.parsed(bytes.length);
              });
            } else if (event.kind === "exit") {
              stoppedDuringSpawn = true;
              acks.dispose();
              setPasteReview(undefined);
              sessionIdRef.current = null;
              setActiveSessionId(undefined);
              setStatus("exited");
              statusCallbackRef.current?.("exited");
            } else if (event.kind === "error") {
              stoppedDuringSpawn = true;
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
        if (stoppedDuringSpawn) {
          void terminalApi.kill(result.sessionId).catch(() => undefined);
          return;
        }
        sessionIdRef.current = result.sessionId;
        setActiveSessionId(result.sessionId);
        acks.bind(result.sessionId);
        setStatus("running");
        statusCallbackRef.current?.("running");
        safeFit();
        if (result.agentStarted) return;
        // Shell-backed terminals receive their launch command after the prompt is ready.
        window.setTimeout(() => {
          if (disposed || sessionIdRef.current !== result.sessionId) return;
          inputWriter.write(`${launchCommand}\r`);
        }, 180);
      } catch (err) {
        if (disposed) return;
        const parsed = parseTerminalError(err);
        setErrorMessage(err instanceof Error && err.message === "unsupported_sandbox"
          ? eventT("agentsWorkspace.terminalReadOnlyUnsupported")
          : parsed.message);
        setStatus("error");
        statusCallbackRef.current?.("error");
      }
    };

    void start();

    return () => {
      disposed = true;
      acks.dispose();
      setPasteReview(undefined);
      composeDeliveringRef.current = false;
      contextClick.dispose();
      container.removeEventListener(SCOPED_SELECT_ALL_EVENT, handleScopedSelectAll);
      resizeObserver.disconnect();
      osc52Disposable?.dispose();
      selectionDisposable.dispose();
      inputDisposable.dispose();
      inputWriter.dispose();
      inputPerf.dispose();
      inputWriterRef.current = null;
      webglAddonRef.current?.dispose();
      webglAddonRef.current = null;
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      setActiveSessionId(undefined);
      programClipboardSession.current = undefined;
      if (sid) {
        void terminalApi.kill(sid).catch(() => undefined);
      }
      statusCallbackRef.current?.("exited");
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
    };
    }, [clearTerminal, cliSandbox, copyText, cwd, eventT, pasteFromClipboard, restartToken, terminalApi, terminalBlocked, tool]);

  // Apply theme updates dynamically without restarting the CLI session.
  useEffect(() => {
    const term = terminalRef.current;
    if (term) applyTerminalTheme(term, settingsRef.current);
  }, [settings.palette, settings.cursorColor, settings.cursorTextColor, colorMode]);

  useEffect(() => {
    fontSizeDeltaRef.current = 0;
  }, [settings.fontSize]);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    applyTerminalSettings(term, settingsRef.current, fontSizeDeltaRef.current);
    if (visible && hostRef.current?.offsetWidth) {
      try {
        fitAddonRef.current?.fit();
        const sid = sessionIdRef.current;
        if (sid && terminalApi) {
          void terminalApi.resize(sid, term.cols, term.rows).catch(() => undefined);
        }
      } catch {
        // ignore
      }
    }
  }, [
    settings.fontFamily,
    settings.fontSize,
    settings.cursorStyle,
    settings.cursorWidth,
    settings.cursorBlink,
    settings.cursorInactiveStyle,
    settings.optionAsMeta,
    settings.scrollback,
    terminalApi,
    visible,
  ]);

  // Attach WebGL only while visible so hidden sessions do not exhaust WebGL contexts.
  useEffect(() => {
    const term = terminalRef.current;
    if (!term || !visible) {
      webglAddonRef.current?.dispose();
      webglAddonRef.current = null;
      return;
    }
    if (webglAddonRef.current) return;
    webglAddonRef.current = attachTerminalWebgl(term);
  }, [visible]);

  // Refit, repaint & focus when switching back to this kept-alive session tab.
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
        if (term) {
          term.refresh(0, Math.max(0, term.rows - 1));
          term.focus();
        }
      } catch {
        // Ignore transient fit errors.
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [terminalApi, visible]);

  // Focus search input when opening search bar.
  useEffect(() => {
    if (searchOpen) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus());
    } else {
      searchAddonRef.current?.clearDecorations?.();
    }
  }, [searchOpen]);

  // Focus compose bar textarea when opened.
  useEffect(() => {
    if (!composeOpen) return;
    const frame = window.requestAnimationFrame(() => composeInputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [composeOpen]);

  // Inject context via bracketed paste so multi-line schema/markdown doesn't prematurely submit.
  useEffect(() => {
    if (!pendingInject || pendingInject.seq === lastInjectSeqRef.current) return;
    const writer = inputWriterRef.current;
    if (!sessionIdRef.current || !writer) return;
    lastInjectSeqRef.current = pendingInject.seq;
    pasteGeneration.current++;
    const safeText = stripTerminalControlChars(pendingInject.text);
    if (writer.write(`\x1b[200~${safeText}\x1b[201~`)) terminalRef.current?.focus();
  }, [pendingInject]);

  const pathAtEvent = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const term = terminalRef.current;
    const screen = hostRef.current?.querySelector<HTMLElement>(".xterm-screen");
    if (term && screen && hostRef.current?.contains(event.target as Node)) {
      return terminalPathAtPoint(term, screen, event.nativeEvent);
    }
    return undefined;
  }, []);

  const handleDoubleClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
    const hit = pathAtEvent(event);
    if (hit) terminalRef.current?.select(hit.column, hit.row, hit.length);
  }, [pathAtEvent]);

  const handleMouseClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const apple = usesAppleKeyboard();
    if (!(apple ? event.metaKey : event.ctrlKey)) return;
    const nav = codeNavRef.current;
    const hit = pathAtEvent(event);
    if (!nav || !hit) return;
    event.preventDefault();
    void nav.resolve(hit.path, cwd).then((codeFile) => {
      if (codeFile) nav.open(codeFile);
    });
  }, [cwd, pathAtEvent]);

  const handleContextMenu = useCallback((event: MouseEvent<HTMLDivElement>) => {
    // Allow native browser context menus inside the compose textarea and find input.
    if (!hostRef.current?.contains(event.target as Node)) return;
    event.preventDefault();
    event.stopPropagation();
    const term = terminalRef.current;
    const selection = term?.getSelection() ?? "";
    const terminalScreen = hostRef.current?.querySelector<HTMLElement>(".xterm-screen");
    const cell = !selection && term && terminalScreen ? terminalCellAtPoint(term, terminalScreen, event) : undefined;
    const hit = pathAtEvent(event);
    const path = hit?.path;
    const nav = codeNavRef.current;
    const canResolveCodeFile = Boolean(path && nav);
    const menu = {
      x: event.clientX,
      y: event.clientY,
      selection,
      lineText: term && cell ? terminalTextAtRow(term, cell.row) : undefined,
      path,
      canResolveCodeFile,
    };
    setPaneMenu(menu);
    if (path && nav && canResolveCodeFile) {
      void nav.resolve(path, cwd).then((codeFile) => {
        if (!codeFile) return;
        setPaneMenu((current) => (current === menu ? { ...menu, codeFile } : current));
      }).catch(() => {});
    }
  }, [cwd, pathAtEvent]);

  const menuActions = useMemo<SchemaObjectMenuAction[]>(() => {
    const menuPath = paneMenu?.path;
    const menuCodeFile = paneMenu?.codeFile;
    return [
      {
        label: t("terminal.paneMenu.copy"),
        disabled: !paneMenu?.selection,
        description: paneMenu?.selection ? undefined : t("terminal.paneMenu.copySelectionHint", { key: usesAppleKeyboard() ? "⌥ Option" : "Shift" }),
        leading: <ActionIcon name="copy" />,
        run: () => copyText(paneMenu?.selection),
      },
      ...(paneMenu?.lineText ? [{
        label: t("terminal.paneMenu.copyLine"),
        leading: <ActionIcon name="textLine" />,
        run: () => copyText(paneMenu.lineText),
      }] : []),
      ...(menuPath ? [{ label: t("terminal.paneMenu.copyPath"), run: () => copyText(menuPath.path) }] : []),
      ...(menuPath?.line === undefined ? [] : [{
        label: t("terminal.paneMenu.copyLocation"),
        run: () => copyText(`${menuPath.path}:${menuPath.line}${menuPath.column === undefined ? "" : `:${menuPath.column}`}`),
      }]),
      ...(paneMenu?.canResolveCodeFile ? [{
        label: t("terminal.paneMenu.openInCode"),
        disabled: !menuCodeFile || !codeNavigation,
        run: () => { if (menuCodeFile) codeNavigation?.open(menuCodeFile); },
      }] : []),
      {
        label: t("terminal.paneMenu.paste"),
        disabled: inputPaused,
        run: () => { void pasteFromClipboard(); },
      },
      ...(status === "running" ? [{
        label: t("terminal.clipboard.allowProgram"),
        description: t("terminal.clipboard.allowProgramHint"),
        leading: <ActionIcon name="clipboardWrite" />,
        checkbox: true,
        checked: allowProgramClipboard,
        run: () => {
          const sid = sessionIdRef.current;
          if (!sid) return;
          const allowed = programClipboardSession.current !== sid;
          programClipboardSession.current = allowed ? sid : undefined;
          setAllowProgramClipboard(allowed);
        },
      }] : []),
      ...(onInjectContext ? [{
        label: t("agentsWorkspace.injectContext"),
        disabled: !canInjectContext,
        separatorBefore: true,
        run: () => onInjectContext(),
      }] : []),
      {
        label: t("terminal.paneMenu.selectAll"),
        run: () => terminalRef.current?.selectAll(),
      },
      {
        label: t("terminal.find"),
        separatorBefore: true,
        run: () => setSearchOpen(true),
      },
      {
        label: t("terminal.paneMenu.clear"),
        run: () => clearTerminal(),
      },
      {
        label: t("agentsWorkspace.restartSession"),
        separatorBefore: true,
        run: () => setRestartToken((n) => n + 1),
      },
    ];
  }, [allowProgramClipboard, canInjectContext, clearTerminal, codeNavigation, copyText, inputPaused,
    onInjectContext, paneMenu, pasteFromClipboard, status, t]);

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
    <div
      className="agent-session-terminal-wrap"
      data-visible={visible ? "true" : "false"}
      onDoubleClick={handleDoubleClick}
      onClick={handleMouseClick}
      onContextMenuCapture={handleContextMenu}
    >
      {visible && toolbar && onClose && createPortal(
        <Button variant="ghost" size="small" busy={closing} disabled={status === "starting" && !terminalBlocked}
          onClick={() => void closeInteractiveSession()}>
          {t("agentsWorkspace.progress.closeInteractive")}
        </Button>,
        toolbar,
      )}
      {searchOpen && (
        <div className="terminal-find-bar" role="search" aria-label={t("terminal.findPlaceholder")}>
          <input
            ref={searchInputRef}
            type="text"
            className="terminal-find-input"
            value={searchQuery}
            placeholder={t("terminal.findPlaceholder")}
            onChange={(event) => {
              const next = event.target.value;
              setSearchQuery(next);
              runFind("next", next);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "Enter") {
                event.preventDefault();
                runFind(event.shiftKey ? "previous" : "next");
              } else if (event.key === "Escape") {
                event.preventDefault();
                setSearchOpen(false);
                terminalRef.current?.focus();
              }
            }}
          />
          <button
            type="button"
            className="terminal-find-toggle"
            aria-label={t("terminal.findCaseSensitive")}
            aria-pressed={caseSensitive}
            title={t("terminal.findCaseSensitive")}
            onClick={() => {
              const next = !caseSensitive;
              setCaseSensitive(next);
              if (searchQuery) runFind("next", searchQuery, { caseSensitive: next, regex: useRegex });
            }}
          >
            Aa
          </button>
          <button
            type="button"
            className="terminal-find-toggle"
            aria-label={t("terminal.findRegex")}
            aria-pressed={useRegex}
            title={t("terminal.findRegex")}
            onClick={() => {
              const next = !useRegex;
              setUseRegex(next);
              if (searchQuery) runFind("next", searchQuery, { caseSensitive, regex: next });
            }}
          >
            .*
          </button>
          <button
            type="button"
            className="terminal-find-btn"
            aria-label={t("terminal.findPrevious")}
            onClick={() => runFind("previous")}
          >
            <ActionIcon name="chevronUp" />
          </button>
          <button
            type="button"
            className="terminal-find-btn"
            aria-label={t("terminal.findNext")}
            onClick={() => runFind("next")}
          >
            <ActionIcon name="chevronDown" />
          </button>
          <button
            type="button"
            className="terminal-find-btn"
            aria-label={t("terminal.findClose")}
            onClick={() => {
              setSearchOpen(false);
              terminalRef.current?.focus();
            }}
          >
            <ActionIcon name="close" />
          </button>
        </div>
      )}
      <div ref={hostRef} className="agent-session-xterm"
        onCompositionStartCapture={() => { pasteGeneration.current++; }}
        onPasteCapture={(event) => {
          const text = event.clipboardData?.getData("text/plain");
          if (!text) return;
          event.preventDefault();
          event.stopPropagation();
          void pasteFromClipboard(text);
        }} />
      {visible && pasteReview && <TerminalPasteReview
        text={pasteReview.text} image={false} target={cliCommand} allowLineByLine={false}
        classifyText={terminalApi?.classifyCommand ? classifyPaste : undefined}
        onChoose={choice => {
          setPasteReview(undefined);
          if (choice?.kind === "text") {
            if (pasteReview.current()) terminalRef.current?.paste(choice.text);
            else setClipboardFeedback("changed");
          }
          terminalRef.current?.focus();
        }} />}
      {clipboardFeedback && visible && <div className="terminal-toast" role="status">
        {t(clipboardFeedback === "pasteFailed" ? "terminal.screenshot.clipboardText"
          : clipboardFeedback === "changed" ? "terminal.screenshot.retryText"
            : clipboardFeedback === "failed" ? "terminal.copyMode.failed" : "terminal.clipboard.programCopied")}
      </div>}
      {status === "running" && !terminalBlocked && (
        <div className="agent-session-compose-dock" data-open={composeOpen ? "true" : "false"}>
          {composeOpen ? (
            <div className="agent-session-compose-panel">
              <textarea
                ref={composeInputRef}
                rows={3}
                className="agent-session-compose-textarea"
                value={composeDraft}
                placeholder={t("agentsWorkspace.cliCompose.placeholder", { tool: cliCommand })}
                aria-label={t("agentsWorkspace.cliCompose.toggle")}
                onChange={(event) => {
                  pasteGeneration.current++;
                  setComposeDraft(event.currentTarget.value);
                }}
                onKeyDown={(event) => {
                  if (isKeyboardComposing(event.nativeEvent, event.currentTarget)) return;
                  const mod = usesAppleKeyboard() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
                  if (event.key === "Escape" || (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === "e")) {
                    event.preventDefault();
                    setComposeOpen(false);
                    terminalRef.current?.focus();
                  } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && supportsDirectSubmit) {
                    event.preventDefault();
                    deliverComposeDraft(true);
                  }
                }}
              />
              <div className="agent-session-compose-bar">
                <button
                  type="button"
                  className="agents-composer-quote-btn"
                  onClick={() => {
                    setComposeOpen(false);
                    terminalRef.current?.focus();
                  }}
                >
                  {t("navigation.collapse")}
                </button>
                <div className="agent-session-compose-actions">
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    disabled={inputPaused || !composeDraft.trim()}
                    onClick={() => deliverComposeDraft(false)}
                  >
                    {t("agentsWorkspace.cliCompose.pasteOnly")}
                  </Button>
                  {supportsDirectSubmit && (
                    <Button
                      type="button"
                      size="small"
                      variant="primary"
                      disabled={inputPaused || !composeDraft.trim()}
                      onClick={() => deliverComposeDraft(true)}
                    >
                      {t("agentsWorkspace.cliCompose.pasteAndSubmit")}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="agent-session-compose-trigger"
              onClick={() => setComposeOpen(true)}
            >
              <ActionIcon name="edit" />
              <span>{t("agentsWorkspace.cliCompose.toggle")}</span>
              {composeDraft.trim() && (
                <span className="agent-session-compose-draft-dot" aria-hidden="true" />
              )}
            </button>
          )}
        </div>
      )}
      {inputPaused && status === "running" && !terminalBlocked && <TerminalInputPausedBanner onResume={() => {
        if (inputWriterRef.current?.resume()) {
          setInputPaused(false);
          terminalRef.current?.focus();
        }
      }} />}
      {terminalBlocked ? (
        <div className="agent-session-overlay" role="status">
          <span>
            {offlineMode
              ? t("settings.modelConnections.offlineWarning")
              : t("agentsWorkspace.remoteAiBlockedPolicy")}
          </span>
        </div>
      ) : (status === "exited" || status === "error") && (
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
      {paneMenu && visible && (
        <SchemaObjectMenu
          x={paneMenu.x}
          y={paneMenu.y}
          name={t("terminal.title")}
          showName={false}
          actions={menuActions}
          onClose={(restoreFocus) => {
            setPaneMenu(null);
            if (restoreFocus) terminalRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}
