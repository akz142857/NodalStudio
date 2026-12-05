import type { Terminal } from "@xterm/xterm";
import { hasActiveTerminalComposition } from "./terminal-input";

const MAX_SAMPLES = 500;
const SAMPLE_TIMEOUT = 10_000;
const STORAGE_KEY = "nodalstudio.terminalPerf";
const PROBE_OSC = 777;
const PROBE_MARKER = "nodal-perf;";

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

type TerminalPerfMetric = "keyToComposeMs" | "commitToIpcDoneMs" | "writeToIpcDoneMs" | "probeToRenderMs";
type TerminalPerfReport = { enabled: boolean } & Record<TerminalPerfMetric, LatencySummary>;
type SampleStart = { time: number; generation: number };

interface TerminalPerfApi {
  enable: () => void;
  disable: () => void;
  reset: () => void;
  report: () => TerminalPerfReport;
  probeLocalEcho: () => boolean;
}

declare global {
  interface Window {
    __nodalTerminalPerf?: TerminalPerfApi;
  }
}

function readInitialEnabled(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage?.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function summarize(samples: number[]): LatencySummary {
  if (!samples.length) return { count: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (ratio: number) => Number(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio))].toFixed(2));
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

const samples: Record<TerminalPerfMetric, number[]> = {
  keyToComposeMs: [],
  commitToIpcDoneMs: [],
  writeToIpcDoneMs: [],
  probeToRenderMs: [],
};
const echoProbes = new WeakMap<Element, () => boolean>();
let enabled = readInitialEnabled();
let generation = 0;

function startSample(): SampleStart {
  return { time: performance.now(), generation };
}

function sampleIsCurrent(sample: SampleStart) {
  return enabled && sample.generation === generation && performance.now() - sample.time < SAMPLE_TIMEOUT;
}

function recordSample(metric: TerminalPerfMetric, sample: SampleStart) {
  if (!sampleIsCurrent(sample)) return;
  const bucket = samples[metric];
  bucket.push(performance.now() - sample.time);
  if (bucket.length > MAX_SAMPLES) bucket.shift();
}

function ensureGlobalApi() {
  if (typeof window === "undefined" || window.__nodalTerminalPerf) return;
  window.__nodalTerminalPerf = {
    enable: () => {
      enabled = true;
      try { window.localStorage?.setItem(STORAGE_KEY, "1"); } catch { /* ignore */ }
    },
    disable: () => {
      enabled = false;
      generation++;
      try { window.localStorage?.removeItem(STORAGE_KEY); } catch { /* ignore */ }
    },
    reset: () => {
      generation++;
      Object.values(samples).forEach((bucket) => { bucket.length = 0; });
    },
    report: () => ({
      enabled,
      keyToComposeMs: summarize(samples.keyToComposeMs),
      commitToIpcDoneMs: summarize(samples.commitToIpcDoneMs),
      writeToIpcDoneMs: summarize(samples.writeToIpcDoneMs),
      probeToRenderMs: summarize(samples.probeToRenderMs),
    }),
    probeLocalEcho: () => Boolean(document.activeElement && echoProbes.get(document.activeElement)?.()),
  };
}

/**
 * The local test process advertises readiness with OSC 777 ; nodal-perf;ready and
 * reads one 37-byte ASCII probe (no Return). It prints a visible echo followed by
 * OSC 777 ; nodal-perf;echo;<probe>. Only the matching nonce can complete a sample.
 */
function bindEchoProbe(
  term: Pick<Terminal, "parser" | "onRender">,
  textarea: HTMLTextAreaElement,
  writeProbe: (data: string) => boolean,
) {
  let ready: SampleStart | undefined;
  let pending: { id: string; sample: SampleStart; echoed: boolean } | undefined;
  const osc = term.parser.registerOscHandler(PROBE_OSC, (payload) => {
    if (!payload.startsWith(PROBE_MARKER)) return false;
    if (enabled && payload === `${PROBE_MARKER}ready`) ready = startSample();
    if (pending && payload === `${PROBE_MARKER}echo;${pending.id}`) pending.echoed = true;
    return true;
  });
  const render = term.onRender(() => {
    if (!pending?.echoed) return;
    if (textarea.ownerDocument.activeElement === textarea) recordSample("probeToRenderMs", pending.sample);
    pending = undefined;
  });
  echoProbes.set(textarea, () => {
    if (!ready || !sampleIsCurrent(ready) || (pending && sampleIsCurrent(pending.sample))) return false;
    const id = `NODAL${crypto.randomUUID().replaceAll("-", "")}`;
    pending = { id, sample: startSample(), echoed: false };
    if (!writeProbe(id)) {
      pending = undefined;
      return false;
    }
    ready = undefined;
    return true;
  });
  return {
    dispose() {
      echoProbes.delete(textarea);
      render.dispose();
      osc.dispose();
    },
  };
}

export function attachTerminalInputPerf(
  term: Pick<Terminal, "textarea" | "parser" | "onRender">,
  writeProbe?: (data: string) => boolean,
) {
  ensureGlobalApi();
  const { textarea } = term;
  const probe = textarea && writeProbe ? bindEchoProbe(term, textarea, writeProbe) : undefined;
  let composingKey: SampleStart | undefined;
  let dispatchingCommit: SampleStart | undefined;
  let disposed = false;

  const onKeyDown = (event: KeyboardEvent) => {
    composingKey = enabled && (event.isComposing || event.keyCode === 229 || hasActiveTerminalComposition(event.target))
      ? startSample() : undefined;
  };
  const onCompositionUpdate = () => {
    if (composingKey) recordSample("keyToComposeMs", composingKey);
    composingKey = undefined;
  };
  const beginCommit = (event: CompositionEvent) => {
    composingKey = undefined;
    dispatchingCommit = enabled && event.data ? startSample() : undefined;
  };
  const endCommit = () => { dispatchingCommit = undefined; };
  textarea?.addEventListener("keydown", onKeyDown, true);
  textarea?.addEventListener("compositionupdate", onCompositionUpdate, true);
  textarea?.addEventListener("compositionend", beginCommit, true);
  textarea?.addEventListener("compositionend", endCommit);

  return {
    synchronousCommitSample() {
      // WebKit emits onData during compositionend. A later onData in another task
      // cannot be distinguished safely from a protocol reply or the next key.
      const sample = dispatchingCommit;
      dispatchingCommit = undefined;
      return sample ? () => { if (!disposed) recordSample("commitToIpcDoneMs", sample); } : undefined;
    },
    measureWrite(send: () => Promise<void>) {
      if (!enabled) return send();
      const sample = startSample();
      return send().then(() => {
        if (!disposed) recordSample("writeToIpcDoneMs", sample);
      });
    },
    dispose() {
      disposed = true;
      probe?.dispose();
      textarea?.removeEventListener("keydown", onKeyDown, true);
      textarea?.removeEventListener("compositionupdate", onCompositionUpdate, true);
      textarea?.removeEventListener("compositionend", beginCommit, true);
      textarea?.removeEventListener("compositionend", endCommit);
    },
  };
}
