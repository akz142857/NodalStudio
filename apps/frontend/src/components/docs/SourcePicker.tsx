import { useState } from "react";
import { useI18n } from "../../i18n";
import { Button } from "../../design-system/Button";
import { errorText } from "./error";
import { capture, type Source } from "./sources";
import { sections } from "./retrieve";
import type { Session } from "./session";

// A name hit only grants the picker a path. Load the document on demand and
// let the user identify the exact range before it enters the request.
export function SourcePicker({ session, path, disabled, add, whole = false }: {
  session: Session;
  path: string;
  disabled: boolean;
  whole?: boolean;
  add: (source: Source) => void;
}) {
  const { t } = useI18n();
  const [parts, setParts] = useState<Source[]>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [index, choose] = useState(0);
  const part = parts?.[index];
  async function load() {
    const root = session.root;
    if (busy || !root || session.busy) return;
    setBusy(true);
    fail("");
    try {
      const [source] = await capture(session, [path]);
      if (root !== session.root) throw new Error("changed");
      const choices = sections(source, []);
      if (!choices.length) throw new Error("invalid");
      setParts(whole ? [source, ...choices] : choices);
      choose(0);
    } catch (err) {
      fail(errorText(t, err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="docs-source-picker">
      {parts && part ? (
        <>
          <select aria-label={t("docs.pickSections") + " " + path} value={index} disabled={disabled}
            onChange={event => choose(Number(event.target.value))}>
            {parts.map((item, i) => <option key={i} value={i}>
              {item.line ? "L" + item.line + " · " + item.text.slice(0, 60) : t("docs.full")}
            </option>)}
          </select>
          <details><summary>{path} · {part.line ? "L" + part.line : t("docs.full")}</summary><pre>{part.text}</pre></details>
          <Button size="small" disabled={disabled} onClick={() => add(part)}>
            {t(part.line ? "docs.addExcerpt" : "docs.addSource")}
          </Button>
        </>
      ) : <Button size="small" disabled={busy || disabled} onClick={() => void load()}>{t("docs.pickSections")}</Button>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
