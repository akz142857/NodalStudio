import { createTerminalOutputAcks } from "./terminal-output";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent } from "react";
import type { IMarker, Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import { Button } from "../../design-system/Button";
import { useEventTranslator, useI18n } from "../../i18n";
import type { CodeFileOpenRequest } from "../../platform/code-review";
import type { TerminalSettings } from "../../platform/settings-types";
import type {
  PrivilegeFillResult,
  PrivilegeSecretKind,
  PrivilegeSecretStatus,
} from "../../platform/ops";
import { parseTerminalError, type SshRttSnapshot, type TerminalDisconnectReason, type TerminalPlatform, type TerminalSessionKind, type TerminalStreamEvent } from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";
import { SCOPED_SELECT_ALL_EVENT } from "../editor-selection";
import { codeFileType, fileExtension, isMarkdownPreviewable } from "../code-view/code-review-file-types";
import { stripTerminalControlChars } from "../agents/renderer";
import { formatAttachmentsForPrompt, MAX_TERMINAL_EVIDENCE_CHARS, type TerminalAgentHandoffPayload } from "../agents/agent-draft-attachments";
import { terminalEvidence } from "./terminal-evidence";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { formatCommandShortcut, matchesCodeShortcut, shortcutDigit, commandBracketDirection, tabIndexShortcutDigit, terminalNewTabShortcut, usesAppleKeyboard } from "../command-shortcuts";
import { createTerminalCommandHistory, type TerminalCommandSummary } from "./terminal-command-history";
import { createTerminalCopyMode, type CopyModeMotion } from "./terminal-copy-mode";
import { formatDroppedLocalPaths, subscribeTerminalDrop } from "./terminal-drop";
import { detectPrivilegePromptKind, looksLikePrivilegePrompt, type PaneSyncStatus } from "./terminal-sync-groups";
import { findUnixTimestampAtColumn } from "./terminal-timestamp-hover";
import { TerminalInlineAiOverlay } from "./TerminalInlineAiOverlay";
import { createTerminalInputWriter, hasActiveTerminalComposition, listenForTerminalInput, terminalCompositionKeyResult, terminalFallbackKey } from "./terminal-input";
import { attachTerminalInputPerf } from "./terminal-input-perf";
import {
  createLocalPreviewStreamScanner,
  localPreviewPortsStore,
} from "./terminal-preview-ports";
import { attachTerminalLinks, type TerminalLinkContext, type TerminalLinkHit } from "./terminal-links";
import { attachTerminalContextClick, attachTerminalPointerCopy, readTerminalClipboard, registerTerminalProgramClipboard, terminalPasteNeedsReview, terminalPasteSnapshot, writeTerminalClipboard, type TerminalClipboardSnapshot } from "./terminal-clipboard";
import { applyOsc6, parseOsc777, parseOsc9, type Osc6RgbState } from "./terminal-osc";
import { terminalCellAtPoint, terminalLinkAtPoint, terminalPathAtPoint, terminalTextAtRow, type TerminalPath } from "./terminal-paths";
import { applyTerminalSettings, applyTerminalTheme, attachTerminalWebgl, createTerminalInstance, recentTerminalOutput } from "./terminal-xterm-core";
import { parseOsc7Path } from "./terminal-tree";
import { useRegisterTerminalFocusTarget } from "./terminal-focus-bridge";
import { TerminalInputPausedBanner } from "./TerminalInputPausedBanner";
import { PreviousSshOutput, SshReconnectCountdown } from "./TerminalSshRecovery";
import { confirmedSshNetworkLoss } from "./terminal-ssh-reconnect";
import { TerminalPasteReview, type TerminalPasteChoice } from "./TerminalPasteReview";
import type {
  FocusDirection,
  SplitSide,
  TerminalPaneController,
  TerminalPaneModel,
} from "./terminal-types";

export interface TerminalHostActions {
  onCloseActive: () => void;
  onSplit?: (paneId: string, side: SplitSide) => void;
  onRenameActiveTab?: () => void;
  onCycleTab: (delta: 1 | -1) => void;
  onSelectTabByIndex?: (index: number, selectLastIfFewer?: boolean) => void;
  onFocusAdjacent: (direction: FocusDirection) => void;
  onToggleZoom: (paneId: string) => void;
  onOpenCommandPalette?: () => void;
}

export interface TerminalCodeNavigation {
  projectId: string;
  resolve: (path: TerminalPath, cwd?: string) => Promise<CodeFileOpenRequest | undefined>;
  open: (target: CodeFileOpenRequest) => void;
}

const additionalCodeExtensions = new Set([
  "bash", "css", "fish", "kt", "kts", "lua", "ps1", "rb", "scala", "scss", "sh", "toml", "vue", "xml", "zsh",
]);

function isCodeFile(path: string) {
  return Boolean(codeFileType(path) || additionalCodeExtensions.has(fileExtension(path))
    || /(?:^|[/\\])(?:Dockerfile|Makefile)(?:\.[^/\\]+)?$/iu.test(path));
}

function currentPrivilegePrompt(term: Terminal) {
  const buffer = term.buffer.active;
  if (buffer.type === "normal") {
    return detectPrivilegePromptKind(buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true));
  }
}

export interface TerminalPaneProps {
  api: TerminalPlatform;
  pane: TerminalPaneModel;
  settings: TerminalSettings;
  colorMode?: "light" | "dark";
  visible: boolean;
  isActive: boolean;
  isSplit: boolean;
  isZoomed: boolean;
  isProduction?: boolean;
  shellReconnectTarget?: string;
  privilegeStatus?: PrivilegeSecretStatus;
  onFillPrivilegeSecret?: (sessionId: string, kind: PrivilegeSecretKind) => Promise<PrivilegeFillResult | undefined>;
  onOpenPrivilegeSettings?: () => void;
  onOpenHostKeyCheck?: () => void;
  onInspectFailure?: () => void;
  searchOpen: boolean;
  codeNavigation?: TerminalCodeNavigation;
  onOpenMarkdown?: (target: CodeFileOpenRequest) => void;
  onSendToAgent?: (prompt: string, notice?: string) => boolean | void;
  onSendAttachmentToAgent?: (payload: TerminalAgentHandoffPayload) => boolean | void;
  inlineAiOffline?: boolean;
  onOpenAiSettings?: () => void;
  onCommandHistoryChange?: (paneId: string) => void;
  hostActions: TerminalHostActions;
  registerController: (paneId: string, controller: TerminalPaneController | null) => void;
  onFocusPane: (paneId: string) => void;
  onUpdatePane: (paneId: string, patch: Partial<TerminalPaneModel>) => void;
  onPaneAttention: (paneId: string) => void;
  onPaneActivity?: (paneId: string) => void;
  onNotify?: (message: string) => void;
  onUploadFiles?: () => void;
  onDropUploadToCwd?: (token: string | null) => void;
  remoteTransferInProgress?: boolean;
  syncStatus?: PaneSyncStatus;
  onToggleSyncIsolated?: (paneId: string, isolated: boolean, reason?: "writeFailure") => void;
  onLeaveSyncGroup?: (paneId: string) => void;
  onBroadcastInput?: (paneId: string, data: string) => (() => void) | undefined;
  onPaneExit: (paneId: string, exitCode: number | null, signal: string | undefined, livedMs: number) => void;
  onClosePane: (paneId: string) => void;
  onRestartPane: (paneId: string) => void;
  onSearchOpenChange: (paneId: string, open: boolean) => void;
}

