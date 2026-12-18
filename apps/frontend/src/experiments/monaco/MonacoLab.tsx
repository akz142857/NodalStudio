import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createMonacoLabSession, type MonacoLabSession, type MonacoLabStatus } from "./lab-session";
import { loadMonacoRuntime } from "./monaco-runtime";
import { monacoLabSamples } from "./samples";

type ThemeChoice = "system" | "light" | "dark";

const shell: CSSProperties = {
  display: "grid",
  gridTemplateRows: "auto 1fr auto",
  height: "100vh",
  background: "var(--ds-window)",
  color: "var(--ds-text)",
  fontFamily: "var(--ds-font-sans, system-ui)",
  fontSize: "var(--ds-font-size-sm, 12px)",
};
const bar: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", padding: 8, borderBottom: "1px solid var(--ds-border)" };
const footer: CSSProperties = { ...bar, borderBottom: "none", borderTop: "1px solid var(--ds-border)", fontFamily: "var(--ds-font-mono)" };

function setThemeAttribute(choice: ThemeChoice) {
  document.documentElement.dataset.theme = choice;
}

export function MonacoLab() {
  const hostRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<MonacoLabSession | null>(null);
  const [sampleId, setSampleId] = useState(monacoLabSamples[0].id);
  const [wordWrap, setWordWrap] = useState(false);
  const [theme, setTheme] = useState<ThemeChoice>("system");
  const [status, setStatus] = useState<MonacoLabStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let session: MonacoLabSession | null = null;
    try {
      session = createMonacoLabSession(loadMonacoRuntime(), host, setStatus);
      sessionRef.current = session;
      session.open(monacoLabSamples[0]);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      queueMicrotask(() => setError(message));
    }
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onScheme = () => session?.refreshTheme();
    media?.addEventListener("change", onScheme);
    const labHandle = {
      getText: () => sessionRef.current?.getText() ?? "",
      dispose: () => sessionRef.current?.dispose(),
    };
    (globalThis as { __nodalMonacoLab?: typeof labHandle }).__nodalMonacoLab = labHandle;
    return () => {
      media?.removeEventListener("change", onScheme);
      delete (globalThis as { __nodalMonacoLab?: typeof labHandle }).__nodalMonacoLab;
      session?.dispose();
      sessionRef.current = null;
    };
  }, []);

  const openSample = (id: string) => {
    const sample = monacoLabSamples.find((item) => item.id === id);
    if (!sample) return;
    setSampleId(id);
    sessionRef.current?.open(sample);
  };

  const resetSample = () => {
    const sample = monacoLabSamples.find((item) => item.id === sampleId);
    if (sample) sessionRef.current?.reset(sample);
  };

  const changeTheme = (choice: ThemeChoice) => {
    setTheme(choice);
    setThemeAttribute(choice);
    sessionRef.current?.refreshTheme();
  };

  return (
    <div style={shell} data-testid="monaco-lab">
      <div style={bar}>
        <strong>Monaco lab (M1, in-memory only)</strong>
        {monacoLabSamples.map((sample) => (
          <button key={sample.id} type="button" aria-pressed={sample.id === sampleId} onClick={() => openSample(sample.id)}>
            {sample.label}
          </button>
        ))}
        <button type="button" onClick={resetSample}>Reset sample</button>
        <button type="button" onClick={() => sessionRef.current?.markBaseline()}>Mark baseline</button>
        <label>
          <input
            type="checkbox"
            checked={wordWrap}
            onChange={(event) => {
              setWordWrap(event.target.checked);
              sessionRef.current?.setWordWrap(event.target.checked);
            }}
          />
          Word wrap
        </label>
        <select aria-label="Theme" value={theme} onChange={(event) => changeTheme(event.target.value as ThemeChoice)}>
          <option value="system">System</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </div>
      <div ref={hostRef} style={{ minHeight: 0, background: "var(--ds-surface)" }} />
      <div style={footer} aria-live="polite">
        {error ? `Monaco failed to start: ${error}` : status ? [
          status.uri,
          status.language,
          `${status.lineCount} lines`,
          `${status.selectionCount} selections`,
          status.eol,
          status.dirty ? "modified" : "baseline",
          `altVersion ${status.alternativeVersionId}`,
          status.composing ? "composing" : "",
          `${status.modelCount} models`,
        ].filter(Boolean).join(" · ") : "Loading…"}
      </div>
    </div>
  );
}
