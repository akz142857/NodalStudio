import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { HostTunnelRuntime, PortForwardRule, SshHostProfile } from "../../platform/ops";
import type { RemoteListeningPort, SessionForwardPlatform } from "../../platform/terminal";
import { ActionIcon, type ActionIconName } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { isKeyboardComposing } from "../keyboard-composition";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { OpsAgentRecovery, type RecoveryAuth } from "./ops/OpsAgentRecovery";
import { isTunnelActive } from "./ops/ops-store";
import { useSessionForwards } from "./useSessionForwards";

interface QuickPortPreset {
  name: string;
  port: number;
  kind: "http" | "db";
}

const QUICK_PORT_PRESETS: QuickPortPreset[] = [
  { name: "PostgreSQL", port: 5432, kind: "db" },
  { name: "MySQL", port: 3306, kind: "db" },
  { name: "Redis", port: 6379, kind: "db" },
  { name: "Jupyter", port: 8888, kind: "http" },
  { name: "Web / API", port: 8080, kind: "http" },
  { name: "Vite", port: 5173, kind: "http" },
  { name: "Ollama", port: 11434, kind: "http" },
];

const DB_SERVICE_NAMES = new Set([
  "PostgreSQL",
  "MySQL",
  "Redis",
  "MongoDB",
  "ClickHouse",
  "RabbitMQ",
  "Kafka",
  "Elasticsearch",
]);

const DB_PORTS = new Set([5432, 3306, 6379, 27017, 5672, 9092, 9009]);

const WEB_SERVICE_NAMES = new Set([
  "Web / API",
  "Vite",
  "TensorBoard",
  "HTTP Proxy",
  "Jupyter",
  "Grafana",
  "Prometheus",
  "MinIO",
  "Ollama",
  "RabbitMQ UI",
]);

const WEB_PORTS = new Set([80, 443, 3000, 3001, 4000, 4173, 5173, 5174, 6006, 8000, 8080, 8443, 8888, 9000, 9090, 11434, 15672]);

const LOCAL_ONLY_STORAGE_KEY = "nodalstudio:terminal:remote-ports:local-only";
const PROMOTE_DWELL_MS = 420;
const ARRIVE_GLOW_MS = 750;

type PortsTab = "all" | "forwarded" | "presets";
type PortStage = "connecting" | "connected";

interface PortRowModel {
  key: string;
  port: number;
  name: string;
  process?: string;
  pid?: number;
  bindAddress?: string;
  targetHost: string;
  kind: "http" | "db" | "other";
  canOpenBrowser: boolean;
  rule?: PortForwardRule;
  background: boolean;
  connected: boolean;
  pending: boolean;
  reconnecting: boolean;
  stopping: boolean;
  stage?: PortStage;
  address?: string;
  scheme: "http" | "https";
  isPresetOnly: boolean;
}

export interface TerminalRemotePortsPopoverProps {
  host: SshHostProfile;
  sessionId: string;
  discoverPorts: (sessionId: string) => Promise<RemoteListeningPort[]>;
  runtime?: HostTunnelRuntime;
  sessionForwards?: SessionForwardPlatform;
  onRecoverBackground?: (auth: RecoveryAuth) => void;
  onStopBackground?: (id: string) => Promise<void>;
  onCopyAddress: (address: string) => Promise<boolean>;
  onCopySshCommand?: (ruleId: string, sessionOwned: boolean) => Promise<void>;
  onOpenPreviewUrl: (url: string) => Promise<void>;
  onClose: () => void;
}