export function TerminalPane({
  api,
  pane,
  settings,
  colorMode,
  visible,
  isActive,
  isSplit,
  isZoomed,
  isProduction = false,
  shellReconnectTarget,
  privilegeStatus,
  onFillPrivilegeSecret,
  onOpenPrivilegeSettings,
  onOpenHostKeyCheck,
  onInspectFailure,
  searchOpen,
  codeNavigation,
  onOpenMarkdown,
  onSendToAgent,
  onSendAttachmentToAgent,
  inlineAiOffline,
  onOpenAiSettings,
  onCommandHistoryChange,
  hostActions,
  registerController,
  onFocusPane,
  onUpdatePane,
  onPaneAttention,
  onPaneActivity,
  onNotify,
  onUploadFiles,
  onDropUploadToCwd,
  remoteTransferInProgress,
  syncStatus,
  onToggleSyncIsolated,
  onLeaveSyncGroup,
  onBroadcastInput,
  onPaneExit,
  onClosePane,
  onRestartPane,
  onSearchOpenChange,
}: TerminalPaneProps) {
  const { t } = useI18n();
  const eventT = useEventTranslator(t);
  const remote = Boolean(pane.sshHostId || pane.sessionKind === "ssh");
  const classifyPaste = useCallback((text: string) => api.classifyCommand!(text, remote, isProduction),
    [api, remote, isProduction]);
  const target = remote ? pane.sshHostName || pane.shellName || "SSH"
    : t("terminal.identity.local", { value0: pane.shellName || t("terminal.detailsLocalShell") });
  const targetLabel = remote ? t("terminal.identity.remote", { value0: target }) : target;
  const hostRef = useRef<HTMLDivElement>(null);
  useRegisterTerminalFocusTarget(hostRef, {
    terminalId: pane.sessionId ?? pane.paneId,
    sessionId: pane.sessionId,
    interactive: visible && isActive && pane.status === "running" && Boolean(pane.sessionId),
  });
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const webglAddonRef = useRef<{ dispose: () => void } | null>(null);
  const commandHistoryRef = useRef<ReturnType<typeof createTerminalCommandHistory> | null>(null);
  const linksRef = useRef<ReturnType<typeof attachTerminalLinks>>(undefined);
  const returnViewportRef = useRef<IMarker>(undefined);
  const copyModeRef = useRef<ReturnType<typeof createTerminalCopyMode>>(undefined);
  const copyBarRef = useRef<HTMLDivElement>(null);
  const sessionIdRef = useRef<string | undefined>(undefined);
  const inputWriterRef = useRef<ReturnType<typeof createTerminalInputWriter> | null>(null);
  const sessionKindRef = useRef<TerminalSessionKind | undefined>(pane.sessionKind);
  const screenshotUploadRef = useRef(false);
  const lastSentSizeRef = useRef<{ sessionId: string; cols: number; rows: number } | null>(null);
  const fontSizeDeltaRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const selectingFindMatchRef = useRef(false);
  const activeRef = useRef(visible && isActive);
  const focusVersion = useRef(0);
  const allowedProgramClipboardRef = useRef<string | undefined>(undefined);
  const programCopyRef = useRef<{ sessionId: string; text: string; expiresAt: number; copying?: boolean }>(undefined);
  const [allowProgramClipboard, setAllowProgramClipboard] = useState(false);
  const notifyClipboard = useCallback((ok: boolean, program = false) => {
    if (!ok) onNotify?.(eventT("terminal.copyMode.failed"));
    else if (program) onNotify?.(eventT("terminal.clipboard.programCopied"));
  }, [eventT, onNotify]);
  const copyText = useCallback((text: string | undefined) => {
    if (text) void writeTerminalClipboard(text, api).then((ok) => notifyClipboard(ok));
  }, [api, notifyClipboard]);
  const currentProgramCopy = useCallback(() => {
    const pending = programCopyRef.current;
    if (!pending || !activeRef.current || pending.sessionId !== sessionIdRef.current || Date.now() >= pending.expiresAt) return;
    return pending;
  }, []);
  const offerProgramCopy = useCallback((text: string) => {
    const sessionId = sessionIdRef.current;
    if (!sessionId || !activeRef.current) return;
    programCopyRef.current = { sessionId, text, expiresAt: Date.now() + 30_000 };
  }, []);
  const copyProgramSelection = useCallback((pending: NonNullable<typeof programCopyRef.current>) => {
    if (currentProgramCopy() !== pending) {
      onNotify?.(eventT("terminal.clipboard.programCopyExpired"));
      return;
    }
    if (pending.copying) return;
    pending.copying = true;
    void writeTerminalClipboard(pending.text, api).then((ok) => {
      pending.copying = false;
      if (ok && programCopyRef.current === pending) programCopyRef.current = undefined;
      notifyClipboard(ok);
    });
  }, [api, currentProgramCopy, eventT, notifyClipboard, onNotify]);

  function localLinkContext(hit: TerminalLinkHit) {
    if (hit.reference.kind !== "path") return;
    const kind = sessionKindRef.current;
    const sessionId = sessionIdRef.current;
    if (!visible || !sessionId || pane.sshHostId || (kind !== "local" && kind !== "sandboxLocal")) return;
    const { row, column, length, reference: { path } } = hit;
    const homeOrAbsolute = path.absolute || /^~(?:[/\\]|$)/u.test(path.path);
    const history = commandHistoryRef.current;
    const cwd = homeOrAbsolute ? undefined : history?.cwdAt(row, column, length) ?? history?.liveCwdAt(row, column, length);
    if (!homeOrAbsolute && !cwd) return;
    return { sessionId, cwd, path };
  }

  const performLinkAction = useEffectEvent((sessionId: string | undefined, open: () => void) => {
    if (visible && sessionIdRef.current === sessionId) open();
  });

  const openCodeFile = useEffectEvent((target: CodeFileOpenRequest) => {
    if (codeNavigation?.projectId === target.projectId) codeNavigation.open(target);
  });

  const openMarkdown = useEffectEvent((target: CodeFileOpenRequest) => {
    if (!visible || !onOpenMarkdown || target.projectId !== codeNavigation?.projectId) return;
    const term = terminalRef.current;
    if (!term) return;
    const buffer = term.buffer.active;
    returnViewportRef.current?.dispose();
    returnViewportRef.current = buffer.type === "normal" ? term.registerMarker(buffer.viewportY - buffer.baseY - buffer.cursorY) : undefined;
    onOpenMarkdown(target);
  });

  const linkContext = useEffectEvent((hit: TerminalLinkHit): TerminalLinkContext | undefined => {
    if (!visible) return;
    const sessionId = sessionIdRef.current;
    if (hit.reference.kind === "url") {
      const { url } = hit.reference;
      const open = () => performLinkAction(sessionId, () => { void api.openUrl(url).catch(() => {}); });
      return { key: url, resolve: () => Promise.resolve(open) };
    }
    const local = localLinkContext(hit);
    if (!local) return;
    const { path, cwd } = local;
    return {
      key: JSON.stringify([sessionId, codeNavigation?.projectId, cwd, path.path, path.line, path.column]),
      resolve: async () => {
        const native = await api.resolveLocalPath?.(local.sessionId, path.path, cwd).catch(() => null);
        const filename = native?.path ?? path.path;
        const markdown = isMarkdownPreviewable(filename);
        if (codeNavigation && (!native || native.kind === "file") && (markdown || isCodeFile(filename))) {
          const target = await codeNavigation.resolve(native ? { ...path, path: filename, absolute: true } : path, native ? undefined : cwd)
            .catch(() => undefined);
          if (target) return () => performLinkAction(local.sessionId, () => {
            if (markdown && onOpenMarkdown) openMarkdown(target);
            else openCodeFile(target);
          });
        }
        if (native) return () => performLinkAction(local.sessionId, () => {
          void api.openLocalPath?.(local.sessionId, native.path).catch(() => {});
        });
      },
    };
  });

  const pasteQueue = useRef({ tail: Promise.resolve(), pending: 0 });
  const screenshotAbortRef = useRef<AbortController | undefined>(undefined);
  const inputVersion = useRef(0);
  const lastImageVersion = useRef<number>(-1);
  const [imageNotice, setImageNotice] = useState<
    { kind: "uploading" | "cancelling" | "cancelled" | "format" | "size" | "clipboard" | "clipboardText" | "imageUnavailable" | "retryText" | "offline" | "queueFull" }
    | { kind: "failed"; detail: string }
  >();
  const [deferredImages, setDeferredImages] = useState<{ sessionId: string; paths: string[] }>();
  const pasteReviewSeq = useRef(0);
  const [pasteReview, setPasteReview] = useState<{ id: number; text: string; image: boolean }>();
  const [inlineAiContext, setInlineAiContext] = useState<{
    id: string;
    sessionId?: string;
    cwd?: string;
    readRecentError?: () => string | undefined;
    failed?: TerminalCommandSummary;
    errorTruncated?: boolean;
    selection?: string;
    selectionCommand?: TerminalCommandSummary;
  }>();
  const [sshRtt, setSshRtt] = useState<SshRttSnapshot | null>(null);
  const [privilegePromptKind, setPrivilegePromptKind] = useState<"sudo" | "totp" | null>(null);
  const privilegeFillPending = useRef<string | undefined>(undefined);
  const [privilegeFill, setPrivilegeFill] = useState<{ sessionId: string; kind: PrivilegeSecretKind; loading: boolean }>();
  const [previousSsh, setPreviousSsh] = useState<{ generation: number; output: string }>();
  const [retrySsh, setRetrySsh] = useState<{ generation: number; target: string; key: string; deadline: number }>();
  const autoRetryRef = useRef<{ generation: number; key: string }>(undefined);
  const unreadReportedRef = useRef(false);
  const privilegeEligibleRef = useRef(false);
  const pendingStartupCommandRef = useRef<string | undefined>(pane.pendingStartupCommand);
  const xtermScreenRef = useRef<HTMLElement | null>(null);
  const lastHoverCellRef = useRef<{ row: number; col: number } | null>(null);
  const [linePasteState, setLinePasteState] = useState<{ sent: number; total: number } | null>(null);
  const linePasteCancelRef = useRef<((notifyInterrupt: boolean) => void) | undefined>(undefined);
  const [dropOverlayActive, setDropOverlayActive] = useState(false);
  const [timestampTooltip, setTimestampTooltip] = useState<{
    raw: string;
    formattedLocal: string;
    isoUtc: string;
    x: number;
    y: number;
  } | null>(null);
  const timestampFrameRef = useRef<number>(0);
  const reconnectButtonRef = useRef<HTMLButtonElement>(null);
  const resolvePasteReview = useRef<((choice?: TerminalPasteChoice) => void) | undefined>(undefined);
  const finishPasteReview = useCallback((choice?: TerminalPasteChoice) => {
    const resolve = resolvePasteReview.current;
    resolvePasteReview.current = undefined;
    setPasteReview(undefined);
    resolve?.(choice);
    if (!choice && activeRef.current) {
      requestAnimationFrame(() => {
        if (activeRef.current) terminalRef.current?.focus();
      });
    }
  }, []);
  useLayoutEffect(() => {
    const active = visible && isActive;
    if (activeRef.current === active) return;
    activeRef.current = active;
    if (!active) {
      programCopyRef.current = undefined;
      linePasteCancelRef.current?.(true);
    }
    focusVersion.current++;
    if (!active && resolvePasteReview.current) finishPasteReview();
  }, [visible, isActive, finishPasteReview]);

  // OSC 133 A only identifies a prompt. It says nothing about text typed since then.
  const promptEdited = useRef(false);
  const updatePrompt = useCallback((edited: boolean) => {
    inputVersion.current++;
    promptEdited.current = edited;
    // An integrated shell can finish a line and print a new prompt before
    // the next scheduled write. Only user edits interrupt the reviewed batch.
    if (edited) linePasteCancelRef.current?.(true);
    setPrivilegePromptKind((prev) => (prev ? null : prev));
    setPrivilegeFill((prev) => (prev && !prev.loading ? undefined : prev));
  }, []);
  const markEdit = useCallback(() => updatePrompt(true), [updatePrompt]);
  const hasPendingInput = useCallback(() => promptEdited.current
    || pasteQueue.current.pending > 0 || Boolean(linePasteCancelRef.current), []);

  const startLineByLinePaste = useCallback((term: Terminal, rawText: string) => {
    linePasteCancelRef.current?.(false);
    const origin = inputWriterRef.current;
    const startFocus = focusVersion.current;
    const normalized = rawText.replace(/\r\n|\r/gu, "\n");
    const rawLines = normalized.split("\n");
    const hasTrailing = normalized.endsWith("\n");
    const lines = hasTrailing ? rawLines.slice(0, -1) : rawLines;
    if (lines.length === 0) return;

    let sent = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const total = lines.length;
    setLinePasteState({ sent: 0, total });

    const cancel = (notifyInterrupt: boolean) => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (linePasteCancelRef.current === cancel) {
        linePasteCancelRef.current = undefined;
      }
      setLinePasteState(null);
      if (notifyInterrupt && sent < total) {
        onNotify?.(eventT("terminal.pasteReview.lineByLineStopped", { sent, next: sent + 1 }));
      }
    };
    linePasteCancelRef.current = cancel;

    const sendNext = () => {
      if (stopped) return;
      const writer = inputWriterRef.current;
      if (!writer || writer !== origin || writer.paused || terminalRef.current !== term
        || !activeRef.current || startFocus !== focusVersion.current || currentPrivilegePrompt(term)) {
        cancel(true);
        return;
      }
      const line = lines[sent] ?? "";
      const isLast = sent === total - 1;
      const suffix = !isLast || hasTrailing ? "\r" : "";
      promptEdited.current = true;
      if (!writer.write(`${line}${suffix}`, () => {
        if (stopped) return;
        sent += 1;
        if (sent >= total) {
          cancel(false);
          return;
        }
        setLinePasteState({ sent, total });
        timer = setTimeout(sendNext, 100);
      })) cancel(true);
    };

    sendNext();
  }, [eventT, onNotify]);

  useEffect(() => () => {
    linePasteCancelRef.current?.(false);
    if (timestampFrameRef.current) cancelAnimationFrame(timestampFrameRef.current);
  }, []);
  const syncStatusRef = useRef(syncStatus);
  useLayoutEffect(() => { syncStatusRef.current = syncStatus; }, [syncStatus]);
  const isolateDraft = useCallback(() => {
    const status = syncStatusRef.current;
    if (status?.enabled && !status.isolated) isolateRef.current?.(paneIdRef.current, true);
  }, []);
  const insertImagePaths = useCallback((term: Terminal, paths: string[], manual = false) => {
    const separator = lastImageVersion.current === inputVersion.current ? " " : "";
    if (manual) markEdit();
    isolateDraft();
    promptEdited.current = true;
    term.paste(separator + paths.join(" "));
    lastImageVersion.current = inputVersion.current;
  }, [isolateDraft, markEdit]);
  const pasteFromClipboard = useCallback((nativeSnapshot?: TerminalClipboardSnapshot, source: "clipboard" | "inlineAi" = "clipboard") => {
    const term = terminalRef.current;
    const sessionId = sessionIdRef.current;
    const writer = inputWriterRef.current;
    if (!term || !sessionId || !writer || writer.paused || !activeRef.current) return;
    linePasteCancelRef.current?.(true);
    const withImages = screenshotUploadRef.current && typeof api.uploadScreenshot === "function";
    const revision = writer.revision;
    const version = inputVersion.current;
    const targetVersion = focusVersion.current;
    const queue = pasteQueue.current;
    const current = () => pasteQueue.current === queue && inputWriterRef.current === writer
      && writer.revision === revision && sessionIdRef.current === sessionId;
    const stillTargeted = () => activeRef.current && focusVersion.current === targetVersion;
    if (queue.pending >= 8) {
      setImageNotice({ kind: "queueFull" });
      return;
    }
    // Start the single clipboard read inside its user gesture. Consume snapshots in gesture order.
    const snapshot = nativeSnapshot ?? readTerminalClipboard(withImages).catch(() => undefined);
    if (queue.pending === 0) setImageNotice(undefined);
    queue.pending++;
    const paste = async () => {
      if (!current() || !stillTargeted()) return;
      const content = await snapshot;
      if (!current() || !stillTargeted()) return;
      if (!content?.text && !content?.image) {
        setImageNotice({
          kind: content?.imageUnavailable ? "imageUnavailable" : withImages ? "clipboard" : "clipboardText",
        });
        return;
      }
      const { text, image } = content;
      let choice: TerminalPasteChoice | undefined = text ? { kind: "text", text } : { kind: "image" };
      const reviewed = Boolean(text && (image || terminalPasteNeedsReview(text, term)));
      if (reviewed && text) {
        if (inputVersion.current !== version) {
          setImageNotice({ kind: "retryText" });
          return;
        }
        choice = await new Promise<TerminalPasteChoice | undefined>((resolve) => {
          resolvePasteReview.current = resolve;
          pasteReviewSeq.current += 1;
          setPasteReview({ id: pasteReviewSeq.current, text, image: Boolean(image) });
        });
        if (!current() || !stillTargeted()) return;
      }
      if (choice?.kind === "text" && choice.text) {
        if (inputVersion.current !== version) {
          setImageNotice({ kind: "retryText" });
          return;
        }
        // Earlier pastes in this queue are already in gesture order. Only edits
        // outside the queue invalidate the following snapshots.
        if (linePasteCancelRef.current || (reviewed && currentPrivilegePrompt(term))) {
          setImageNotice({ kind: "retryText" });
          return;
        }
        // An AI suggestion belongs to its original pane, including the next Return.
        if (reviewed || source === "inlineAi") isolateDraft();
        lastImageVersion.current = -1;
        promptEdited.current = true;
        if (choice.mode === "lineByLine") {
          startLineByLinePaste(term, choice.text);
        } else {
          term.paste(choice.text);
        }
        term.focus();
        return;
      }
      if (choice?.kind !== "image" || !image || !withImages || !api.uploadScreenshot) return;
      if (image.type !== "image/png" && image.type !== "image/jpeg") {
        setImageNotice({ kind: "format" });
        return;
      }
      if (!image.size || image.size > 16 * 1024 * 1024) {
        setImageNotice({ kind: "size" });
        return;
      }
      const abort = new AbortController();
      screenshotAbortRef.current = abort;
      setImageNotice({ kind: "uploading" });
      try {
        const bytes = new Uint8Array(await image.arrayBuffer());
        if (!current() || !stillTargeted()) return;
        abort.signal.throwIfAborted();
        const path = await api.uploadScreenshot(sessionId, bytes, abort.signal);
        if (!current()) return;
        if (!abort.signal.aborted && stillTargeted() && inputVersion.current === version) {
          insertImagePaths(term, [path]);
        } else {
          setDeferredImages((previous) => ({
            sessionId, paths: previous?.sessionId === sessionId ? [...previous.paths, path] : [path],
          }));
        }
      } catch (error) {
        if (!abort.signal.aborted) throw error;
        if (current()) setImageNotice({ kind: "cancelled" });
      } finally {
        if (screenshotAbortRef.current === abort) screenshotAbortRef.current = undefined;
        if (current()) setImageNotice((notice) =>
          notice?.kind === "uploading" || notice?.kind === "cancelling" ? undefined : notice);
      }
    };
    queue.tail = queue.tail.then(paste).catch((error: unknown) => {
      if (!current()) return;
      const parsed = parseTerminalError(error);
      if (parsed.code === "OFFLINE") {
        pasteQueue.current = { tail: Promise.resolve(), pending: 0 };
        setImageNotice({ kind: "offline" });
      } else {
        setImageNotice({ kind: "failed", detail: parsed.message });
      }
    }).finally(() => {
      queue.pending--;
    });
  }, [api, insertImagePaths, isolateDraft, startLineByLinePaste]);

  const sendResizeIfChanged = useCallback(
    (sid: string | undefined, cols: number, rows: number) => {
      if (!sid || cols <= 1 || rows <= 1) return;
      const prev = lastSentSizeRef.current;
      if (prev && prev.sessionId === sid && prev.cols === cols && prev.rows === rows) return;
      lastSentSizeRef.current = { sessionId: sid, cols, rows };
      void api.resize(sid, cols, rows).catch(() => {
        if (lastSentSizeRef.current?.sessionId === sid) {
          lastSentSizeRef.current = null;
        }
      });
    },
    [api],
  );

  const [searchQuery, setSearchQuery] = useState("");
  const [inputPaused, setInputPaused] = useState<false | "failed" | "overflow">(false);
  const writable = !inputPaused && pane.status === "running"
    && (!remote || !pane.connectionState || ["active", "connecting", "unverified"].includes(pane.connectionState));
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [matchStatus, setMatchStatus] = useState<{ index: number; count: number } | null>(null);
  const [invalidRegex, setInvalidRegex] = useState(false);
  const [findMatch, setFindMatch] = useState<string>();
  const [copyModeActive, setCopyModeActive] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<"copied" | "failed" | "empty">();
  const [paneMenu, setPaneMenu] = useState<{
    x: number; y: number; selection: string; path?: TerminalPath; canResolveCodeFile: boolean; codeFile?: CodeFileOpenRequest;
    selectionCwd?: string;
    lineText?: string;
    programCopy?: NonNullable<typeof programCopyRef.current>;
    canStartCopyMode: boolean;
    commandActions?: {
      previous: boolean;
      next: boolean;
      copy: boolean;
      targetCommand?: TerminalCommandSummary;
      isLatestTarget?: boolean;
    };
  } | null>(null);

  const hostActionsRef = useRef(hostActions);
  const settingsRef = useRef(settings);
  const onUpdatePaneRef = useRef(onUpdatePane);
  const onPaneAttentionRef = useRef(onPaneAttention);
  const onPaneActivityRef = useRef(onPaneActivity);
  const onBroadcastInputRef = useRef(onBroadcastInput);
  const isolateRef = useRef(onToggleSyncIsolated);
  const onNotifyRef = useRef(onNotify);
  const suppressedSecretPromptRef = useRef(false);
  const onPaneExitRef = useRef(onPaneExit);
  const onFocusPaneRef = useRef(onFocusPane);
  const onSearchOpenChangeRef = useRef(onSearchOpenChange);
  const onCommandHistoryChangeRef = useRef(onCommandHistoryChange);
  useLayoutEffect(() => {
    onCommandHistoryChangeRef.current = onCommandHistoryChange;
  }, [onCommandHistoryChange]);
  const paneIdRef = useRef(pane.paneId);
  const stopCopyMode = useCallback((restoreFocus: boolean) => {
    const copyMode = copyModeRef.current;
    if (!copyMode) return;
    const returnToTerminal = restoreFocus && copyBarRef.current?.contains(document.activeElement);
    copyModeRef.current = undefined;
    copyMode.dispose();
    setCopyModeActive(false);
    if (returnToTerminal) terminalRef.current?.focus();
  }, []);
  const clearTerminal = useCallback(() => {
    programCopyRef.current = undefined;
    stopCopyMode(false);
    commandHistoryRef.current?.clear();
    terminalRef.current?.clear();
    onUpdatePaneRef.current(paneIdRef.current, { lastCommandExitCode: undefined });
  }, [stopCopyMode]);
  const resetTerminal = useCallback(() => {
    programCopyRef.current = undefined;
    stopCopyMode(false);
    commandHistoryRef.current?.clear();
    terminalRef.current?.reset();
    onUpdatePaneRef.current(paneIdRef.current, { lastCommandExitCode: undefined });
  }, [stopCopyMode]);

  useEffect(() => {
    hostActionsRef.current = hostActions;
    settingsRef.current = settings;
    onUpdatePaneRef.current = onUpdatePane;
    onPaneAttentionRef.current = onPaneAttention;
    onPaneActivityRef.current = onPaneActivity;
    onBroadcastInputRef.current = onBroadcastInput;
    isolateRef.current = onToggleSyncIsolated;
    onNotifyRef.current = onNotify;
    onPaneExitRef.current = onPaneExit;
    onFocusPaneRef.current = onFocusPane;
    onSearchOpenChangeRef.current = onSearchOpenChange;
    paneIdRef.current = pane.paneId;
    privilegeEligibleRef.current = Boolean(
      onFillPrivilegeSecret && (privilegeStatus?.hasSudo || privilegeStatus?.hasTotp),
    );
    pendingStartupCommandRef.current = pane.pendingStartupCommand;
    if (isActive && visible) {
      unreadReportedRef.current = false;
    }
  }, [hostActions, isActive, onBroadcastInput, onToggleSyncIsolated, onFillPrivilegeSecret, onFocusPane, onNotify, onPaneActivity, onPaneAttention, onPaneExit, onSearchOpenChange, onUpdatePane, pane.paneId, pane.pendingStartupCommand, privilegeStatus?.hasSudo, privilegeStatus?.hasTotp, settings, visible]);

  const openInlineAi = useCallback(() => {
    const term = terminalRef.current;
    const history = commandHistoryRef.current;
    const selection = term?.hasSelection() ? term.getSelection().trim() : undefined;
    const failed = history?.latestFailedCommand();
    const sessionId = sessionIdRef.current;
    setInlineAiContext({
      id: crypto.randomUUID(),
      sessionId,
      cwd: pane.cwd,
      selection,
      selectionCommand: selection ? history?.commandForSelection() : undefined,
      failed,
      readRecentError: failed && history ? () => {
        if (sessionIdRef.current !== sessionId || commandHistoryRef.current !== history) return undefined;
        const read = history.readCommandOutput(failed.id, { maxChars: MAX_TERMINAL_EVIDENCE_CHARS });
        if (read.ok && read.omittedLines) setInlineAiContext(current =>
          current?.failed === failed ? { ...current, errorTruncated: true } : current);
        return read.ok ? read.text : undefined;
      } : undefined,
    });
  }, [pane.cwd]);
  const openInlineAiRef = useRef(openInlineAi);
  useLayoutEffect(() => {
    openInlineAiRef.current = openInlineAi;
  }, [openInlineAi]);

  if (inlineAiContext && (!visible || !isActive || inlineAiContext.sessionId !== pane.sessionId || inlineAiContext.cwd !== pane.cwd)) {
    setInlineAiContext(undefined);
  }

  // Live SSH RTT sampler (10s interval when visible & running; paused when hidden)
  const rttEligible = Boolean(
    remote
    && visible
    && pane.status === "running"
    && pane.sshChannelAvailable
    && pane.sessionId
    && typeof api.measureSshRtt === "function",
  );
  useEffect(() => {
    if (!rttEligible || !pane.sessionId || typeof api.measureSshRtt !== "function") return;
    const sid = pane.sessionId;
    const measure = api.measureSshRtt;
    let disposed = false;
    const sample = () => {
      void measure(sid).then((snap) => {
        if (!disposed) setSshRtt(snap);
      }).catch(() => {});
    };
    const initialTimer = window.setTimeout(sample, 1_500);
    const interval = window.setInterval(sample, 10_000);
    return () => {
      disposed = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [api.measureSshRtt, pane.sessionId, rttEligible]);

  // Capture the destination once, without restarting a live shell on preference changes.
  const reconnectTarget = useEffectEvent(() => shellReconnectTarget);
  if (retrySsh && (retrySsh.generation !== pane.restartNonce || retrySsh.target !== shellReconnectTarget)) {
    setRetrySsh(undefined);
  }
  const copyRecentOutput = (output?: string) => {
    if (!output) {
      onNotify?.(t("terminal.noRecentOutput"));
      return;
    }
    void writeTerminalClipboard(output, api).then((ok) => {
      onNotify?.(eventT(ok ? "terminal.copiedRecentOutput" : "terminal.copyMode.failed"));
    });
  };

  const isDisconnectedPlaceholder = pane.status === "disconnected";

  // Native file drag-and-drop directly onto the terminal canvas:
  // Local PTY -> POSIX shell-quoted paths inserted at cursor.
  // SSH PTY -> upload directly to the terminal's current working directory (rename on conflict).
  const dropEligible = Boolean(
    api.remoteTransfers
    && visible
    && pane.status === "running"
    && !isDisconnectedPlaceholder
    && (remote ? Boolean(onDropUploadToCwd) : typeof api.remoteTransfers.consumeLocalDrop === "function"),
  );
  useEffect(() => {
    const transfers = api.remoteTransfers;
    if (!transfers || !dropEligible) return;

    let disposed = false;

    const hitsTerminalHost = (x: number, y: number): boolean => {
      const container = hostRef.current;
      if (!container) return false;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !container.contains(hit)) return false;
      if (hit.closest(".terminal-remote-files-tree")) return false;
      return true;
    };

    const unsubscribe = subscribeTerminalDrop(transfers, (event) => {
      if (disposed) return;
      if (event.type === "leave") {
        setDropOverlayActive(false);
        return;
      }
      const inside = hitsTerminalHost(event.x, event.y);
      if (event.type === "over") {
        setDropOverlayActive((prev) => (prev === inside ? prev : inside));
        return;
      }
      setDropOverlayActive(false);
      if (!inside) return;
      onFocusPaneRef.current(paneIdRef.current);
      if (remote) {
        onDropUploadToCwd?.(event.token);
        return;
      }
      if (!event.token || typeof transfers.consumeLocalDrop !== "function") {
        onNotify?.(eventT("terminal.drop.localFailed"));
        return;
      }
      const origin = inputWriterRef.current;
      const revision = origin?.revision;
      const version = inputVersion.current;
      const sid = sessionIdRef.current;
      void transfers.consumeLocalDrop(event.token).then((paths) => {
        if (disposed) return;
        const formatted = formatDroppedLocalPaths(paths);
        const term = terminalRef.current;
        const writer = inputWriterRef.current;
        if (!formatted || !term || !writer || writer.paused || writer !== origin || writer.revision !== revision
          || !sid || sid !== sessionIdRef.current || inputVersion.current !== version
          || !activeRef.current || currentPrivilegePrompt(term)) {
          onNotify?.(eventT("terminal.drop.localFailed"));
          return;
        }
        markEdit();
        isolateDraft();
        term.paste(formatted);
        term.focus();
      }).catch(() => {
        if (!disposed) onNotify?.(eventT("terminal.drop.localFailed"));
      });
    });

    return () => {
      disposed = true;
      unsubscribe();
      setDropOverlayActive(false);
    };
  }, [api.remoteTransfers, dropEligible, eventT, isolateDraft, markEdit, onDropUploadToCwd, onNotify, remote]);

  useEffect(() => {
    if (!isDisconnectedPlaceholder) return;
    registerController(pane.paneId, {
      focus: () => reconnectButtonRef.current?.focus(),
      fit: () => {},
      clear: () => {},
      copySelection: () => false,
      pasteText: () => {},
      selectAll: () => {},
      openSearch: () => {},
    });
    return () => registerController(pane.paneId, null);
  }, [isDisconnectedPlaceholder, pane.paneId, registerController]);

  useEffect(() => {
    if (isDisconnectedPlaceholder) return;
    const container = hostRef.current;
    if (!container) return;
    promptEdited.current = false;
    setInputPaused(false);
    setImageNotice(undefined);
    setDeferredImages(undefined);
    allowedProgramClipboardRef.current = undefined;
    programCopyRef.current = undefined;
    setAllowProgramClipboard(false);
    pasteQueue.current = { tail: Promise.resolve(), pending: 0 };
    lastImageVersion.current = -1;

    const apple = usesAppleKeyboard();
    const initialSettings = settingsRef.current;
    const { term, fitAddon, searchAddon } = createTerminalInstance(
      container,
      initialSettings,
      fontSizeDeltaRef.current,
      undefined,
      false,
    );

    terminalRef.current = term;
    fitRef.current = fitAddon;
    searchRef.current = searchAddon;

    const disposables: { dispose: () => void }[] = [];
    const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
    const syncGridSize = () => {
      const width = Number.parseFloat(screen?.style.width ?? "");
      if (width > 0 && term.cols > 0) {
        // Round away subpixel variation when the fit addon changes column count.
        onUpdatePaneRef.current(paneIdRef.current, { cellWidth: Math.round(width / term.cols * 4) / 4 });
      }
      // Both xterm renderers set the screen's inline height to the rendered grid height.
      const height = Number.parseFloat(screen?.style.height ?? "");
      if (height > 0 && term.rows > 0) {
        container.style.setProperty("--terminal-row-height", `${height / term.rows}px`);
      }
    };
    if (screen) {
      syncGridSize();
      const screenObserver = new MutationObserver(syncGridSize);
      screenObserver.observe(screen, { attributes: true, attributeFilter: ["style"] });
      disposables.push({ dispose: () => {
        screenObserver.disconnect();
        container.style.removeProperty("--terminal-row-height");
      } });
    }
    disposables.push(attachTerminalContextClick(container, apple));
    const history = createTerminalCommandHistory(
      term,
      (lastCommandExitCode) => {
        onUpdatePaneRef.current(paneIdRef.current, { lastCommandExitCode });
      },
      () => {
        onCommandHistoryChangeRef.current?.(paneIdRef.current);
      },
    );
    commandHistoryRef.current = history;
    const links = attachTerminalLinks(container, term, apple, linkContext);
    linksRef.current = links;
    if (links) {
      term.options.linkHandler = links.oscLinkHandler;
      disposables.push(links);
    }
    function validateCopyMode() {
      if (copyModeRef.current && !copyModeRef.current.isValid()) stopCopyMode(true);
    }
    disposables.push(term.buffer.onBufferChange(() => {
      programCopyRef.current = undefined;
      markEdit();
      history.changeBuffer();
      stopCopyMode(true);
    }));
    disposables.push(term.onResize(({ cols }) => {
      syncGridSize();
      history.resize(cols);
      setFindMatch(undefined);
      validateCopyMode();
    }));
    disposables.push(term.onScroll(validateCopyMode));
    let privilegeCheckTimer: ReturnType<typeof setTimeout> | undefined;
    disposables.push(term.onWriteParsed(() => {
      validateCopyMode();
      // Zero-overhead fast path: skip all timers, buffer reads, and regexes when no privilege secrets exist.
      if (!privilegeEligibleRef.current) return;
      if (privilegeCheckTimer !== undefined) return;
      privilegeCheckTimer = setTimeout(() => {
        privilegeCheckTimer = undefined;
        const kind = currentPrivilegePrompt(term) ?? null;
        setPrivilegePromptKind((prev) => {
          if (prev !== kind) setPrivilegeFill((fill) => (fill && !fill.loading ? undefined : fill));
          return prev === kind ? prev : kind;
        });
      }, 150);
    }));
    disposables.push({
      dispose: () => {
        if (privilegeCheckTimer !== undefined) {
          clearTimeout(privilegeCheckTimer);
          privilegeCheckTimer = undefined;
        }
        xtermScreenRef.current = null;
        lastHoverCellRef.current = null;
      },
    });
    disposables.push(term.parser.registerOscHandler(133, (payload) => {
      if (history.accept(payload) === "primaryPrompt") updatePrompt(false);
      return true;
    }));
    disposables.push(term.parser.registerEscHandler({ final: "c" }, () => {
      stopCopyMode(true);
      setFindMatch(undefined);
      setPaneMenu(null);
      history.clear();
      onUpdatePaneRef.current(paneIdRef.current, { lastCommandExitCode: undefined });
      return false;
    }));

    const sanitizeOscTitle = (raw: string): string | undefined => {
      let cleaned = "";
      for (const ch of raw) {
        const code = ch.charCodeAt(0);
        if (code >= 0x20 && (code < 0x7f || code > 0x9f)) {
          cleaned += ch;
          if (cleaned.length >= 256) break;
        }
      }
      return cleaned.trim() || undefined;
    };

    disposables.push(
      term.onTitleChange((title) => {
        onUpdatePaneRef.current(paneIdRef.current, { oscTitle: sanitizeOscTitle(title) });
      }),
    );

    // OSC 1: iTerm2 / xterm tab icon title
    disposables.push(
      term.parser.registerOscHandler(1, (payload) => {
        onUpdatePaneRef.current(paneIdRef.current, { oscTitle: sanitizeOscTitle(payload) });
        return true;
      }),
    );

    // OSC 6: iTerm2 dynamic tab color
    let osc6State: Osc6RgbState = {};
    disposables.push(
      term.parser.registerOscHandler(6, (payload) => {
        const result = applyOsc6(payload, osc6State);
        if (!result) return false;
        osc6State = result.next;
        if (result.color !== undefined) {
          onUpdatePaneRef.current(paneIdRef.current, {
            oscColor: result.color ?? undefined,
          });
        }
        return true;
      }),
    );

    // OSC 7: standard working directory reporting
    let lastCwdReport: { path: string } | undefined;
    disposables.push(
      term.parser.registerOscHandler(7, (payload) => {
        const kind = sessionKindRef.current;
        const parsed = parseOsc7Path(payload, kind !== "ssh");
        history.reportDirectory(parsed);
        if (parsed && parsed !== lastCwdReport?.path) {
          if (kind === "ssh") {
            lastCwdReport = { path: parsed };
            onUpdatePaneRef.current(paneIdRef.current, { cwd: parsed });
            return true;
          }
          const sid = sessionIdRef.current;
          if (sid && api.reportCwd) {
            const report = { path: parsed };
            lastCwdReport = report;
            if (kind === "sandboxLocal") {
              void api
                .reportCwd(sid, parsed)
                .then((validated) => {
                  if (lastCwdReport !== report || sessionIdRef.current !== sid) return;
                  if (validated) onUpdatePaneRef.current(paneIdRef.current, { cwd: validated });
                  else lastCwdReport = undefined;
                })
                .catch(() => { if (lastCwdReport === report) lastCwdReport = undefined; });
            } else {
              onUpdatePaneRef.current(paneIdRef.current, { cwd: parsed });
              void api.reportCwd(sid, parsed).catch(() => {});
            }
          } else {
            onUpdatePaneRef.current(paneIdRef.current, { cwd: parsed });
          }
        }
        return true;
      }),
    );

    // OSC 9: ConEmu / Ghostty / iTerm2 / Windows Terminal progress bar (9;4) & notifications (9;msg)
    disposables.push(
      term.parser.registerOscHandler(9, (payload) => {
        const action = parseOsc9(payload);
        if (!action) return false;
        if (action.kind === "progress") {
          onUpdatePaneRef.current(paneIdRef.current, { progress: action.progress });
        } else {
          onPaneAttentionRef.current(paneIdRef.current);
        }
        return true;
      }),
    );

    disposables.push(registerTerminalProgramClipboard(term, api,
      () => Boolean(activeRef.current && sessionIdRef.current && sessionIdRef.current === allowedProgramClipboardRef.current),
      (ok) => notifyClipboard(ok, true),
      offerProgramCopy,
    ));

    // OSC 777: rxvt / Ghostty / Claude Code notifications
    disposables.push(
      term.parser.registerOscHandler(777, (payload) => {
        if (!parseOsc777(payload)) return false;
        onPaneAttentionRef.current(paneIdRef.current);
        return true;
      }),
    );

    // BEL (\x07): mark background tab as needing attention
    if (typeof term.onBell === "function") {
      disposables.push(
        term.onBell(() => {
          onPaneAttentionRef.current(paneIdRef.current);
        }),
      );
    }

    const inputPerf = attachTerminalInputPerf(term, (data) => {
      const kind = sessionKindRef.current;
      const writer = inputWriterRef.current;
      if (!sessionIdRef.current || (kind !== "local" && kind !== "sandboxLocal") || !writer?.idle) return false;
      return writer.write(data);
    });
    disposables.push(inputPerf);

    const inputWriter = createTerminalInputWriter((bytes) => {
      const sessionId = sessionIdRef.current;
      if (!sessionId) return Promise.resolve();
      return inputPerf.measureWrite(() => api.write(sessionId, bytes));
    }, (reason) => {
      isolateRef.current?.(paneIdRef.current, true, "writeFailure");
      linePasteCancelRef.current?.(true);
      setInputPaused(reason);
      setImageNotice(undefined);
      if (resolvePasteReview.current) finishPasteReview();
    });
    inputWriterRef.current = inputWriter;

    // xterm also reports cursor queries, focus and mouse events through onData.
    // Only mirror key sequences, text input and pastes, never terminal replies.
    let explicitKey = false;
    const sendKey = (sequence: string) => {
      markEdit();
      explicitKey = true;
      try { term.input(sequence); } finally { explicitKey = false; }
    };
    disposables.push(
      listenForTerminalInput(term, apple, (data, fromKey) => {
        if (!sessionIdRef.current || inputWriterRef.current !== inputWriter || inputWriter.paused) return;
        const sample = inputPerf.synchronousCommitSample();
        const userInput = fromKey || explicitKey || !data.startsWith("\x1b") || data.startsWith("\x1b[200~");
        const broadcast = userInput && activeRef.current ? onBroadcastInputRef.current?.(paneIdRef.current, data) : undefined;
        if (!broadcast) {
          inputWriter.write(data, sample);
          return;
        }
        const buf = term.buffer.active;
        if (looksLikePrivilegePrompt(buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true))) {
          if (!suppressedSecretPromptRef.current) onNotifyRef.current?.(eventT("terminal.sync.secretSuppressed"));
          isolateDraft();
          suppressedSecretPromptRef.current = true;
          inputWriter.write(data, sample);
          return;
        }
        suppressedSecretPromptRef.current = false;
        inputWriter.write(data, () => {
          sample?.();
          if (!inputWriter.paused) broadcast();
        });
      }, markEdit),
    );

    disposables.push(
      term.onBinary((data) => {
        if (!sessionIdRef.current || inputWriterRef.current !== inputWriter) return;
        const bytes = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i += 1) {
          bytes[i] = data.charCodeAt(i) & 0xff;
        }
        inputWriter.write(bytes);
      }),
    );

    disposables.push(
      term.onSelectionChange(() => {
        if (!selectingFindMatchRef.current && !copyModeRef.current) setFindMatch(undefined);
      }),
      attachTerminalPointerCopy(term, container,
        () => activeRef.current && !copyModeRef.current && settingsRef.current.copyOnSelect,
        copyText,
      ),
    );

    disposables.push(
      searchAddon.onDidChangeResults((results) => {
        if (!results) {
          setMatchStatus(null);
          return;
        }
        setMatchStatus({ index: results.resultIndex, count: results.resultCount });
      }),
    );

    const adjustFontSize = (change: number | "reset") => {
      const base = settingsRef.current.fontSize;
      const nextSize = change === "reset" ? base : Math.min(28, Math.max(10, base + fontSizeDeltaRef.current + change));
      fontSizeDeltaRef.current = nextSize - base;
      if (term.options.fontSize === nextSize) return;
      term.options.fontSize = nextSize;
      try {
        fitAddon.fit();
        sendResizeIfChanged(sessionIdRef.current, term.cols, term.rows);
      } catch {
        // ignore fit while hidden
      }
    };

    const copySelection = () => {
      if (term.hasSelection()) {
        programCopyRef.current = undefined;
        copyText(term.getSelection());
        return true;
      }
      const pending = currentProgramCopy();
      if (!pending) return false;
      copyProgramSelection(pending);
      return true;
    };

    term.attachCustomKeyEventHandler((event) => {
      if (event.isComposing || hasActiveTerminalComposition(event.target)) return false;
      if ((event.key === "Tab" || event.code === "Tab") && !event.metaKey && !event.altKey) {
        if (event.ctrlKey) {
          event.preventDefault();
          if (event.type === "keydown" && !event.repeat) hostActionsRef.current.onCycleTab(event.shiftKey ? -1 : 1);
          return false;
        }
        if (event.type === "keypress") return false;
      }
      const fallback = terminalFallbackKey(event, term.modes.applicationCursorKeysMode);
      if (fallback) {
        event.preventDefault();
        sendKey(fallback);
        return false;
      }
      // Block keydown, keypress, and keyup for tab shortcuts so WebKit/xterm never leaks digits to the PTY,
      // even when an idle macOS IME reports keyCode === 229 on modified chords.
      const tabDigit = tabIndexShortcutDigit(event, apple);
      if (tabDigit !== null) {
        event.preventDefault();
        if (event.type === "keydown" && !event.repeat) {
          hostActionsRef.current.onSelectTabByIndex?.(tabDigit - 1, tabDigit === 9);
        }
        return false;
      }
      // The app routes Command numbers on capture. Keep any trailing WebKit
      // keypress/keyup out of the shell, including idle IME Digit codes.
      if (apple && event.metaKey && !event.shiftKey && !event.altKey && shortcutDigit(event) !== null) {
        if (event.type !== "keydown") event.preventDefault();
        return false;
      }
      const bracketDir = commandBracketDirection(event, apple);
      if (bracketDir !== null) {
        event.preventDefault();
        if (event.type === "keydown" && !event.repeat) {
          hostActionsRef.current.onCycleTab(bracketDir);
        }
        return false;
      }
      // A user copy gesture can consume a pending OSC 52 selection without
      // granting the program permission to write to the system clipboard.
      const copyChord = apple
        ? event.metaKey && !event.ctrlKey && !event.shiftKey
        : event.ctrlKey && event.shiftKey && !event.metaKey;
      if (copyChord && !event.altKey && (event.key.toLowerCase() === "c" || (event.keyCode === 229 && event.code === "KeyC"))) {
        event.preventDefault();
        if (event.type === "keydown" && !event.repeat && !copySelection()
          && term.modes.mouseTrackingMode && term.modes.mouseTrackingMode !== "none") {
          onNotify?.(eventT("terminal.paneMenu.copySelectionHint", { key: apple ? "⌥ Option" : "Shift" }));
        }
        return false;
      }
      const composition = terminalCompositionKeyResult(event);
      if (composition !== undefined) return composition;
      if (event.type !== "keydown") return true;
      // Let the workspace receive the shortcut from any focus target, including xterm.
      if (matchesCodeShortcut(event, terminalNewTabShortcut(apple), apple)) return false;
      const key = event.key.toLowerCase();
      const actions = hostActionsRef.current;
      const runOnce = (action: () => void) => {
        event.preventDefault();
        if (!event.repeat) action();
        return false;
      };
      const sendEditingSequence = (sequence: string) => {
        if (term.buffer.active.type !== "normal") return true;
        event.preventDefault();
        sendKey(sequence);
        return false;
      };

      if (apple) {
        // iTerm2 Natural Text Editing: Option+Left/Right/Delete jump/delete words in normal shell.
        if (event.altKey && !event.metaKey && !event.shiftKey && !event.ctrlKey) {
          if (event.key === "ArrowLeft") return sendEditingSequence("\x1bb");
          if (event.key === "ArrowRight") return sendEditingSequence("\x1bf");
          if (event.key === "Delete") return sendEditingSequence("\x1bd");
          return true;
        }
        if (!event.metaKey) return true;
        // Let Shell handle plain Ctrl sequences; handle explicit Cmd shortcuts here.
        if (event.altKey && !event.shiftKey && !event.ctrlKey) {
          if (event.key === "ArrowLeft") { event.preventDefault(); actions.onFocusAdjacent("left"); return false; }
          if (event.key === "ArrowRight") { event.preventDefault(); actions.onFocusAdjacent("right"); return false; }
          if (event.key === "ArrowUp") { event.preventDefault(); actions.onFocusAdjacent("up"); return false; }
          if (event.key === "ArrowDown") { event.preventDefault(); actions.onFocusAdjacent("down"); return false; }
        }
        if (event.shiftKey && !event.altKey && !event.ctrlKey) {
          if (key === "d") return runOnce(() => actions.onSplit?.(paneIdRef.current, "down"));
          if (key === "z") return runOnce(() => actions.onToggleZoom(paneIdRef.current));
          if (key === "p" && actions.onOpenCommandPalette) return runOnce(() => actions.onOpenCommandPalette?.());
          if (event.key === "ArrowUp") { event.preventDefault(); commandHistoryRef.current?.navigate(-1); return false; }
          if (event.key === "ArrowDown") { event.preventDefault(); commandHistoryRef.current?.navigate(1); return false; }
          if (event.key === "+" || event.code === "Equal") { event.preventDefault(); adjustFontSize(1); return false; }
        }
        if (!event.shiftKey && !event.altKey && !event.ctrlKey) {
          // iTerm2 Natural Text Editing: Cmd+Left/Right/Backspace for line navigation and kill-to-start.
          if (event.key === "ArrowLeft") return sendEditingSequence("\x01");
          if (event.key === "ArrowRight") return sendEditingSequence("\x05");
          if (event.key === "Backspace") return sendEditingSequence("\x15");
          if (event.key === "ArrowUp" && term.buffer.active.type === "normal") { event.preventDefault(); term.scrollToTop(); return false; }
          if (event.key === "ArrowDown" && term.buffer.active.type === "normal") { event.preventDefault(); term.scrollToBottom(); return false; }
          if (key === "w") return runOnce(actions.onCloseActive);
          if (key === "d") return runOnce(() => actions.onSplit?.(paneIdRef.current, "right"));
          if (key === "r") return runOnce(() => actions.onRenameActiveTab?.());
          if (key === "k") return runOnce(clearTerminal);
          if (key === "f") return runOnce(() => onSearchOpenChangeRef.current(paneIdRef.current, true));
          if (key === "i") return runOnce(() => openInlineAiRef.current());
          if (key === "a") { event.preventDefault(); term.selectAll(); return false; }
          if (event.key === "=" || event.key === "+" || event.code === "Equal") { event.preventDefault(); adjustFontSize(1); return false; }
          if (event.key === "-" || event.code === "Minus") { event.preventDefault(); adjustFontSize(-1); return false; }
          if (key === "0") { event.preventDefault(); adjustFontSize("reset"); return false; }
          if (key === "v") {
            return true;
          }
          // Let sidebar and settings shortcuts bubble up to App.
          if (key === "," || key === "b") return false;
        }
        return true;
      }

      // Windows / Linux: Ctrl+Shift+* for terminal host shortcuts; plain Ctrl+* always goes to shell.
      if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && /^[1-6,]$/.test(key)) {
        return false;
      }
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
        if (key === "a") { event.preventDefault(); term.selectAll(); return false; }
        if (key === "w") return runOnce(actions.onCloseActive);
        if (key === "d") return runOnce(() => actions.onSplit?.(paneIdRef.current, "right"));
        if (key === "e") return runOnce(() => actions.onSplit?.(paneIdRef.current, "down"));
        if (key === "r") return runOnce(() => actions.onRenameActiveTab?.());
        if (key === "k") return runOnce(clearTerminal);
        if (key === "f") return runOnce(() => onSearchOpenChangeRef.current(paneIdRef.current, true));
        if (key === "i") return runOnce(() => openInlineAiRef.current());
        if (key === "p" && actions.onOpenCommandPalette) return runOnce(() => actions.onOpenCommandPalette?.());
        if (key === "enter") return runOnce(() => actions.onToggleZoom(paneIdRef.current));
        if (event.key === "ArrowUp") { event.preventDefault(); commandHistoryRef.current?.navigate(-1); return false; }
        if (event.key === "ArrowDown") { event.preventDefault(); commandHistoryRef.current?.navigate(1); return false; }
        if (event.key === "+" || event.code === "Equal") { event.preventDefault(); adjustFontSize(1); return false; }
        if (event.key === "_" || event.key === "-" || event.code === "Minus") { event.preventDefault(); adjustFontSize(-1); return false; }
        if (event.code === "Digit0") { event.preventDefault(); adjustFontSize("reset"); return false; }
        if (key === "v") {
          event.preventDefault();
          if (!event.repeat) void pasteFromClipboard();
          return false;
        }
      }
      if (event.ctrlKey && event.altKey && !event.shiftKey && !event.metaKey) {
        if (event.key === "ArrowLeft") { event.preventDefault(); actions.onFocusAdjacent("left"); return false; }
        if (event.key === "ArrowRight") { event.preventDefault(); actions.onFocusAdjacent("right"); return false; }
        if (event.key === "ArrowUp") { event.preventDefault(); actions.onFocusAdjacent("up"); return false; }
        if (event.key === "ArrowDown") { event.preventDefault(); actions.onFocusAdjacent("down"); return false; }
      }
      return true;
    });

    const controller: TerminalPaneController = {
      focus: () => term.focus(),
      fit: () => {
        if (!container.offsetWidth || !container.offsetHeight) return;
        try {
          fitAddon.fit();
          sendResizeIfChanged(sessionIdRef.current, term.cols, term.rows);
        } catch {
          // ignore fit while hidden
        }
      },
      clear: clearTerminal,
      copySelection,
      getSelection: () => (term.hasSelection() ? term.getSelection() : ""),
      pasteText: (text: string) => {
        if (!inputWriter.paused) { markEdit(); term.paste(text); }
      },
      writeRawInput: (data, onWritten, canStart) => {
        if (inputWriter.paused || !sessionIdRef.current) return false;
        markEdit();
        return inputWriter.write(data, onWritten, canStart);
      },
      canSendQuickCommand: (execute) => Boolean(sessionIdRef.current && inputWriter.idle
        && !pasteQueue.current.pending && !linePasteCancelRef.current && !currentPrivilegePrompt(term)
        && (!execute || (term.buffer.active.type === "normal" && !history.isCommandRunning() && !promptEdited.current))),
      isInputPaused: () => inputWriter.paused,
      isBracketedPasteEnabled: () => Boolean(term.modes.bracketedPasteMode),
      isAtShellPrompt: () => term.buffer.active.type === "normal" && history.isAtPrompt() && !hasPendingInput(),
      isAtPrivilegePrompt: () => {
        const activeBuf = term.buffer.active;
        if (activeBuf.type === "alternate") return false;
        const cursorLine = activeBuf.getLine(activeBuf.baseY + activeBuf.cursorY)?.translateToString(true);
        return looksLikePrivilegePrompt(cursorLine);
      },
      hasPendingInput,
      inputRevision: () => inputVersion.current,
      isCommandRunning: () => Boolean(commandHistoryRef.current?.isCommandRunning()),
      pasteCommand: (command: string) => {
        if (inputWriter.paused || term.buffer.active.type === "alternate" || history.isCommandRunning()
          || hasPendingInput() || !sessionIdRef.current) return false;
        const clean = stripTerminalControlChars(command).trim();
        if (!clean) return true;
        if (clean.includes("\n") && !term.modes.bracketedPasteMode) {
          return false;
        }
        markEdit();
        isolateDraft();
        term.paste(clean);
        return !inputWriter.paused;
      },
      selectAll: () => term.selectAll(),
      openSearch: () => onSearchOpenChangeRef.current(paneIdRef.current, true),
      getLastCommandOutput: () => commandHistoryRef.current?.copyLastOutput(),
      listCommands: () => commandHistoryRef.current?.listCommands() ?? [],
      selectCommand: (id: string) => Boolean(commandHistoryRef.current?.selectCommand(id)),
      readCommandOutput: (id: string, options?: { maxChars?: number }) =>
        commandHistoryRef.current?.readCommandOutput(id, options) ?? { ok: false, reason: "not_found" },
    };
    registerController(pane.paneId, controller);

    let resizeFrame = 0;
    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          if (resizeFrame) cancelAnimationFrame(resizeFrame);
          resizeFrame = requestAnimationFrame(() => {
            resizeFrame = 0;
            if (!container.offsetWidth || !container.offsetHeight) return;
            try {
              fitAddon.fit();
              sendResizeIfChanged(sessionIdRef.current, term.cols, term.rows);
            } catch {
              // ignore transient zero-size layout frames
            }
          });
        })
      : undefined;
    const handleScopedSelectAll = (event: Event) => {
      event.preventDefault();
      term.selectAll();
    };
    container.addEventListener(SCOPED_SELECT_ALL_EVENT, handleScopedSelectAll);
    resizeObserver?.observe(container);

    let cancelled = false;
    const acks = createTerminalOutputAcks((sid, count, total) => api.ack(sid, count, total));

    const spawnedAt = Date.now();
    const initialCols = Math.max(20, term.cols || 80);
    const initialRows = Math.max(6, term.rows || 24);
    const requestedShell = pane.requestedShell || initialSettings.defaultShell || undefined;
    const effectiveCwd = pane.sshHostId
      ? undefined
      : (pane.requestedCwd || initialSettings.defaultCwd?.trim() || undefined);

    const previewTextDecoder = new TextDecoder("utf-8", { fatal: false });
    const previewScanner = createLocalPreviewStreamScanner();
    const startupEvents: TerminalStreamEvent[] = [];
    let spawned = false;
    let sshActivated = false;
    const originalTarget = reconnectTarget();
    let hasControlChannel = false;
    let sshReconnectKey: string | undefined;
    let offlineAtDrop = false;
    let streamEnded = false;
    let established = false;
    let onlineAtActivation = false;
    let disconnectReason: TerminalDisconnectReason | undefined;
    let backendReportedConnectionState = false;
    const handleStreamEvent = (event: TerminalStreamEvent) => {
      if (streamEnded) return;
      if (event.kind === "data") {
        const bytes = event.bytes instanceof Uint8Array ? event.bytes : new Uint8Array(event.bytes);
        // O(1) unread reporting: fire at most once per background period instead of per PTY packet.
        if (!activeRef.current && !unreadReportedRef.current && bytes.length > 0) {
          unreadReportedRef.current = true;
          onPaneActivityRef.current?.(paneIdRef.current);
        }
        // Raw bytes can be an authentication challenge. Keep input available
        // without claiming a verified login or granting auto-reconnect.
        if (pane.sshHostId && !sshActivated && !backendReportedConnectionState && bytes.length > 0) {
          sshActivated = true;
          onUpdatePaneRef.current(paneIdRef.current, {
            connectionState: "unverified",
            disconnectReason: undefined,
          });
        }
        term.write(bytes, () => acks.parsed(bytes.length));
        if (!pane.sshHostId && sessionKindRef.current !== "ssh" && bytes.length > 0 && bytes.length <= 65536) {
          const decoded = previewTextDecoder.decode(bytes, { stream: true });
          const detected = previewScanner.push(decoded);
          if (detected.length > 0 && sessionIdRef.current) {
            localPreviewPortsStore.recordDetectedUrls(detected, {
              terminalSessionId: sessionIdRef.current,
              worktreePath: effectiveCwd ?? null,
            });
          }
        }
      } else if (event.kind === "connectionState") {
        backendReportedConnectionState = true;
        if (event.state === "active") {
          sshActivated = true;
          // Without a control socket the first PTY bytes may just be a login prompt.
          established = hasControlChannel;
          onlineAtActivation = navigator.onLine;
        }
        disconnectReason = event.state === "linkDown" ? event.reason : undefined;
        offlineAtDrop = event.state === "linkDown" && !navigator.onLine;
        onUpdatePaneRef.current(paneIdRef.current, {
          connectionState: event.state,
          disconnectReason: event.reason,
        });
      } else if (event.kind === "exit") {
        streamEnded = true;
        acks.dispose();
        linePasteCancelRef.current?.(false);
        setPrivilegePromptKind(null);
        inputWriter.dispose();
        inputWriterRef.current = null;
        screenshotAbortRef.current?.abort();
        const sessionId = sessionIdRef.current;
        sessionIdRef.current = undefined;
        screenshotUploadRef.current = false;
        allowedProgramClipboardRef.current = undefined;
        programCopyRef.current = undefined;
        setAllowProgramClipboard(false);
        setImageNotice(undefined);
        setDeferredImages(undefined);
        if (resolvePasteReview.current) finishPasteReview();
        previewScanner.reset();
        if (sessionId) localPreviewPortsStore.removeSession(sessionId);
        const notifyExit = () => onPaneExitRef.current(
          paneIdRef.current, event.exitCode ?? null, event.signal ?? undefined, Date.now() - spawnedAt,
        );
        if (pane.sshHostId) {
          const deadline = Date.now() + 30_000;
          const dropped = confirmedSshNetworkLoss(
            established, disconnectReason, event.exitCode, event.signal, onlineAtActivation && (offlineAtDrop || !navigator.onLine),
          );
          // Drain the final queued xterm writes before exposing the reconnect action.
          // Keep only one rendered tail in memory. A failed login must not erase it.
          term.write("", () => {
            if (cancelled) return;
            const generation = pane.restartNonce;
            const output = recentTerminalOutput(term).slice(-32_768).replace(/^[\uDC00-\uDFFF]/u, "");
            setPreviousSsh((old) => old && (!output || (hasControlChannel && !established)) ? old : { generation, output });
            if (dropped && originalTarget && originalTarget === reconnectTarget() && sshReconnectKey && Date.now() < deadline) {
              setRetrySsh({ generation, target: originalTarget, key: sshReconnectKey, deadline });
            }
            notifyExit();
          });
        } else {
          notifyExit();
        }
      } else if (event.kind === "error") {
        onUpdatePaneRef.current(paneIdRef.current, { status: "error", errorMessage: event.message });
      }
    };

    void api
      .spawn(
        {
          cwd: effectiveCwd,
          relativePath: pane.sshHostId ? undefined : pane.requestedRelativePath,
          shell: pane.sshHostId ? undefined : requestedShell,
          sshHostId: pane.sshHostId,
          sshReconnectKey: autoRetryRef.current?.generation === pane.restartNonce ? autoRetryRef.current.key : undefined,
          cols: initialCols,
          rows: initialRows,
          useUserShellConfig: pane.sshHostId ? undefined : Boolean(initialSettings.useUserShellConfig),
          customHomeDir: pane.sshHostId ? undefined : (initialSettings.customHomeDir?.trim() || undefined),
          fallbackToContainer: pane.sshHostId ? undefined : Boolean(pane.fallbackToContainer),
        },
        (event) => {
          if (cancelled) return;
          // Parsing can send protocol replies back to the PTY, even during startup.
          if (!spawned) startupEvents.push(event);
          else handleStreamEvent(event);
        },
      )
      .then((result) => {
        if (cancelled) {
          void api.kill(result.sessionId).catch(() => {});
          return;
        }
        sessionIdRef.current = result.sessionId;
        acks.bind(result.sessionId);
        spawned = true;
        sessionKindRef.current = result.sessionKind;
        hasControlChannel = result.sessionKind === "ssh" && result.sshChannelAvailable === true;
        sshReconnectKey = result.sshReconnectKey;
        screenshotUploadRef.current = result.sessionKind === "ssh" && result.sshChannelAvailable === true;
        lastSentSizeRef.current = {
          sessionId: result.sessionId,
          cols: initialCols,
          rows: initialRows,
        };
        onUpdatePaneRef.current(paneIdRef.current, {
          sessionId: result.sessionId,
          shellName: result.shellName,
          cwd: result.sessionKind === "ssh" ? undefined : result.initialCwd,
          sessionKind: result.sessionKind,
          cwdSource: result.cwdSource,
          interruptMode: result.interruptMode,
          jobControl: result.jobControl,
          sshChannelAvailable: result.sshChannelAvailable,
          status: "running",
          exitCode: undefined,
          exitSignal: undefined,
          lastCommandExitCode: undefined,
          errorCode: undefined,
          errorMessage: undefined,
        });
        startupEvents.splice(0).forEach(handleStreamEvent);
        // Deterministically deliver a saved profile's startup command once the PTY session is live.
        const startupCmd = pane.sshHostId ? undefined : pendingStartupCommandRef.current?.trim();
        if (startupCmd && !inputWriter.paused && sessionIdRef.current === result.sessionId) {
          pendingStartupCommandRef.current = undefined;
          onUpdatePaneRef.current(paneIdRef.current, { pendingStartupCommand: undefined });
          markEdit();
          isolateDraft();
          term.paste(stripTerminalControlChars(startupCmd));
        }
        // Sync final fitted dimensions after spawn settles
        requestAnimationFrame(() => {
          if (cancelled || sessionIdRef.current !== result.sessionId || !container.offsetWidth || !container.offsetHeight) return;
          try {
            fitAddon.fit();
            sendResizeIfChanged(result.sessionId, term.cols, term.rows);
          } catch {
            // ignore
          }
        });
      })
      .catch((error: unknown) => {
        startupEvents.length = 0;
        if (cancelled) return;
        const parsed = parseTerminalError(error);
        onUpdatePaneRef.current(paneIdRef.current, {
          status: "error",
          connectionState: pane.sshHostId
            ? (parsed.code === "OFFLINE" ? "linkDown" : "disconnected")
            : undefined,
          disconnectReason: pane.sshHostId
            ? (parsed.code === "OFFLINE" ? "offline" : undefined)
            : undefined,
          errorCode: parsed.code,
          errorMessage: parsed.message,
        });
      });

    return () => {
      cancelled = true;
      acks.dispose();
      linePasteCancelRef.current?.(false);
      inputWriter.dispose();
      inputWriterRef.current = null;
      screenshotAbortRef.current?.abort();
      if (resolvePasteReview.current) finishPasteReview();
      startupEvents.length = 0;
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      container.removeEventListener(SCOPED_SELECT_ALL_EVENT, handleScopedSelectAll);
      resizeObserver?.disconnect();
      registerController(pane.paneId, null);
      const sid = sessionIdRef.current;
      sessionIdRef.current = undefined;
      programCopyRef.current = undefined;
      sessionKindRef.current = undefined;
      screenshotUploadRef.current = false;
      lastSentSizeRef.current = null;
      if (sid) {
        localPreviewPortsStore.removeSession(sid);
        void api.kill(sid).catch(() => {});
      }
      for (const disposable of disposables) {
        disposable.dispose();
      }
      linksRef.current = undefined;
      returnViewportRef.current?.dispose();
      returnViewportRef.current = undefined;
      stopCopyMode(false);
      setPaneMenu(null);
      history.clear({ silent: true });
      commandHistoryRef.current = null;
      webglAddonRef.current?.dispose();
      webglAddonRef.current = null;
      term.dispose();
      terminalRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
  }, [api, clearTerminal, copyProgramSelection, copyText, currentProgramCopy, eventT, finishPasteReview, isDisconnectedPlaceholder, notifyClipboard, offerProgramCopy,
    onNotify, pane.paneId, pane.restartNonce,
    pane.requestedCwd, pane.requestedRelativePath, pane.requestedShell, pane.sshHostId, pane.fallbackToContainer,
    hasPendingInput, isolateDraft, markEdit, pasteFromClipboard, registerController, sendResizeIfChanged, stopCopyMode, updatePrompt]);

  useEffect(() => {
    terminalRef.current?.textarea?.setAttribute("aria-label", t("terminal.identity.input", { value0: targetLabel }));
  }, [pane.restartNonce, targetLabel, t]);

  useEffect(() => {
    if (!visible) linksRef.current?.reset();
  }, [visible]);

  // Only reapply default colors when the theme changes. TUIs can set their own
  // terminal colors via OSC, and font changes and refits must preserve them.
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
        fitRef.current?.fit();
        sendResizeIfChanged(sessionIdRef.current, term.cols, term.rows);
      } catch {
        // ignore
      }
    }
  }, [
    api,
    settings.fontFamily,
    settings.fontSize,
    settings.cursorStyle,
    settings.cursorWidth,
    settings.cursorBlink,
    settings.cursorInactiveStyle,
    settings.optionAsMeta,
    settings.scrollback,
    visible,
    sendResizeIfChanged,
  ]);

  // Attach WebGL only while the pane is visible so hidden tabs do not exhaust
  // the browser's concurrent WebGL context limit.
  useEffect(() => {
    const term = terminalRef.current;
    if (!term || !visible) {
      webglAddonRef.current?.dispose();
      webglAddonRef.current = null;
      return;
    }
    if (webglAddonRef.current) return;
    webglAddonRef.current = attachTerminalWebgl(term);
    return () => {
      webglAddonRef.current?.dispose();
      webglAddonRef.current = null;
    };
  }, [visible, pane.paneId, pane.restartNonce]);

  // Refit and focus when returning to Terminal mode or switching tabs/panes
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      if (!hostRef.current?.offsetWidth) return;
      try {
        fitRef.current?.fit();
        const term = terminalRef.current;
        if (term) {
          sendResizeIfChanged(sessionIdRef.current, term.cols, term.rows);
        }
      } catch {
        // ignore
      }
      if (isActive && !searchOpen && !copyModeRef.current) {
        terminalRef.current?.focus();
      }
      const marker = returnViewportRef.current;
      if (marker) {
        const term = terminalRef.current;
        if (!marker.isDisposed && term?.buffer.active.type === "normal") term.scrollToLine(marker.line);
        marker.dispose();
        returnViewportRef.current = undefined;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [api, visible, isActive, isZoomed, searchOpen, sendResizeIfChanged]);

  const refreshOpenFind = useEffectEvent(() => {
    if (searchQuery) runFind("next");
  });
  useEffect(() => {
    if (!searchOpen) {
      searchRef.current?.clearDecorations();
      return;
    }
    const frame = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
      refreshOpenFind();
    });
    return () => cancelAnimationFrame(frame);
  }, [searchOpen]);

  useLayoutEffect(() => {
    if (copyModeActive && visible && isActive) copyBarRef.current?.focus({ preventScroll: true });
  }, [copyModeActive, visible, isActive]);

  useLayoutEffect(() => {
    if (!visible || !isActive) return;
    return () => {
      stopCopyMode(false);
      setPaneMenu(null);
    };
  }, [isActive, stopCopyMode, visible]);

  function runFind(
    direction: "next" | "previous",
    query = searchQuery,
    options = { caseSensitive, regex: useRegex },
    incremental = false,
  ) {
    const addon = searchRef.current;
    if (!addon) return;
    setInvalidRegex(false);
    if (!query) {
      addon.clearDecorations();
      setMatchStatus(null);
      setFindMatch(undefined);
      return;
    }
    if (options.regex) {
      try {
        new RegExp(query);
      } catch {
        addon.clearDecorations();
        setMatchStatus(null);
        setFindMatch(undefined);
        setInvalidRegex(true);
        return;
      }
    }
    const theme = terminalRef.current?.options.theme;
    const matchColor = theme?.yellow ?? "#a37015";
    const activeColor = theme?.cursor ?? "#e1a938";
    const opts = {
      ...options,
      incremental,
      decorations: {
        matchBorder: matchColor,
        activeMatchBorder: activeColor,
        matchOverviewRuler: matchColor,
        activeMatchColorOverviewRuler: activeColor,
      },
    };
    selectingFindMatchRef.current = true;
    try {
      const found = direction === "next" ? addon.findNext(query, opts) : addon.findPrevious(query, opts);
      setFindMatch(found ? terminalRef.current?.getSelection() || undefined : undefined);
      if (!found) setMatchStatus({ index: -1, count: 0 });
    } catch {
      setMatchStatus({ index: -1, count: 0 });
      setFindMatch(undefined);
    } finally {
      selectingFindMatchRef.current = false;
    }
  }

  function startCopyMode(fromSearch: boolean) {
    const term = terminalRef.current;
    if (!term || copyModeRef.current) return;
    if (fromSearch && (!findMatch || term.getSelection() !== findMatch)) {
      setFindMatch(undefined);
      return;
    }
    const copyMode = createTerminalCopyMode(term, fromSearch);
    if (!copyMode) return;
    copyModeRef.current = copyMode;
    searchRef.current?.clearDecorations();
    onSearchOpenChange(pane.paneId, false);
    setCopyFeedback(undefined);
    setCopyModeActive(true);
  }

  function readCopyModeSelection() {
    const mode = copyModeRef.current;
    if (!mode?.isValid()) {
      stopCopyMode(true);
      return "";
    }
    return mode.selectedText();
  }

  function copyModeSelection() {
    const mode = copyModeRef.current;
    const text = readCopyModeSelection();
    if (!text) {
      if (copyModeRef.current) setCopyFeedback("empty");
    } else {
      const finish = (feedback: "copied" | "failed") => {
        if (copyModeRef.current === mode) setCopyFeedback(feedback);
      };
      void writeTerminalClipboard(text, api).then((ok) => finish(ok ? "copied" : "failed"));
    }
  }

  function handleCopyModeKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    const keyEvent = event.nativeEvent;
    if (event.defaultPrevented || keyEvent.isComposing || keyEvent.keyCode === 229) return;
    const apple = usesAppleKeyboard();
    if (matchesCodeShortcut(keyEvent, "Escape", apple)) {
      stopCopyMode(true);
    } else if (matchesCodeShortcut(keyEvent, apple ? "Mod+F" : "Ctrl+Shift+F", apple)) {
      stopCopyMode(false);
      onSearchOpenChange(pane.paneId, true);
    } else if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Tab") {
      stopCopyMode(true);
      hostActions.onCycleTab(event.shiftKey ? -1 : 1);
    } else if ((event.target === event.currentTarget && matchesCodeShortcut(keyEvent, "Enter", apple))
      || matchesCodeShortcut(keyEvent, "Mod+C", apple)
      || (!apple && matchesCodeShortcut(keyEvent, "Ctrl+Shift+C", false))
      || (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === "y")) {
      if (!event.repeat) copyModeSelection();
    } else if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === "v") {
      if (!event.repeat) {
        copyModeRef.current?.toggleVisual();
        setCopyFeedback(undefined);
      }
    } else {
      let motion: CopyModeMotion | undefined;
      let extend = event.shiftKey;
      const wordMod = apple ? event.altKey && !event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey && !event.altKey;
      const lineMod = apple && event.metaKey && !event.altKey && !event.ctrlKey;
      if (wordMod && event.key === "ArrowLeft") motion = "wordLeft";
      else if (wordMod && event.key === "ArrowRight") motion = "wordRight";
      else if (lineMod && event.key === "ArrowLeft") motion = "lineStart";
      else if (lineMod && event.key === "ArrowRight") motion = "lineEnd";
      else if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "u") motion = "halfPageUp";
      else if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "d") motion = "halfPageDown";
      else if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        if (/^(ArrowLeft|ArrowRight|ArrowUp|ArrowDown)$/u.test(event.key)) {
          motion = event.key as CopyModeMotion;
        } else if (event.key === "Home") motion = "lineStart";
        else if (event.key === "End") motion = "lineEnd";
        else if (event.key === "PageUp") motion = "pageUp";
        else if (event.key === "PageDown") motion = "pageDown";
        else if (event.key === "h" || event.key === "H") { motion = "ArrowLeft"; extend = extend || event.key === "H"; }
        else if (event.key === "j" || event.key === "J") { motion = "ArrowDown"; extend = extend || event.key === "J"; }
        else if (event.key === "k" || event.key === "K") { motion = "ArrowUp"; extend = extend || event.key === "K"; }
        else if (event.key === "l" || event.key === "L") { motion = "ArrowRight"; extend = extend || event.key === "L"; }
        else if (event.key === "b" || event.key === "B") { motion = "wordLeft"; extend = extend || event.key === "B"; }
        else if (event.key === "w" || event.key === "W") { motion = "wordRight"; extend = extend || event.key === "W"; }
        else if (event.key === "0") motion = "lineStart";
        else if (event.key === "$") motion = "lineEnd";
        else if (event.key === "g") motion = "bufferTop";
        else if (event.key === "G") motion = "bufferBottom";
      }
      if (!motion) return;
      if (copyModeRef.current?.move(motion, extend)) setCopyFeedback(undefined);
      else stopCopyMode(true);
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function pathAtEvent(event: MouseEvent<HTMLDivElement>) {
    const term = terminalRef.current;
    const screen = hostRef.current?.querySelector<HTMLElement>(".xterm-screen");
    if (term && screen && hostRef.current?.contains(event.target as Node)) return terminalPathAtPoint(term, screen, event);
  }

  function handleDoubleClick(event: MouseEvent<HTMLDivElement>) {
    if (event.button !== 0 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
    const hit = pathAtEvent(event);
    if (hit) terminalRef.current?.select(hit.column, hit.row, hit.length);
  }

  function handlePaneContextMenu(event: MouseEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    event.stopPropagation();
    const terminal = terminalRef.current;
    const selection = terminal?.getSelection() ?? "";
    onFocusPane(pane.paneId);
    const screen = hostRef.current?.querySelector<HTMLElement>(".xterm-screen");
    const link = terminal && screen ? terminalLinkAtPoint(terminal, screen, event) : undefined;
    const hit = link?.reference.kind === "path" && /[./\\~]/u.test(link.reference.path.path) ? link : undefined;
    const local = hit && localLinkContext(hit);
    const path = hit?.reference.kind === "path" ? hit.reference.path : undefined;
    const history = commandHistoryRef.current;
    const canResolveCodeFile = Boolean(local && codeNavigation);
    const cell = terminal && screen ? terminalCellAtPoint(terminal, screen, event) : undefined;
    const hitCommand = cell ? history?.commandAtRow(cell.row) : undefined;
    const selectedCommand = history?.selectedCommand();
    const latestCommand = history?.latestCommand();
    const targetCommand = hitCommand ?? selectedCommand ?? latestCommand;
    const isLatestTarget = Boolean(targetCommand && latestCommand && targetCommand.id === latestCommand.id);
    const commandActions = history
      ? {
          previous: history.canNavigate(-1),
          next: history.canNavigate(1),
          copy: targetCommand ? targetCommand.hasLiveOutput : history.canCopy(),
          targetCommand,
          isLatestTarget,
        }
      : undefined;
    const menu = {
      x: event.clientX,
      y: event.clientY,
      selection,
      selectionCwd: selection ? history?.commandForSelection()?.cwd : undefined,
      programCopy: selection ? undefined : currentProgramCopy(),
      lineText: !selection && terminal && cell ? terminalTextAtRow(terminal, cell.row) : undefined,
      path,
      canResolveCodeFile,
      canStartCopyMode: terminalRef.current?.buffer.active.type === "normal",
      commandActions,
    };
    setPaneMenu(menu);
    if (local && codeNavigation) {
      const resolved = local.path.path.startsWith("file:") || local.path.path.startsWith("~")
        ? api.resolveLocalPath?.(local.sessionId, local.path.path, local.cwd)
        : undefined;
      void Promise.resolve(resolved).then((native) => native
        ? codeNavigation.resolve({ ...local.path, path: native.path, absolute: true })
        : codeNavigation.resolve(local.path, local.cwd)).then((codeFile) => {
        if (codeFile && terminalRef.current === terminal) setPaneMenu((current) => current === menu ? { ...menu, codeFile } : current);
      }).catch(() => {});
    }
  }

  const canSendOutOfBandInterrupt =
    pane.interruptMode === "outOfBand" &&
    pane.status === "running" &&
    Boolean(pane.sessionId) &&
    typeof api.interrupt === "function";

  const isFolderRecoveryError =
    pane.status === "error" &&
    (pane.errorCode === "FOLDER_PERMISSION_REQUIRED" ||
      pane.errorCode === "FOLDER_NOT_FOUND" ||
      pane.errorCode === "SYMLINK_ESCAPE" ||
      pane.errorCode === "HOME_PERMISSION_REQUIRED");

  function handleSendInterrupt() {
    const sid = sessionIdRef.current ?? pane.sessionId;
    if (!sid || !api.interrupt) return;
    void api.interrupt(sid).catch(() => {});
    terminalRef.current?.focus();
  }

  async function handleReauthorizeFolder() {
    if (!api.pickFolder) return;
    try {
      const picked = await api.pickFolder();
      if (!picked) return;
      onUpdatePane(pane.paneId, {
        requestedCwd: picked,
        fallbackToContainer: false,
        errorCode: undefined,
        errorMessage: undefined,
      });
    } catch {
      // Keep existing settings if picker fails or is cancelled.
    }
  }

  function handleFallbackToContainer() {
    onUpdatePane(pane.paneId, {
      fallbackToContainer: true,
      errorCode: undefined,
      errorMessage: undefined,
    });
  }

  const canSendAgent = Boolean(onSendAttachmentToAgent || onSendToAgent);
  const sendOutputToAgent = (
    rawText: string,
    kind: "selection" | "command",
    options?: {
      command?: TerminalCommandSummary;
      switchToWorkspace?: boolean;
      preTruncated?: boolean;
    },
  ) => {
    if (!canSendAgent) return;
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const cmd = options?.command;
    const { attachment, cwd } = terminalEvidence(pane, kind === "command" ? {
      kind: "terminal_command", command: cmd, rawText: trimmed,
      preTruncated: options?.preTruncated,
      titleFallback: cmd ? `#${cmd.seq}` : t("terminal.history.commandFallback"),
    } : {
      kind: "terminal_selection", selectionCwd: paneMenu?.selectionCwd,
      rawText: trimmed, titleFallback: t("terminal.history.selectionFallback"),
    });
    const lead = t(
      kind === "command"
        ? "terminal.paneMenu.agentCommandLead"
        : "terminal.paneMenu.agentSelectionLead",
    );
    const notice = options?.switchToWorkspace === false
      ? t("terminal.paneMenu.addedToAgentDraft")
      : t("terminal.paneMenu.sentToAgent");
    if (onSendAttachmentToAgent) {
      onSendAttachmentToAgent({
        attachment,
        prompt: "",
        notice,
        switchToWorkspace: options?.switchToWorkspace ?? true,
        cwd,
      });
      return;
    }
    onSendToAgent?.(lead + formatAttachmentsForPrompt([attachment]), notice);
  };
  const menuPath = paneMenu?.path;
  const menuCodeFile = paneMenu?.codeFile;
  const commandActions = paneMenu?.commandActions;
  const programCopy = paneMenu?.programCopy;
  const copyModeApple = usesAppleKeyboard();
  const menuShortcut = (macBinding: string, otherBinding: string) => (
    <kbd className="schema-menu-shortcut" aria-hidden="true">
      {formatCommandShortcut(copyModeApple ? macBinding : otherBinding, copyModeApple)}
    </kbd>
  );
  const paneMenuActions: SchemaObjectMenuAction[] = [
    {
      label: t(programCopy ? "terminal.clipboard.copyProgramSelection" : "terminal.paneMenu.copy"),
      leading: <ActionIcon name={programCopy ? "textSelection" : "copy"} />,
      trailing: menuShortcut("Mod+C", "Ctrl+Shift+C"),
      disabled: !paneMenu?.selection && !programCopy,
      description: paneMenu?.selection || programCopy ? undefined : t("terminal.paneMenu.copySelectionHint", { key: copyModeApple ? "⌥ Option" : "Shift" }),
      run: () => programCopy ? copyProgramSelection(programCopy) : copyText(paneMenu?.selection),
    },
    ...(paneMenu?.lineText ? [{
      label: t("terminal.paneMenu.copyLine"),
      leading: <ActionIcon name="textLine" />,
      run: () => copyText(paneMenu.lineText),
    }] : []),
    ...(canSendAgent && paneMenu?.selection?.trim() ? [{
      label: t("terminal.paneMenu.sendSelectionToAgent"),
      leading: <ActionIcon name="ai" />,
      run: () => {
        if (paneMenu.selection) sendOutputToAgent(paneMenu.selection, "selection", { switchToWorkspace: true });
      },
    }] : []),
    ...(menuPath ? [{
      label: t("terminal.paneMenu.copyPath"),
      leading: <ActionIcon name="copy" />,
      run: () => copyText(menuPath.path),
    }] : []),
    ...(menuPath?.line === undefined ? [] : [{
      label: t("terminal.paneMenu.copyLocation"),
      leading: <ActionIcon name="copy" />,
      run: () => copyText(`${menuPath.path}:${menuPath.line}${menuPath.column === undefined ? "" : `:${menuPath.column}`}`),
    }]),
    ...(paneMenu?.canResolveCodeFile ? [{
      label: t("terminal.paneMenu.openInCode"),
      leading: <ActionIcon name="codeDocument" />,
      disabled: !menuCodeFile || !codeNavigation,
      run: () => { if (menuCodeFile) codeNavigation?.open(menuCodeFile); },
    }] : []),
    {
      label: t("terminal.paneMenu.paste"),
      leading: <ActionIcon name="paste" />,
      trailing: menuShortcut("Mod+V", "Ctrl+Shift+V"),
      disabled: Boolean(inputPaused),
      run: () => { void pasteFromClipboard(); },
    },
    ...(onUploadFiles ? [{
      label: t("terminal.transfer.chooseFiles"),
      leading: <ActionIcon name="export" />,
      disabled: remoteTransferInProgress,
      run: onUploadFiles,
    }] : []),
    ...(pane.status === "running" ? [{
      label: t("terminal.clipboard.allowProgram"),
      description: t("terminal.clipboard.allowProgramHint"),
      leading: <ActionIcon name="clipboardWrite" />,
      checkbox: true,
      checked: allowProgramClipboard,
      run: () => {
        const sessionId = sessionIdRef.current;
        if (!sessionId) return;
        const allowed = allowedProgramClipboardRef.current !== sessionId;
        allowedProgramClipboardRef.current = allowed ? sessionId : undefined;
        programCopyRef.current = undefined;
        setAllowProgramClipboard(allowed);
      },
    }] : []),
    {
      label: t("terminal.paneMenu.selectAll"),
      leading: <ActionIcon name="selectAll" />,
      trailing: menuShortcut("Mod+A", "Ctrl+Shift+A"),
      run: () => terminalRef.current?.selectAll(),
    },
    ...(canSendOutOfBandInterrupt
      ? [
          {
            label: t("terminal.sandbox.sendInterrupt"),
            leading: <ActionIcon name="stop" />,
            separatorBefore: true,
            run: handleSendInterrupt,
          },
        ]
      : []),
    {
      label: t("terminal.inlineAi.title"),
      leading: <ActionIcon name="ai" />,
      trailing: menuShortcut("Mod+I", "Ctrl+Shift+I"),
      separatorBefore: true,
      run: openInlineAi,
    },
    ...(remote && onOpenHostKeyCheck ? [{
      label: t("terminal.hostKey.verifyMenu"),
      leading: <ActionIcon name="shield" />,
      run: onOpenHostKeyCheck,
    }] : []),
    ...(onOpenPrivilegeSettings ? [{
      label: t("terminal.privilege.manageMenu"),
      leading: <ActionIcon name="lock" />,
      run: onOpenPrivilegeSettings,
    }] : []),
    {
      label: t("terminal.find"),
      leading: <ActionIcon name="search" />,
      trailing: menuShortcut("Mod+F", "Ctrl+Shift+F"),
      separatorBefore: !canSendOutOfBandInterrupt,
      run: () => onSearchOpenChange(pane.paneId, true),
    },
    ...(!paneMenu?.canStartCopyMode ? [] : [{
      label: t("terminal.copyMode.title"),
      leading: <ActionIcon name="keyboard" />,
      run: () => startCopyMode(false),
    }]),
    ...(commandActions && (commandActions.previous || commandActions.next || commandActions.copy) ? [
      {
        label: t("terminal.paneMenu.previousCommand"),
        leading: <ActionIcon name="chevronUp" />,
        trailing: menuShortcut("Mod+Shift+ArrowUp", "Ctrl+Shift+ArrowUp"),
        disabled: !commandActions.previous,
        run: () => commandHistoryRef.current?.navigate(-1),
        separatorBefore: true,
      },
      {
        label: t("terminal.paneMenu.nextCommand"),
        leading: <ActionIcon name="chevronDown" />,
        trailing: menuShortcut("Mod+Shift+ArrowDown", "Ctrl+Shift+ArrowDown"),
        disabled: !commandActions.next,
        run: () => commandHistoryRef.current?.navigate(1),
      },
      {
        label: commandActions.targetCommand && !commandActions.isLatestTarget
          ? t("terminal.paneMenu.copySelectedCommandOutput")
          : t("terminal.paneMenu.copyCommandOutput"),
        description: commandActions.targetCommand?.commandText
          ? `${commandActions.targetCommand.commandText.slice(0, 36)}${commandActions.targetCommand.exitCode !== undefined ? ` · exit ${commandActions.targetCommand.exitCode}` : ""}`
          : undefined,
        leading: <ActionIcon name="copy" />,
        disabled: !commandActions.copy,
        run: () => {
          const target = commandActions.targetCommand;
          if (target) {
            const read = commandHistoryRef.current?.readCommandOutput(target.id);
            if (read?.ok) copyText(read.text);
          } else {
            copyText(commandHistoryRef.current?.copyLastOutput());
          }
        },
      },
      ...(canSendAgent ? [
        {
          label: t("terminal.paneMenu.sendCommandOutputToAgent"),
          leading: <ActionIcon name="ai" />,
          disabled: !commandActions.copy,
          run: () => {
            const target = commandActions.targetCommand;
            if (target) {
              const read = commandHistoryRef.current?.readCommandOutput(target.id, { maxChars: MAX_TERMINAL_EVIDENCE_CHARS });
              if (read?.ok) sendOutputToAgent(read.text, "command", { command: read.summary, switchToWorkspace: true, preTruncated: Boolean(read.omittedLines) });
            } else {
              const out = commandHistoryRef.current?.copyLastOutput();
              if (out) sendOutputToAgent(out, "command", { switchToWorkspace: true });
            }
          },
        },
        ...(onSendAttachmentToAgent ? [{
          label: t("terminal.paneMenu.addCommandToAgentDraft"),
          leading: <ActionIcon name="add" />,
          disabled: !commandActions.copy,
          run: () => {
            const target = commandActions.targetCommand;
            if (target) {
              const read = commandHistoryRef.current?.readCommandOutput(target.id, { maxChars: MAX_TERMINAL_EVIDENCE_CHARS });
              if (read?.ok) sendOutputToAgent(read.text, "command", { command: read.summary, switchToWorkspace: false, preTruncated: Boolean(read.omittedLines) });
            } else {
              const out = commandHistoryRef.current?.copyLastOutput();
              if (out) sendOutputToAgent(out, "command", { switchToWorkspace: false });
            }
          },
        }] : []),
      ] : []),
    ] : []),
    ...(hostActions.onSplit ? [
      {
        label: t("terminal.menu.splitRight"),
        leading: <ActionIcon name="splitRight" />,
        trailing: menuShortcut("Mod+D", "Ctrl+Shift+D"),
        separatorBefore: true,
        run: () => hostActions.onSplit?.(pane.paneId, "right"),
      },
      {
        label: t("terminal.menu.splitDown"),
        leading: <ActionIcon name="splitDown" />,
        trailing: menuShortcut("Mod+Shift+D", "Ctrl+Shift+E"),
        run: () => hostActions.onSplit?.(pane.paneId, "down"),
      },
    ] : []),
    ...(isSplit
      ? [
          {
            label: t(isZoomed ? "terminal.paneMenu.restorePane" : "terminal.paneMenu.maximizePane"),
            leading: <ActionIcon name={isZoomed ? "collapse" : "expand"} />,
            trailing: menuShortcut("Mod+Shift+Z", "Ctrl+Shift+Enter"),
            run: () => hostActions.onToggleZoom(pane.paneId),
          },
        ]
      : []),
    ...(hostActions.onRenameActiveTab ? [
      {
        label: t("terminal.menu.changeTitle"),
        leading: <ActionIcon name="edit" />,
        trailing: menuShortcut("Mod+R", "Ctrl+Shift+R"),
        separatorBefore: true,
        run: () => hostActions.onRenameActiveTab?.(),
      },
    ] : []),
    {
      label: t("terminal.paneMenu.clear"),
      leading: <ActionIcon name="eraser" />,
      trailing: menuShortcut("Mod+K", "Ctrl+Shift+K"),
      run: clearTerminal,
    },
    {
      label: t("terminal.paneMenu.reset"),
      leading: <ActionIcon name="reset" />,
      run: resetTerminal,
    },
    {
      label: t("terminal.paneMenu.closePane"),
      leading: <ActionIcon name="close" />,
      trailing: menuShortcut("Mod+W", "Ctrl+Shift+W"),
      danger: true,
      separatorBefore: true,
      run: () => onClosePane(pane.paneId),
    },
  ];

  async function fillPrivilegePrompt(kind: PrivilegeSecretKind | null) {
    if (!kind || !onFillPrivilegeSecret) return;
    const sessionId = sessionIdRef.current;
    const term = terminalRef.current;
    if (!sessionId || sessionId !== pane.sessionId || !term || !activeRef.current
      || privilegeFillPending.current === sessionId) return;
    if (currentPrivilegePrompt(term) !== kind) {
      setPrivilegePromptKind(null);
      setPrivilegeFill(undefined);
      return;
    }
    privilegeFillPending.current = sessionId;
    setPrivilegeFill({ sessionId, kind, loading: true });
    try {
      const result = await onFillPrivilegeSecret(sessionId, kind);
      if (sessionIdRef.current !== sessionId) return;
      if (result?.filled) {
        setPrivilegePromptKind(null);
        setPrivilegeFill(undefined);
        if (activeRef.current) term.focus();
      } else {
        setPrivilegeFill({ sessionId, kind, loading: false });
      }
    } catch {
      if (sessionIdRef.current === sessionId) setPrivilegeFill({ sessionId, kind, loading: false });
    } finally {
      if (privilegeFillPending.current === sessionId) privilegeFillPending.current = undefined;
    }
  }

  return (
    <div
      className="terminal-pane"
      data-active={isActive || undefined}
      data-split={(isSplit && !isZoomed) || undefined}
      onMouseDownCapture={() => onFocusPane(pane.paneId)}
      onDoubleClick={handleDoubleClick}
      onContextMenuCapture={handlePaneContextMenu}
    >
      {syncStatus && (
        <div
          className="terminal-sync-banner"
          data-state={syncStatus.isolated ? "isolated" : syncStatus.enabled ? "syncing" : "paused"}
          role="status"
        >
          <span className="terminal-sync-banner-label">
            <strong>{syncStatus.groupName}</strong>
            <span>
              {syncStatus.isolated
                ? t("terminal.sync.statusIsolated")
                : syncStatus.enabled
                  ? t("terminal.sync.statusSyncing", { count: syncStatus.activeTargetCount })
                  : t("terminal.sync.statusPaused")}
            </span>
          </span>
          <span className="terminal-sync-banner-actions">
            {onToggleSyncIsolated && (
              <Button
                type="button"
                size="small"
                variant="ghost"
                onClick={() => onToggleSyncIsolated(pane.paneId, !syncStatus.isolated)}
              >
                {syncStatus.isolated ? t("terminal.sync.resume") : t("terminal.sync.isolate")}
              </Button>
            )}
            {onLeaveSyncGroup && (
              <Button
                type="button"
                size="small"
                variant="ghost"
                onClick={() => onLeaveSyncGroup(pane.paneId)}
              >
                {t("terminal.sync.leave")}
              </Button>
            )}
          </span>
        </div>
      )}
      {(!hostActions.onSplit && !allowProgramClipboard) ? null : (
        <div className="terminal-pane-identity" data-writable={writable} data-production={isProduction || undefined}>
          {isActive && <span className="terminal-pane-current">
            {t(writable ? "terminal.identity.current" : pane.status === "starting" ? "terminal.detailsStatus.starting" : "terminal.identity.readOnly")}
          </span>}
          <ActionIcon name={remote ? "server" : "terminal"} />
          <bdi title={targetLabel}>{targetLabel}</bdi>
          {pane.cwd && <bdi className="terminal-pane-path" title={pane.cwd}>{pane.cwd}</bdi>}
          {isProduction && <span className="terminal-pane-production">{t("terminal.identity.production")}</span>}
          {remote && (
            <span className="terminal-pane-conn-badge" data-state={pane.connectionState}>
              {pane.status === "running"
                ? t(`terminal.connectionState.${pane.connectionState ?? "unverified"}`)
                : t(`terminal.detailsStatus.${pane.status}`)}
            </span>
          )}
          {rttEligible && sshRtt?.status === "measured" && sshRtt.millis !== undefined && (
            <span
              className="terminal-pane-rtt-badge"
              data-tier={sshRtt.millis < 80 ? "good" : sshRtt.millis < 250 ? "warn" : "slow"}
              title={t("terminal.rtt.tooltip", { ms: sshRtt.millis })}
            >
              {sshRtt.millis} ms
            </span>
          )}
          {rttEligible && sshRtt?.status === "timeout" && (
            <span className="terminal-pane-rtt-badge" data-tier="slow">
              {t("terminal.rtt.timeout")}
            </span>
          )}
          {onInspectFailure && !!pane.lastCommandExitCode && (
            <button type="button" className="terminal-pane-failure" onClick={onInspectFailure}
              aria-label={t("terminal.failure.inspect", { code: pane.lastCommandExitCode })}
              title={t("terminal.failure.inspect", { code: pane.lastCommandExitCode })}>
              exit {pane.lastCommandExitCode}
            </button>
          )}
          {allowProgramClipboard && <span title={t("terminal.clipboard.allowProgramHint")}>{t("terminal.clipboard.allowed")}</span>}
        </div>
      )}
      {previousSsh && previousSsh.generation !== pane.restartNonce && (
        <PreviousSshOutput
          key={previousSsh.generation}
          output={previousSsh.output}
          onCopy={() => copyRecentOutput(previousSsh.output)}
          onDismiss={() => setPreviousSsh(undefined)}
        />
      )}
      {searchOpen && !copyModeActive && (
        <div
          className="terminal-find-bar"
          role="search"
          aria-label={t("terminal.find")}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
              event.preventDefault();
              onSearchOpenChange(pane.paneId, false);
              terminalRef.current?.focus();
            }
          }}
        >
          <input
            ref={searchInputRef}
            type="search"
            className="terminal-find-input"
            aria-label={t("terminal.find")}
            aria-invalid={invalidRegex || undefined}
            placeholder={t("terminal.findPlaceholder")}
            value={searchQuery}
            onChange={(event) => {
              const next = event.target.value;
              setSearchQuery(next);
              runFind("next", next, { caseSensitive, regex: useRegex }, true);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (matchesCodeShortcut(event.nativeEvent, "Mod+Enter", copyModeApple)) {
                event.preventDefault();
                if (!event.repeat) startCopyMode(true);
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                runFind(event.shiftKey ? "previous" : "next");
              }
            }}
          />
          {invalidRegex && <span className="terminal-find-count" role="status">{t("terminal.findInvalidRegex")}</span>}
          {!invalidRegex && matchStatus && searchQuery && (
            <span className="terminal-find-count" role="status" aria-live="polite">
              {matchStatus.count > 0
                ? matchStatus.index < 0 ? t("terminal.findAtLeast", { count: matchStatus.count }) : `${matchStatus.index + 1}/${matchStatus.count}`
                : t("terminal.findNoMatches")}
            </span>
          )}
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
            aria-label={t("terminal.copyMode.title")}
            aria-keyshortcuts={copyModeApple ? "Meta+Enter" : "Control+Enter"}
            title={`${t("terminal.copyMode.title")} (${formatCommandShortcut("Mod+Enter", copyModeApple)})`}
            disabled={!findMatch}
            onClick={() => startCopyMode(true)}
          >
            <ActionIcon name="copy" />
          </button>
          <button
            type="button"
            className="terminal-find-btn"
            aria-label={t("terminal.findClose")}
            onClick={() => {
              onSearchOpenChange(pane.paneId, false);
              terminalRef.current?.focus();
            }}
          >
            <ActionIcon name="close" />
          </button>
        </div>
      )}

      {copyModeActive && (
        <div
          ref={copyBarRef}
          className="terminal-find-bar terminal-copy-mode"
          role="group"
          tabIndex={-1}
          aria-label={t("terminal.copyMode.title")}
          aria-describedby={`terminal-copy-hint-${pane.paneId}`}
          onMouseDown={(event) => event.preventDefault()}
          onKeyDown={handleCopyModeKey}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) stopCopyMode(false);
          }}
          onCopy={(event) => {
            const text = readCopyModeSelection();
            if (!text) return;
            event.preventDefault();
            event.clipboardData.setData("text/plain", text);
            setCopyFeedback("copied");
          }}
        >
          <strong>{t("terminal.copyMode.title")}</strong>
          <span id={`terminal-copy-hint-${pane.paneId}`} className="terminal-copy-hint">{t("terminal.copyMode.hint", { value0: formatCommandShortcut("Mod+C", copyModeApple) })}</span>
          {copyFeedback && <span role="status" className="terminal-copy-hint">{t(`terminal.copyMode.${copyFeedback}`)}</span>}
          <button type="button" className="terminal-find-btn" aria-label={t("terminal.paneMenu.copy")} onClick={copyModeSelection}>
            <ActionIcon name="copy" />
          </button>
          <button type="button" className="terminal-find-btn" aria-label={t("terminal.copyMode.exit")} onClick={() => stopCopyMode(true)}>
            <ActionIcon name="close" />
          </button>
        </div>
      )}

      {canSendOutOfBandInterrupt && !searchOpen && !copyModeActive && (
        <div
          className="terminal-sandbox-controls"
          style={{
            position: "absolute",
            top: 8,
            right: 12,
            zIndex: 4,
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <Button
            type="button"
            size="small"
            variant="ghost"
            title={t("terminal.sandbox.interruptHint")}
            onClick={handleSendInterrupt}
          >
            {t("terminal.sandbox.sendInterrupt")}
          </Button>
        </div>
      )}

      <div ref={hostRef} className="terminal-xterm-host"
        hidden={isDisconnectedPlaceholder}
        data-terminal-drop-active={(dropEligible && dropOverlayActive) || undefined}
        onFocus={() => { if (visible) onFocusPane(pane.paneId); }}
        onMouseMove={(event) => {
          const clientX = event.clientX;
          const clientY = event.clientY;
          if (timestampFrameRef.current) cancelAnimationFrame(timestampFrameRef.current);
          timestampFrameRef.current = requestAnimationFrame(() => {
            timestampFrameRef.current = 0;
            const term = terminalRef.current;
            const container = hostRef.current;
            if (!term || !container) {
              setTimestampTooltip((prev) => (prev ? null : prev));
              return;
            }
            let screen = xtermScreenRef.current;
            if (!screen || !screen.isConnected) {
              screen = container.querySelector<HTMLElement>(".xterm-screen");
              xtermScreenRef.current = screen;
            }
            if (!screen) {
              setTimestampTooltip((prev) => (prev ? null : prev));
              return;
            }
            const cell = terminalCellAtPoint(term, screen, { clientX, clientY });
            if (!cell) {
              lastHoverCellRef.current = null;
              setTimestampTooltip((prev) => (prev ? null : prev));
              return;
            }
            const prevCell = lastHoverCellRef.current;
            if (prevCell && prevCell.row === cell.row && prevCell.col === cell.column) {
              return;
            }
            lastHoverCellRef.current = { row: cell.row, col: cell.column };
            const lineText = terminalTextAtRow(term, cell.row);
            if (!lineText || cell.column >= lineText.length) {
              setTimestampTooltip((prev) => (prev ? null : prev));
              return;
            }
            const code = lineText.charCodeAt(cell.column);
            if (code < 48 || code > 57) {
              setTimestampTooltip((prev) => (prev ? null : prev));
              return;
            }
            const match = findUnixTimestampAtColumn(lineText, cell.column);
            if (!match) {
              setTimestampTooltip((prev) => (prev ? null : prev));
              return;
            }
            const bounds = container.getBoundingClientRect();
            const relX = Math.max(12, Math.min(bounds.width - 240, clientX - bounds.left + 12));
            const relY = Math.max(8, clientY - bounds.top - 34);
            setTimestampTooltip((prev) => (
              prev && prev.raw === match.raw && Math.abs(prev.x - relX) < 4 && Math.abs(prev.y - relY) < 4
                ? prev
                : { raw: match.raw, formattedLocal: match.formattedLocal, isoUtc: match.isoUtc, x: relX, y: relY }
            ));
          });
        }}
        onMouseLeave={() => {
          if (timestampFrameRef.current) {
            cancelAnimationFrame(timestampFrameRef.current);
            timestampFrameRef.current = 0;
          }
          lastHoverCellRef.current = null;
          setTimestampTooltip(null);
        }}
        onWheel={() => setTimestampTooltip(null)}
        onMouseDownCapture={(event) => {
          setTimestampTooltip(null);
          const tracking = terminalRef.current?.modes?.mouseTrackingMode;
          if (event.button === 0 && !event.ctrlKey) programCopyRef.current = undefined;
          if (event.button === 0 && (event.altKey || (tracking && tracking !== "none"))) markEdit();
        }}
        onCopy={(event) => {
          // WebKit can dispatch Edit > Copy without a keydown. xterm handles its own selections first.
          if (event.defaultPrevented || !event.clipboardData || terminalRef.current?.hasSelection()) return;
          const pending = currentProgramCopy();
          if (!pending || pending.copying) return;
          event.clipboardData.setData("text/plain", pending.text);
          event.preventDefault();
          programCopyRef.current = undefined;
        }}
        onInputCapture={markEdit}
        onCompositionStartCapture={markEdit}
        onPasteCapture={(event) => {
          if (!event.clipboardData) return;
          const withImages = screenshotUploadRef.current && typeof api.uploadScreenshot === "function";
          const snapshot = terminalPasteSnapshot(event.clipboardData, withImages);
          if (!snapshot.text && !snapshot.image && !snapshot.imageUnavailable) return;
          event.preventDefault();
          event.stopPropagation();
          pasteFromClipboard(snapshot);
        }}
      />

      {dropEligible && dropOverlayActive && (
        <div className="terminal-drop-overlay" aria-hidden="true">
          <div className="terminal-drop-overlay-pill">
            <ActionIcon name={remote ? "export" : "folder"} />
            <span>
              {remote
                ? t("terminal.drop.uploadToCwd", { value0: pane.cwd || "~" })
                : t("terminal.drop.insertPaths")}
            </span>
          </div>
        </div>
      )}

      {timestampTooltip && !copyModeActive && !paneMenu && (
        <div
          className="terminal-timestamp-tooltip"
          role="tooltip"
          style={{ left: `${timestampTooltip.x}px`, top: `${timestampTooltip.y}px` }}
        >
          <strong>{timestampTooltip.formattedLocal}</strong>
          <span>UTC: {timestampTooltip.isoUtc}</span>
        </div>
      )}

      {isDisconnectedPlaceholder && (
        <div className="terminal-disconnected-placeholder" role="region" aria-label={targetLabel}>
          <div className="terminal-disconnected-card">
            <div className="terminal-disconnected-header">
              <ActionIcon name={remote ? "server" : "terminal"} />
              <strong><bdi>{targetLabel}</bdi></strong>
            </div>
            <p className="terminal-disconnected-detail">
              {pane.restored
                ? t("terminal.restore.paneDescription")
                : t("terminal.connectionState.disconnected")}
            </p>
            {!remote && pane.requestedCwd && (
              <p className="terminal-disconnected-path"><bdi>{pane.requestedCwd}</bdi></p>
            )}
            <div className="terminal-disconnected-actions">
              <Button ref={reconnectButtonRef} type="button" size="small" onClick={() => onRestartPane(pane.paneId)}>
                {t(remote ? "terminal.reconnect" : "terminal.restore.startLocal")}
              </Button>
              <Button type="button" size="small" variant="ghost" onClick={() => onClosePane(pane.paneId)}>
                {t("terminal.menu.close")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {inlineAiContext && visible && isActive && inlineAiContext.sessionId === pane.sessionId && inlineAiContext.cwd === pane.cwd && (
        <TerminalInlineAiOverlay
          key={inlineAiContext.id}
          shell={pane.shellName}
          cwd={inlineAiContext.cwd}
          isRemote={remote}
          isProduction={Boolean(isProduction)}
          offline={inlineAiOffline}
          readRecentError={inlineAiContext.readRecentError}
          recentErrorCwd={inlineAiContext.failed?.cwd}
          selection={inlineAiContext.selection}
          selectionCwd={inlineAiContext.selectionCommand?.cwd}
          onPreview={api.previewInlineAiCommand}
          onCancel={api.cancelInlineAiCommand}
          onSuggest={api.suggestInlineAiCommand}
          onOpenSettings={onOpenAiSettings}
          onInsertCommand={(command, execute) => {
            const term = terminalRef.current;
            const writer = inputWriterRef.current;
            if (!term || !writer || writer.paused || pane.status !== "running" || !activeRef.current
              || !sessionIdRef.current || sessionIdRef.current !== inlineAiContext.sessionId) return false;
            if (execute && (!writer.idle || term.buffer.active.type !== "normal"
              || !commandHistoryRef.current?.isAtPrompt() || hasPendingInput())) return false;
            if (!execute && pasteQueue.current.pending >= 8) return false;
            markEdit();
            if (execute) {
              writer.write(`${command}\r`);
            } else {
              pasteFromClipboard({ text: command }, "inlineAi");
            }
            return true;
          }}
          onCopyCommand={(command) => copyText(command)}
          onSendToAgent={canSendAgent ? (prompt, { recentError, selection }) => {
            const failed = inlineAiContext.failed;
            const errorEvidence = recentError && failed ? terminalEvidence(pane, {
              kind: "terminal_command", command: failed, rawText: recentError,
              titleFallback: `#${failed.seq}`, preTruncated: inlineAiContext.errorTruncated,
            }) : undefined;
            const sameOutput = selection === recentError && inlineAiContext.selectionCommand?.id === failed?.id;
            const selectionEvidence = selection && !sameOutput ? terminalEvidence(pane, {
              kind: "terminal_selection", rawText: selection, selectionCwd: inlineAiContext.selectionCommand?.cwd,
              titleFallback: t("terminal.history.selectionFallback"),
            }) : undefined;
            const primary = errorEvidence ?? selectionEvidence;
            const additionalAttachment = errorEvidence && selectionEvidence?.attachment;
            const notice = t("terminal.paneMenu.sentToAgent");
            if (onSendAttachmentToAgent) return onSendAttachmentToAgent({
              attachment: primary?.attachment, additionalAttachment, prompt, notice, switchToWorkspace: true,
              cwd: primary ? primary.cwd : remote ? undefined : inlineAiContext.cwd,
            });
            const attachments = primary ? [primary.attachment] : [];
            if (additionalAttachment) attachments.push(additionalAttachment);
            return onSendToAgent?.(prompt + formatAttachmentsForPrompt(attachments), notice);
          } : undefined}
          onClose={(restoreFocus = true) => {
            setInlineAiContext(undefined);
            if (restoreFocus) terminalRef.current?.focus();
          }}
        />
      )}

      {pasteReview && visible && isActive && <TerminalPasteReview
        key={pasteReview.id}
        text={pasteReview.text}
        image={pasteReview.image}
        target={target}
        onChoose={finishPasteReview}
        classifyText={api.classifyCommand ? classifyPaste : undefined}
        isolatedPaste={Boolean(syncStatus?.enabled && !syncStatus.isolated)}
      />}

      {linePasteState && (
        <div className="terminal-pane-status-banner" role="status">
          <span>
            {t("terminal.pasteReview.lineByLineProgress", {
              sent: linePasteState.sent,
              total: linePasteState.total,
            })}
          </span>
          <Button
            type="button"
            size="small"
            variant="secondary"
            onClick={() => {
              linePasteCancelRef.current?.(true);
              terminalRef.current?.focus();
            }}
          >
            {t("terminal.pasteReview.stopSending")}
          </Button>
        </div>
      )}

      {(imageNotice || deferredImages) && (
        <div className="terminal-pane-status-banner" role="status">
          {imageNotice && <span>{t(`terminal.screenshot.${imageNotice.kind}`, {
            value0: "detail" in imageNotice ? imageNotice.detail : (pane.sshHostName ?? pane.shellName ?? "SSH"),
          })}</span>}
          {(imageNotice?.kind === "uploading" || imageNotice?.kind === "cancelling") && (
            <Button type="button" size="small" variant="secondary" disabled={imageNotice.kind === "cancelling"} onClick={() => {
              const upload = screenshotAbortRef.current;
              if (!upload) return;
              setImageNotice({ kind: "cancelling" });
              upload.abort();
              terminalRef.current?.focus();
            }}>{t("terminal.screenshot.cancel")}</Button>
          )}
          {deferredImages && <>
            <span>{t("terminal.screenshot.uploaded", { value0: deferredImages.paths.join(" ") })}</span>
            <Button type="button" size="small" onClick={() => {
              const term = terminalRef.current;
              if (!term || sessionIdRef.current !== deferredImages.sessionId || !inputWriterRef.current || inputWriterRef.current.paused) return;
              insertImagePaths(term, deferredImages.paths, true);
              term.focus();
              setDeferredImages(undefined);
            }}>{t("terminal.screenshot.insert")}</Button>
          </>}
          {imageNotice?.kind !== "uploading" && imageNotice?.kind !== "cancelling" && (
            <button className="terminal-find-btn" type="button" aria-label={t("terminal.screenshot.dismiss")} onClick={() => {
              setImageNotice(undefined);
              setDeferredImages(undefined);
            }}>
              <ActionIcon name="close" />
            </button>
          )}
        </div>
      )}

      {privilegePromptKind && pane.status === "running" && pane.sessionId && onFillPrivilegeSecret && (
        (privilegePromptKind === "sudo" && privilegeStatus?.hasSudo)
        || (privilegePromptKind === "totp" && privilegeStatus?.hasTotp)
      ) && (
        <div className="terminal-pane-status-banner" role="status">
          <span>
            {privilegePromptKind === "totp"
              ? t("terminal.privilege.totpPromptDetected")
              : t("terminal.privilege.sudoPromptDetected")}
          </span>
          {privilegeFill?.sessionId === pane.sessionId && privilegeFill.kind === privilegePromptKind && !privilegeFill.loading && (
            <span role="alert">{t("terminal.privilege.fillFailed")}</span>
          )}
          <div className="terminal-pane-status-actions">
            <Button
              type="button"
              size="small"
              variant="primary"
              busy={privilegeFill?.sessionId === pane.sessionId && privilegeFill.loading}
              onClick={() => void fillPrivilegePrompt(privilegePromptKind)}
            >
              {privilegePromptKind === "totp"
                ? t("terminal.privilege.fillTotp")
                : t("terminal.privilege.fillSudo")}
            </Button>
            <Button
              type="button"
              size="small"
              variant="ghost"
              disabled={privilegeFill?.sessionId === pane.sessionId && privilegeFill.loading}
              onClick={() => { setPrivilegePromptKind(null); setPrivilegeFill(undefined); }}
            >
              {t("ops.cancel")}
            </Button>
          </div>
        </div>
      )}

      {inputPaused && pane.status === "running" && <TerminalInputPausedBanner overflow={inputPaused === "overflow"} onResume={() => {
        if (inputWriterRef.current?.resume()) {
          setInputPaused(false);
          terminalRef.current?.focus();
        }
      }} />}

      {(pane.status === "exited" || pane.status === "error") && (
        <div className={remote ? "terminal-pane-status-banner terminal-ssh-status" : "terminal-pane-status-banner"} role="status">
          <span>
            {retrySsh && pane.status === "exited" && pane.connectionState === "linkDown"
              ? <SshReconnectCountdown
                  deadline={retrySsh.deadline}
                  onRetry={() => {
                    autoRetryRef.current = { generation: retrySsh.generation + 1, key: retrySsh.key };
                    setRetrySsh(undefined);
                    onRestartPane(pane.paneId);
                  }}
                  onCancel={() => setRetrySsh(undefined)}
                />
              : pane.status === "error"
                ? t("terminal.errorBanner", { value0: pane.errorMessage ?? "" })
                : pane.exitSignal
                  ? t("terminal.exitedWithSignal", { value0: pane.exitSignal })
                  : pane.exitCode === null || pane.exitCode === undefined
                  ? t("terminal.exitedBanner")
                  : t("terminal.exitedWithCode", { value0: pane.exitCode })}
            {remote && <span> {t("terminal.graceReconnect.hint")}</span>}
          </span>
          <div className="terminal-pane-status-actions">
            {pane.status === "exited" && <Button type="button" size="small" variant="secondary" onClick={() => {
              const term = terminalRef.current;
              copyRecentOutput(term ? recentTerminalOutput(term) : undefined);
            }}>{t("terminal.copyRecentOutput")}</Button>}
            {isFolderRecoveryError && api.pickFolder && (
              <Button type="button" size="small" onClick={() => void handleReauthorizeFolder()}>
                {t("terminal.sandbox.reselectFolder")}
              </Button>
            )}
            {isFolderRecoveryError && (
              <Button type="button" size="small" variant="ghost" onClick={handleFallbackToContainer}>
                {t("terminal.sandbox.useContainerFolder")}
              </Button>
            )}
            <Button type="button" size="small" onClick={() => onRestartPane(pane.paneId)}>
              {t(remote ? "terminal.reconnect" : "terminal.restart")}
            </Button>
            <Button type="button" size="small" variant="ghost" onClick={() => onClosePane(pane.paneId)}>
              {t("terminal.menu.close")}
            </Button>
          </div>
        </div>
      )}

      {paneMenu && visible && isActive && (
        <SchemaObjectMenu
          className="terminal-pane-menu"
          x={paneMenu.x}
          y={paneMenu.y}
          name={t("terminal.title")}
          showName={false}
          actions={paneMenuActions}
          onClose={(restoreFocus) => {
            setPaneMenu(null);
            if (restoreFocus) terminalRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}