function readLocalOnlyPreference(): boolean {
  try {
    return window.localStorage.getItem(LOCAL_ONLY_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeLocalOnlyPreference(value: boolean) {
  try {
    window.localStorage.setItem(LOCAL_ONLY_STORAGE_KEY, value ? "1" : "0");
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function isLocalBindAddress(bindAddress?: string): boolean {
  return bindAddress === "127.0.0.1" || bindAddress === "::1" || bindAddress === "localhost";
}

function formatEndpoint(bindHost: string, bindPort: number): string {
  const host = bindHost.includes(":") && !bindHost.startsWith("[") ? `[${bindHost}]` : bindHost;
  return `${host}:${bindPort}`;
}

function classifyPortKind(port: number, name: string, preset?: QuickPortPreset): "http" | "db" | "other" {
  if (preset?.kind === "db" || DB_SERVICE_NAMES.has(name) || DB_PORTS.has(port)) return "db";
  if (preset?.kind === "http" || WEB_SERVICE_NAMES.has(name) || WEB_PORTS.has(port)) return "http";
  return "other";
}

function iconForKind(kind: PortRowModel["kind"]): ActionIconName {
  if (kind === "http") return "globe";
  if (kind === "db") return "database";
  return "server";
}

function parsePortNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

export function TerminalRemotePortsPopover({
  host,
  sessionId,
  discoverPorts,
  runtime,
  sessionForwards,
  onStopBackground,
  onRecoverBackground,
  onCopyAddress,
  onCopySshCommand,
  onOpenPreviewUrl,
  onClose,
}: TerminalRemotePortsPopoverProps) {
  const { t, locale } = useI18n();
  const [ports, setPorts] = useState<RemoteListeningPort[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastScannedAt, setLastScannedAt] = useState<Date | null>(null);
  const [feedback, setFeedback] = useState<{ message: string; failed?: boolean }>();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<PortsTab>("all");
  const [search, setSearch] = useState("");
  const [localOnly, setLocalOnly] = useState<boolean>(readLocalOnlyPreference);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [stagedPorts, setStagedPorts] = useState<number[]>([]);
  const [promotedKeys, setPromotedKeys] = useState<string[]>([]);

  const [customOpen, setCustomOpen] = useState(false);
  const [customRemotePort, setCustomRemotePort] = useState("");
  const [customLocalPort, setCustomLocalPort] = useState("");
  const [customName, setCustomName] = useState("");
  const [customTargetHost, setCustomTargetHost] = useState<"127.0.0.1" | "::1">("127.0.0.1");
  const { rules, listError, onForwardPort, onStopPort, forwardingPort, stoppingRuleId } =
    useSessionForwards(sessionForwards, sessionId, host.tunnels, refresh, onStopBackground);
  const [customError, setCustomError] = useState<string | null>(null);

  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    origin?: HTMLElement;
    portalHost?: HTMLElement;
    rowKey: string;
    title: string;
    actions: SchemaObjectMenuAction[];
  } | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const customRemoteRef = useRef<HTMLInputElement>(null);
  const customLocalRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const flipSnapshotsRef = useRef(new Map<string, number>());
  const pendingScrollKeyRef = useRef<string | null>(null);

  const triggerRefresh = useCallback(() => {
    setLoading(true);
    setError(null);
    setFeedback(undefined);
    setRefresh((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    void discoverPorts(sessionId).then((list) => {
      if (active) {
        setPorts(list);
        setLastScannedAt(new Date());
        setLoading(false);
      }
    }).catch((err) => {
      if (active) {
        setPorts([]);
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    });
    return () => { active = false; };
  }, [discoverPorts, sessionId, refresh]);

  useEffect(() => {
    if (!feedback || feedback.failed) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 2600);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  useEffect(() => {
    if (!copiedKey) return;
    const timer = window.setTimeout(() => setCopiedKey(null), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  const perform = useCallback(async (action: () => Promise<void>) => {
    setFeedback(undefined);
    try {
      await action();
    } catch (err) {
      setFeedback({ message: err instanceof Error ? err.message : String(err), failed: true });
    }
  }, []);

  const backgroundIds = useMemo(
    () => (isTunnelActive(runtime) ? runtime?.activeRuleIds ?? [] : []),
    [runtime],
  );
  const allRules = useMemo(() => [
    ...rules, ...host.tunnels.filter(({ id }) => backgroundIds.includes(id)),
  ], [backgroundIds, host.tunnels, rules]);
  const connectedIds = useMemo(
    () => [...rules.map(({ id }) => id),
      ...(runtime?.state === "connected" ? runtime.connectedRuleIds ?? backgroundIds : [])],
    [backgroundIds, rules, runtime],
  );

  const stagedPortSet = useMemo(() => new Set(stagedPorts), [stagedPorts]);
  const promotedKeySet = useMemo(() => new Set(promotedKeys), [promotedKeys]);

  const buildRowModel = useCallback((
    port: number,
    item?: RemoteListeningPort,
    explicitRule?: PortForwardRule,
    isPresetOnly = false,
  ): PortRowModel => {
    const preset = QUICK_PORT_PRESETS.find((entry) => entry.port === port);
    const targetHost = explicitRule?.targetHost ?? (item?.bindAddress === "::1" ? "::1" : "127.0.0.1");
    const matches = explicitRule
      ? [explicitRule]
      : allRules.filter((rule) =>
          rule.kind === "local"
          && rule.targetPort === port
          && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(rule.bindHost)
          && [targetHost, "localhost"].includes(rule.targetHost ?? "127.0.0.1"),
        );
    const rule = matches.find(({ id }) => connectedIds.includes(id))
      ?? matches[0];
    const background = Boolean(rule && backgroundIds.includes(rule.id));
    const name = rule?.name || item?.serviceHint || preset?.name || item?.process || "TCP";
    const kind = classifyPortKind(port, name, preset);
    const connected = Boolean(rule && connectedIds.includes(rule.id));
    const pending = forwardingPort === port || Boolean(rule && !connected);
    const session = rule && runtime?.sessions?.find(({ ruleIds }) => ruleIds.includes(rule.id));
    const reconnecting = background && (session?.state ?? runtime?.state) === "reconnecting";
    const stopping = Boolean(rule && stoppingRuleId === rule.id);
    const address = rule ? formatEndpoint(rule.bindHost, rule.bindPort) : undefined;
    const scheme = port === 443 || port === 8443 ? "https" : "http";
    const staged = stagedPortSet.has(port);
    const stage: PortStage | undefined = staged
      ? (connected ? "connected" : pending ? "connecting" : undefined)
      : undefined;
    return {
      key: explicitRule ? `rule:${explicitRule.id}` : `port:${port}`,
      background,
      port,
      name,
      process: item?.process,
      pid: item?.pid,
      bindAddress: item?.bindAddress,
      targetHost,
      kind,
      canOpenBrowser: kind !== "db",
      rule,
      connected,
      pending,
      reconnecting,
      stopping,
      stage,
      address,
      scheme,
      isPresetOnly,
    };
  }, [allRules, backgroundIds, connectedIds, forwardingPort, runtime?.sessions, runtime?.state, stagedPortSet, stoppingRuleId]);

  const { activeRows, listeningRows, presetRows, allRowsByPort } = useMemo(() => {
    const detectedByPort = new Map(ports.map((item) => [item.port, item]));
    const matchedRuleIds = new Set<string>();
    const byPort = new Map<number, PortRowModel>();
    const active: PortRowModel[] = [];
    const listening: PortRowModel[] = [];

    for (const item of ports) {
      const row = buildRowModel(item.port, item);
      byPort.set(item.port, row);
      if (row.rule && (row.connected || row.pending)) {
        matchedRuleIds.add(row.rule.id);
      }
      // Keep newly initiated forwards in place while connecting and during the brief green confirmation beat.
      if ((row.connected || row.pending) && !stagedPortSet.has(item.port)) {
        active.push(row);
      } else {
        listening.push(row);
      }
    }

    // Surface active local tunnels whose remote port wasn't detected (e.g., presets or custom forwards).
    for (const rule of allRules) {
      if (rule.kind !== "local" || rule.targetPort == null) continue;
      if (matchedRuleIds.has(rule.id)) continue;
      if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(rule.bindHost)) continue;
      if (!["127.0.0.1", "localhost", "::1"].includes(rule.targetHost ?? "127.0.0.1")) continue;
      const detected = detectedByPort.get(rule.targetPort);
      const isPresetStaged = !detected
        && stagedPortSet.has(rule.targetPort)
        && QUICK_PORT_PRESETS.some((preset) => preset.port === rule.targetPort);
      const row = buildRowModel(rule.targetPort, detected, rule, !detected);
      if (!byPort.has(rule.targetPort)) byPort.set(rule.targetPort, row);
      matchedRuleIds.add(rule.id);
      if (!isPresetStaged) {
        active.push(row);
      }
    }

    active.sort((a, b) => a.port - b.port);
    listening.sort((a, b) => a.port - b.port);

    const activePorts = new Set(active.map((row) => row.port));
    const presets = QUICK_PORT_PRESETS
      .filter((preset) => !detectedByPort.has(preset.port) && !activePorts.has(preset.port))
      .map((preset) => {
        const existing = byPort.get(preset.port);
        if (existing) return existing;
        const built = buildRowModel(preset.port, undefined, undefined, true);
        byPort.set(preset.port, built);
        return built;
      });

    return { activeRows: active, listeningRows: listening, presetRows: presets, allRowsByPort: byPort };
  }, [allRules, buildRowModel, ports, stagedPortSet]);

  const startInPlaceForward = useCallback(async (row: PortRowModel) => {
    setStagedPorts((current) => (current.includes(row.port) ? current : [...current, row.port]));
    setSelectedKey(row.key);
    try {
      await onForwardPort(row.port, row.name, row.targetHost);
    } catch (err) {
      setStagedPorts((current) => current.filter((port) => port !== row.port));
      throw err;
    }
  }, [onForwardPort]);

  // After a staged row turns green in place, hold briefly so the user sees the confirmation,
  // then snapshot row coordinates and promote it smoothly into the top Active Tunnels section.
  useEffect(() => {
    if (stagedPorts.length === 0) return;
    const prefersReducedMotion = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timers: number[] = [];

    for (const port of stagedPorts) {
      const row = allRowsByPort.get(port);
      if (row?.connected) {
        const key = row.key;
        const timer = window.setTimeout(() => {
          const snapshots = new Map<string, number>();
          for (const [rowKey, element] of rowRefs.current) {
            snapshots.set(rowKey, element.getBoundingClientRect().top);
          }
          flipSnapshotsRef.current = snapshots;
          pendingScrollKeyRef.current = key;
          setPromotedKeys((current) => (current.includes(key) ? current : [...current, key]));
          setStagedPorts((current) => current.filter((entry) => entry !== port));
        }, prefersReducedMotion ? 0 : PROMOTE_DWELL_MS);
        timers.push(timer);
      } else if (!row?.pending && forwardingPort !== port) {
        const timer = window.setTimeout(() => {
          setStagedPorts((current) => current.filter((entry) => entry !== port));
        }, 0);
        timers.push(timer);
      }
    }

    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [allRowsByPort, forwardingPort, stagedPorts]);

  useEffect(() => {
    if (promotedKeys.length === 0) return;
    const timer = window.setTimeout(() => setPromotedKeys([]), ARRIVE_GLOW_MS);
    return () => window.clearTimeout(timer);
  }, [promotedKeys]);

  // FLIP animation: smoothly glide the promoted green row upward into Active Tunnels
  // while neighboring rows gently close the gap.
  useLayoutEffect(() => {
    const snapshots = flipSnapshotsRef.current;
    if (snapshots.size === 0) return;
    flipSnapshotsRef.current = new Map();
    const promotedKey = pendingScrollKeyRef.current;
    pendingScrollKeyRef.current = null;

    const prefersReducedMotion = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (prefersReducedMotion) return;

    const container = contentRef.current;
    const containerRect = container?.getBoundingClientRect();
    const maxSlide = Math.max(240, (containerRect?.height ?? 420) * 0.9);

    if (promotedKey && container && containerRect) {
      const promotedEl = rowRefs.current.get(promotedKey);
      if (promotedEl) {
        const newRect = promotedEl.getBoundingClientRect();
        if (newRect.top < containerRect.top + 8) {
          container.scrollTo?.({ top: 0, behavior: "smooth" });
        }
      }
    }

    for (const [key, element] of rowRefs.current) {
      if (typeof element.animate !== "function") continue;
      const oldTop = snapshots.get(key);
      if (oldTop === undefined) continue;
      const newTop = element.getBoundingClientRect().top;
      const rawDelta = oldTop - newTop;
      if (Math.abs(rawDelta) <= 1) continue;
      const deltaY = Math.max(-maxSlide, Math.min(maxSlide, rawDelta));

      for (const anim of element.getAnimations?.() ?? []) {
        anim.cancel();
      }

      if (key === promotedKey) {
        element.animate(
          [
            {
              transform: `translate3d(0, ${deltaY}px, 0) scale(1.01)`,
              boxShadow: "var(--ds-shadow-floating)",
              position: "relative",
              zIndex: 4,
            },
            {
              transform: "translate3d(0, 0, 0) scale(1)",
              boxShadow: "0 0 0 transparent",
              position: "relative",
              zIndex: 4,
            },
          ],
          {
            duration: 440,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          },
        );
      } else {
        element.animate(
          [
            { transform: `translate3d(0, ${deltaY}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ],
          {
            duration: 320,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
          },
        );
      }
    }
  }, [activeRows, listeningRows, presetRows]);

  const normalizedQuery = search.trim().toLocaleLowerCase();

  const matchesSearch = useCallback((row: PortRowModel) => {
    if (!normalizedQuery) return true;
    const haystack = [
      String(row.port),
      `:${row.port}`,
      row.name,
      row.process ?? "",
      row.pid ? `pid ${row.pid}` : "",
      row.bindAddress ?? "",
      row.address ?? "",
    ].join(" ").toLocaleLowerCase();
    return normalizedQuery.split(/\s+/).every((term) => haystack.includes(term));
  }, [normalizedQuery]);

  const filteredActive = useMemo(
    () => activeRows.filter(matchesSearch),
    [activeRows, matchesSearch],
  );

  const filteredListening = useMemo(
    () => listeningRows.filter((row) => (!localOnly || isLocalBindAddress(row.bindAddress)) && matchesSearch(row)),
    [listeningRows, localOnly, matchesSearch],
  );

  const filteredPresets = useMemo(
    () => presetRows.filter(matchesSearch),
    [presetRows, matchesSearch],
  );

  const showFallbackPresetsInAll = activeTab === "all" && !loading && !error && ports.length === 0 && filteredPresets.length > 0;

  const visibleOrderedRows = useMemo(() => {
    if (activeTab === "forwarded") return filteredActive;
    if (activeTab === "presets") return filteredPresets;
    return [
      ...filteredActive,
      ...filteredListening,
      ...(showFallbackPresetsInAll ? filteredPresets : []),
    ];
  }, [activeTab, filteredActive, filteredListening, filteredPresets, showFallbackPresetsInAll]);

  const effectiveSelectedKey = useMemo(() => {
    if (selectedKey && visibleOrderedRows.some((row) => row.key === selectedKey)) {
      return selectedKey;
    }
    return null;
  }, [selectedKey, visibleOrderedRows]);

  const copyRowAddress = useCallback(async (row: PortRowModel) => {
    if (!row.address) return;
    await perform(async () => {
      if (!await onCopyAddress(row.address!)) throw new Error(t("terminal.copyMode.failed"));
      setCopiedKey(row.key);
      setFeedback({ message: t("ops.copiedEndpoint", { value0: row.address! }) });
    });
  }, [onCopyAddress, perform, t]);

  const openCustomForm = useCallback((prefill?: PortRowModel) => {
    setCustomError(null);
    if (prefill) {
      setCustomRemotePort(String(prefill.port));
      setCustomLocalPort(prefill.rule ? String(prefill.rule.bindPort) : String(prefill.port));
      setCustomName(prefill.name === "TCP" ? "" : prefill.name);
      setCustomTargetHost(prefill.targetHost === "::1" ? "::1" : "127.0.0.1");
    } else {
      setCustomRemotePort("");
      setCustomLocalPort("");
      setCustomName("");
      setCustomTargetHost("127.0.0.1");
    }
    setCustomOpen(true);
    window.requestAnimationFrame(() => {
      if (prefill) {
        customLocalRef.current?.focus();
        customLocalRef.current?.select();
      } else {
        customRemoteRef.current?.focus();
      }
    });
  }, []);

  const handleCustomSubmit = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    const remote = parsePortNumber(customRemotePort);
    if (remote == null) {
      setCustomError(t("terminal.remotePorts.invalidPort"));
      customRemoteRef.current?.focus();
      return;
    }
    let local: number | undefined;
    if (customLocalPort.trim()) {
      const parsedLocal = parsePortNumber(customLocalPort);
      if (parsedLocal == null) {
        setCustomError(t("terminal.remotePorts.invalidPort"));
        customLocalRef.current?.focus();
        return;
      }
      local = parsedLocal;
    }
    setCustomError(null);
    const label = customName.trim() || `Port ${remote}`;
    await perform(async () => {
      await onForwardPort(remote, label, customTargetHost, local);
      setCustomOpen(false);
    });
  }, [customLocalPort, customName, customRemotePort, customTargetHost, onForwardPort, perform, t]);

  const buildRowMenuActions = useCallback((row: PortRowModel): SchemaObjectMenuAction[] => {
    if (row.connected && row.address) {
      const actions: SchemaObjectMenuAction[] = [
        {
          label: t("ops.menu.copyTunnelEndpoint"),
          run: () => void copyRowAddress(row),
        },
        {
          label: t("terminal.remotePorts.openHttp"),
          run: () => void perform(() => onOpenPreviewUrl(`http://${row.address}`)),
        },
        {
          label: t("terminal.remotePorts.openHttps"),
          run: () => void perform(() => onOpenPreviewUrl(`https://${row.address}`)),
        },
      ];
      if (row.rule && onCopySshCommand) {
        actions.push({
          label: t("ops.menu.copyTunnelCommand"),
          separatorBefore: true,
          run: () => void perform(async () => {
            await onCopySshCommand(row.rule!.id, !row.background);
            setFeedback({ message: t("terminal.remotePorts.copiedCommand") });
          }),
        });
      }
      if (row.rule && (!row.background || onStopBackground)) {
        actions.push({
          label: t("terminal.remotePorts.stopForward"),
          separatorBefore: true,
          danger: true,
          run: () => void perform(() => onStopPort(row.rule!.id, row.background)),
        });
      }
      return actions;
    }
    return [
      {
        label: t("terminal.remotePorts.forward"),
        disabled: row.pending || forwardingPort === row.port,
        run: () => void perform(() => startInPlaceForward(row)),
      },
      {
        label: t("terminal.remotePorts.forwardCustomLocal"),
        disabled: row.pending,
        run: () => openCustomForm(row),
      },
    ];
  }, [copyRowAddress, forwardingPort, onCopySshCommand, onOpenPreviewUrl, onStopBackground, onStopPort, openCustomForm, perform, startInPlaceForward, t]);

  const openRowContextMenu = useCallback((
    event: ReactMouseEvent<HTMLElement>,
    row: PortRowModel,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setSelectedKey(row.key);
    const actions = buildRowMenuActions(row);
    const title = `${row.name} :${row.port}`;
    const portalHost = event.currentTarget.closest<HTMLElement>("dialog[open]") ?? undefined;
    setMenu({ x: event.clientX, y: event.clientY, origin: event.currentTarget, portalHost, rowKey: row.key, title, actions });
  }, [buildRowMenuActions]);

  const handleDialogKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
    const mod = event.metaKey || event.ctrlKey;
    const target = event.target as HTMLElement | null;
    const inInput = target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement;

    if (mod && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
      return;
    }
    if (mod && event.key.toLowerCase() === "r") {
      event.preventDefault();
      event.stopPropagation();
      triggerRefresh();
      return;
    }
    if (event.key === "Escape") {
      if (customOpen) {
        event.preventDefault();
        event.stopPropagation();
        setCustomOpen(false);
        return;
      }
      if (target === searchInputRef.current && search.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        setSearch("");
        return;
      }
      return;
    }
    if (inInput && target !== searchInputRef.current) return;

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (visibleOrderedRows.length === 0) return;
      event.preventDefault();
      const idx = effectiveSelectedKey
        ? visibleOrderedRows.findIndex((row) => row.key === effectiveSelectedKey)
        : -1;
      const nextIdx = event.key === "ArrowDown"
        ? (idx + 1) % visibleOrderedRows.length
        : (idx <= 0 ? visibleOrderedRows.length - 1 : idx - 1);
      const nextRow = visibleOrderedRows[nextIdx];
      if (nextRow) {
        setSelectedKey(nextRow.key);
        rowRefs.current.get(nextRow.key)?.scrollIntoView?.({ block: "nearest" });
      }
      return;
    }

    if (event.key === "Enter" && !inInput && !target?.closest("button") && effectiveSelectedKey) {
      const row = visibleOrderedRows.find((entry) => entry.key === effectiveSelectedKey);
      if (!row) return;
      event.preventDefault();
      if (row.connected && row.address) {
        if (row.canOpenBrowser) {
          void perform(() => onOpenPreviewUrl(`${row.scheme}://${row.address}`));
        } else {
          void copyRowAddress(row);
        }
      } else if (!row.pending) {
        void perform(() => startInPlaceForward(row));
      }
      return;
    }

    if (mod && event.key.toLowerCase() === "c" && !inInput && effectiveSelectedKey) {
      const selection = window.getSelection?.()?.toString();
      if (selection) return;
      const row = visibleOrderedRows.find((entry) => entry.key === effectiveSelectedKey);
      if (row?.connected && row.address) {
        event.preventDefault();
        void copyRowAddress(row);
      }
    }
  }, [copyRowAddress, customOpen, effectiveSelectedKey, onOpenPreviewUrl, perform, search.length, startInPlaceForward, triggerRefresh, visibleOrderedRows]);

  function renderBindScope(bindAddress?: string) {
    if (!bindAddress) {
      return <span className="terminal-port-scope">{t("terminal.remotePorts.presetBadge")}</span>;
    }
    if (bindAddress === "127.0.0.1" || bindAddress === "localhost") {
      return <span className="terminal-port-scope" title={bindAddress}>{t("terminal.remotePorts.scopeLocal")}</span>;
    }
    if (bindAddress === "::1") {
      return <span className="terminal-port-scope" title={bindAddress}>{t("terminal.remotePorts.scopeIpv6Local")}</span>;
    }
    if (bindAddress === "0.0.0.0") {
      return <span className="terminal-port-scope" data-exposed="true" title={bindAddress}>{t("terminal.remotePorts.scopeAll")}</span>;
    }
    return <span className="terminal-port-scope" title={bindAddress}><code>{bindAddress}</code></span>;
  }

  function renderPortRow(row: PortRowModel) {
    const selected = effectiveSelectedKey === row.key;
    const isCopied = copiedKey === row.key;
    const isPromoted = promotedKeySet.has(row.key);
    const detailParts: string[] = [];
    if (row.rule) detailParts.push(t(row.background ? "terminal.remotePorts.background" : "terminal.remotePorts.session"));
    if (row.process && row.process !== row.name) detailParts.push(row.process);
    if (row.pid) detailParts.push(`PID ${row.pid}`);
    const detailText = detailParts.join(" · ");
    const fullTitle = [
      `${row.name} :${row.port}`,
      detailText,
      row.bindAddress ? `${row.bindAddress}:${row.port}` : undefined,
      row.address ? `→ ${row.address}` : undefined,
    ].filter(Boolean).join(" · ");

    return (
      <li
        key={row.key}
        ref={(node) => {
          if (node) rowRefs.current.set(row.key, node);
          else rowRefs.current.delete(row.key);
        }}
        className="terminal-port-row"
        data-active={row.connected || row.pending || undefined}
        data-stage={row.stage}
        data-promoted={isPromoted || undefined}
        data-selected={selected || undefined}
        onClick={() => setSelectedKey(row.key)}
        onContextMenu={(event) => openRowContextMenu(event, row)}
      >
        <div className="terminal-port-col-port" title={fullTitle}>
          <ActionIcon name={iconForKind(row.kind)} className="terminal-port-kind-icon" />
          <code className="terminal-port-number">:{row.port}</code>
        </div>

        <div className="terminal-port-col-service" title={fullTitle}>
          <strong className="terminal-port-name">{row.name}</strong>
          {detailText && <span className="terminal-port-meta">{detailText}</span>}
        </div>

        <div className="terminal-port-col-endpoint">
          {row.connected && row.address ? (
            <button
              type="button"
              className="terminal-port-endpoint-pill"
              data-copied={isCopied || undefined}
              data-stage={row.stage}
              title={t("ops.menu.copyTunnelEndpoint")}
              aria-label={t("ops.inspect.copy", { value0: row.address })}
              onClick={(event) => {
                event.stopPropagation();
                void copyRowAddress(row);
              }}
            >
              <span className="ops-host-status-dot" data-state="connected" aria-hidden="true" />
              <code>{row.address}</code>
              <ActionIcon name={isCopied ? "check" : "copy"} className="terminal-port-copy-icon" />
            </button>
          ) : row.pending ? (
            <span className="terminal-port-status-pill" data-stage="connecting" role="status">
              <span
                className="ops-host-status-dot"
                data-state={row.reconnecting ? "reconnecting" : "connecting"}
                aria-hidden="true"
              />
              <span>{t(row.reconnecting ? "ops.status.reconnecting" : "ops.status.connecting")}</span>
            </span>
          ) : (
            renderBindScope(row.bindAddress)
          )}
        </div>

        <div className="terminal-port-col-actions">
          {row.connected && row.address ? (
            <>
              {row.canOpenBrowser && (
                <Button
                  size="small"
                  className="terminal-port-open-btn"
                  onClick={(event) => {
                    event.stopPropagation();
                    void perform(() => onOpenPreviewUrl(`${row.scheme}://${row.address}`));
                  }}
                >
                  {t("terminal.remotePorts.openBrowser")}
                </Button>
              )}
              {row.rule && (!row.background || onStopBackground) && (
                <IconButton
                  icon="stop"
                  className="terminal-port-stop-btn"
                  disabled={row.stopping}
                  label={t("terminal.remotePorts.stopService", { name: row.name, port: String(row.port) })}
                  onClick={(event) => {
                    event.stopPropagation();
                    setStagedPorts((current) => current.filter((port) => port !== row.port));
                    void perform(() => onStopPort(row.rule!.id, row.background));
                  }}
                />
              )}
            </>
          ) : row.pending ? (
            row.rule && (!row.background || onStopBackground) ? (
              <IconButton
                icon="stop"
                className="terminal-port-stop-btn"
                disabled={row.stopping}
                label={t("terminal.remotePorts.stopService", { name: row.name, port: String(row.port) })}
                onClick={(event) => {
                  event.stopPropagation();
                  setStagedPorts((current) => current.filter((port) => port !== row.port));
                  void perform(() => onStopPort(row.rule!.id, row.background));
                }}
              />
            ) : null
          ) : (
            <Button
              size="small"
              className="terminal-port-forward-btn"
              disabled={forwardingPort === row.port}
              busy={forwardingPort === row.port}
              aria-label={t("terminal.remotePorts.forwardService", { name: row.name, port: String(row.port) })}
              onClick={(event) => {
                event.stopPropagation();
                void perform(() => startInPlaceForward(row));
              }}
            >
              {t("terminal.remotePorts.forward")}
            </Button>
          )}
        </div>
      </li>
    );
  }

  const inlineAlert = feedback?.failed ? feedback.message : listError
    ?? (error ? `${t("terminal.remotePorts.scanFailed")} ${error}` : null);

  const statusText = feedback && !feedback.failed
    ? feedback.message
    : lastScannedAt
      ? t("terminal.remotePorts.lastScanned", {
          time: lastScannedAt.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
        })
      : t("terminal.remotePorts.shortcutsHint");

  const hasNonLocalPorts = useMemo(
    () => listeningRows.some((row) => !isLocalBindAddress(row.bindAddress)),
    [listeningRows],
  );

  return (
    <ModalSurface label={t("terminal.remotePorts.title")} onDismiss={onClose}>
      <div className="terminal-dialog-backdrop">
        <div
          className="ds-surface terminal-dialog terminal-remote-ports-dialog"
          onKeyDown={handleDialogKeyDown}
        >
          <header data-dialog-titlebar>
            <div className="terminal-ports-title-group">
              <h2>{t("terminal.remotePorts.title")}</h2>
              <span className="terminal-ports-host-pill" title={`${host.username}@${host.host}:${host.port}`}>
                <span className="ops-host-status-dot" data-state="connected" aria-hidden="true" />
                <span>{host.name}</span>
              </span>
            </div>

            <div className="terminal-ports-header-controls">
              <div className="terminal-ports-segmented" role="tablist" aria-label={t("terminal.remotePorts.filterTabs")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "all"}
                  onClick={() => setActiveTab("all")}
                >
                  {t("terminal.remotePorts.tabAll")}
                  <span className="terminal-ports-tab-count">{activeRows.length + listeningRows.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "forwarded"}
                  onClick={() => setActiveTab("forwarded")}
                >
                  {t("terminal.remotePorts.tabForwarded")}
                  <span className="terminal-ports-tab-count" data-positive={activeRows.length > 0 || undefined}>
                    {activeRows.length}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "presets"}
                  onClick={() => setActiveTab("presets")}
                >
                  {t("terminal.remotePorts.tabPresets")}
                </button>
              </div>

              <Button
                size="small"
                variant="ghost"
                busy={loading}
                className="terminal-ports-refresh-btn"
                aria-label={t("terminal.remotePorts.refresh")}
                title={`${t("terminal.remotePorts.refresh")} (⌘R)`}
                onClick={triggerRefresh}
              >
                <ActionIcon name="refresh" className={loading ? "terminal-ports-spin" : undefined} />
              </Button>
            </div>
          </header>

          <div className="terminal-ports-toolbar">
            <div className="terminal-ports-search">
              <ActionIcon name="search" className="terminal-ports-search-icon" />
              <input
                ref={searchInputRef}
                type="search"
                value={search}
                placeholder={t("terminal.remotePorts.searchPlaceholder")}
                aria-label={t("terminal.remotePorts.searchPlaceholder")}
                onChange={(event) => setSearch(event.target.value)}
              />
              {search && (
                <button
                  type="button"
                  className="terminal-ports-search-clear"
                  aria-label={t("terminal.remotePorts.clearSearch")}
                  onClick={() => {
                    setSearch("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <ActionIcon name="close" />
                </button>
              )}
            </div>

            {activeTab !== "presets" && (hasNonLocalPorts || localOnly) && (
              <button
                type="button"
                className="terminal-ports-filter-chip"
                aria-pressed={localOnly}
                title={t("terminal.remotePorts.localOnlyHint")}
                onClick={() => {
                  const next = !localOnly;
                  setLocalOnly(next);
                  writeLocalOnlyPreference(next);
                }}
              >
                {t("terminal.remotePorts.localOnly")}
              </button>
            )}

            <Button
              size="small"
              variant={customOpen ? "primary" : "ghost"}
              className="terminal-ports-add-btn"
              aria-expanded={customOpen}
              onClick={() => (customOpen ? setCustomOpen(false) : openCustomForm())}
            >
              <ActionIcon name="add" />
              <span>{t("terminal.remotePorts.addCustom")}</span>
            </Button>
          </div>

          {customOpen && (
            <form className="terminal-ports-custom-form" onSubmit={(event) => void handleCustomSubmit(event)}>
              <div className="terminal-ports-custom-fields">
                <label>
                  <span>{t("terminal.remotePorts.customRemotePort")}</span>
                  <input
                    ref={customRemoteRef}
                    type="text"
                    inputMode="numeric"
                    placeholder="8080"
                    value={customRemotePort}
                    onChange={(event) => setCustomRemotePort(event.target.value)}
                  />
                </label>
                <label>
                  <span>{t("terminal.remotePorts.customLocalPort")}</span>
                  <input
                    ref={customLocalRef}
                    type="text"
                    inputMode="numeric"
                    placeholder={customRemotePort || t("terminal.remotePorts.customAuto")}
                    value={customLocalPort}
                    onChange={(event) => setCustomLocalPort(event.target.value)}
                  />
                </label>
                <label className="terminal-ports-custom-name">
                  <span>{t("terminal.remotePorts.customLabel")}</span>
                  <input
                    type="text"
                    placeholder="Web / API"
                    value={customName}
                    onChange={(event) => setCustomName(event.target.value)}
                  />
                </label>
                <label className="terminal-ports-custom-host">
                  <span>{t("terminal.remotePorts.customTarget")}</span>
                  <select
                    value={customTargetHost}
                    onChange={(event) => setCustomTargetHost(event.target.value === "::1" ? "::1" : "127.0.0.1")}
                  >
                    <option value="127.0.0.1">127.0.0.1</option>
                    <option value="::1">::1</option>
                  </select>
                </label>
              </div>
              <div className="terminal-ports-custom-actions">
                {customError && <span role="alert" className="terminal-ports-custom-error">{customError}</span>}
                <Button size="small" variant="ghost" type="button" onClick={() => setCustomOpen(false)}>
                  {t("terminal.remotePorts.cancel")}
                </Button>
                <Button size="small" variant="primary" type="submit" disabled={forwardingPort !== null}>
                  {t("terminal.remotePorts.forward")}
                </Button>
              </div>
            </form>
          )}

          <div ref={contentRef} className="terminal-ports-content">
            {inlineAlert && (
              <div className="terminal-ports-alert-banner" role="alert">
                <ActionIcon name="warning" />
                <span>{inlineAlert}</span>
                {(error || listError) && (
                  <Button size="small" variant="ghost" onClick={triggerRefresh}>
                    {t("terminal.remotePorts.retry")}
                  </Button>
                )}
              </div>
            )}

            {onRecoverBackground && activeTab !== "presets" && (
              <OpsAgentRecovery host={host} runtime={runtime} inTerminal onSwitch={onRecoverBackground} />
            )}

            {activeTab !== "presets" && filteredActive.length > 0 && (
              <section aria-label={t("terminal.remotePorts.forwardedSection")}>
                <div className="terminal-ports-section-head">
                  <h3>{t("terminal.remotePorts.forwardedSection")}</h3>
                  <span className="terminal-ports-section-count">{filteredActive.length}</span>
                </div>
                <ul className="terminal-ports-list" role="list">
                  {filteredActive.map(renderPortRow)}
                </ul>
              </section>
            )}

            {activeTab === "forwarded" && filteredActive.length === 0 && (
              <div className="terminal-ports-empty-state" role="status">
                <ActionIcon name="tunnel" />
                <p>{normalizedQuery ? t("terminal.remotePorts.noMatches") : t("terminal.remotePorts.noForwarded")}</p>
              </div>
            )}

            {activeTab === "all" && (
              <section aria-label={t("terminal.remotePorts.detected")}>
                <div className="terminal-ports-section-head">
                  <h3>{t("terminal.remotePorts.detected")}</h3>
                  {!loading && <span className="terminal-ports-section-count">{filteredListening.length}</span>}
                </div>
                {loading && (
                  <div className="terminal-ports-empty-state" role="status">
                    <ActionIcon name="refresh" className="terminal-ports-spin" />
                    <p>{t("terminal.remotePorts.scanning")}</p>
                  </div>
                )}
                {!loading && !error && filteredListening.length === 0 && (
                  <p className="terminal-ports-muted-note" role="status">
                    {normalizedQuery
                      ? t("terminal.remotePorts.noMatches")
                      : localOnly && listeningRows.length > 0
                        ? t("terminal.remotePorts.noLocalMatches")
                        : ports.length === 0
                          ? t("terminal.remotePorts.empty")
                          : t("terminal.remotePorts.allForwarded")}
                  </p>
                )}
                {filteredListening.length > 0 && (
                  <ul className="terminal-ports-list" role="list">
                    {filteredListening.map(renderPortRow)}
                  </ul>
                )}
              </section>
            )}

            {(activeTab === "presets" || showFallbackPresetsInAll) && (
              <section aria-label={t("terminal.remotePorts.presets")}>
                <div className="terminal-ports-section-head">
                  <h3>{t("terminal.remotePorts.presets")}</h3>
                  <span className="terminal-ports-section-count">{filteredPresets.length}</span>
                </div>
                {filteredPresets.length > 0 ? (
                  <>
                    <ul className="terminal-ports-list" role="list">
                      {filteredPresets.map(renderPortRow)}
                    </ul>
                    <p className="terminal-ports-muted-note">{t("terminal.remotePorts.hint")}</p>
                  </>
                ) : (
                  <p className="terminal-ports-muted-note" role="status">
                    {normalizedQuery ? t("terminal.remotePorts.noMatches") : t("terminal.remotePorts.allPresetsActive")}
                  </p>
                )}
              </section>
            )}
          </div>

          <footer className="terminal-dialog-actions">
            <span className="terminal-ports-footer-status" role="status">
              {statusText}
            </span>
            <Button size="small" data-modal-focus onClick={onClose}>
              {t("terminal.menu.close")}
            </Button>
          </footer>
          <DialogGrip windowKey="terminal-ports" />
        </div>
      </div>
      {menu && (
        <SchemaObjectMenu
          x={menu.x}
          y={menu.y}
          origin={menu.origin}
          portalHost={menu.portalHost}
          name={menu.title}
          actions={menu.actions}
          onClose={() => setMenu(null)}
        />
      )}
    </ModalSurface>
  );
}
