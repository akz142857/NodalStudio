import { DialogGrip } from "../../design-system/DialogGrip";
import { useId, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { PROJECT_MEMORY_KINDS, memoryApplies, revokeProjectMemory, saveProjectMemory, type ProjectMemoryEntry, type ProjectMemoryKind } from "../../platform/project-memory";

interface Props {
  projectRoot: string;
  sourceSessionId: string;
  paths: readonly string[];
  entries: readonly ProjectMemoryEntry[];
  onChange: () => Promise<unknown>;
  onDismiss: () => void;
}

export function ProjectMemoryDialog({ projectRoot, sourceSessionId, paths, entries, onChange, onDismiss }: Props) {
  const { t } = useI18n();
  const title = useId();
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<string>();
  const [kind, setKind] = useState<ProjectMemoryKind>("decision");
  const [text, setText] = useState("");
  const [path, setPath] = useState("");
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const matches = entries.filter(entry => `${entry.text} ${entry.scopePath} ${entry.tags}`.toLowerCase().includes(filter.trim().toLowerCase()));

  function edit(entry?: ProjectMemoryEntry) {
    setEditing(entry?.id);
    setKind(entry?.kind ?? "decision");
    setText(entry?.text ?? "");
    setPath(entry?.scopePath ?? "");
    setTags(entry?.tags ?? "");
  }

  async function change(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try { await action(); await onChange(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  return <ModalSurface labelledBy={title} onDismiss={() => { if (!busy) onDismiss(); }}>
    <form className="ds-surface agents-task-dialog agents-task-form" onSubmit={event => {
      event.preventDefault();
      if (!text.trim()) return;
      void change(async () => {
        await saveProjectMemory({ projectRoot, sourceSessionId, kind, text, scopePath: path, tags, supersedesId: editing });
        edit();
      });
    }}>
      <h2 id={title}>{t("taskEvidence.memoryTitle")}</h2>
      <p className="agents-task-meta">{t("agentPipeline.memoryNotice")}</p>
      <p className="agents-task-meta">{t("taskEvidence.memoryDescription")}</p>
      <label className="agents-task-field">{t("taskEvidence.memorySearch")}
        <input value={filter} data-modal-focus onChange={event => setFilter(event.target.value)} />
      </label>
      {matches.map(entry => <section key={entry.id} className="agents-task-disclosure">
        <p>{entry.text}</p>
        <p className="agents-task-meta">{entry.scopePath || t("taskEvidence.memoryWholeProject")} · {t(`taskEvidence.memoryKind.${entry.kind}`)} · {t(`taskEvidence.memoryStatus.${entry.status}`)}{memoryApplies(entry, paths) && ` · ${t("taskEvidence.memoryIncluded")}`}</p>
        <details><summary>{t(entry.sourceAvailable ? "taskEvidence.memorySource" : "taskEvidence.memorySourceMissing")}</summary><code>{entry.sourceSessionId}</code>{entry.tags && <p>{entry.tags}</p>}</details>
        {entry.status === "active" && <div className="agents-task-actions">
          <Button size="small" type="button" variant="ghost" disabled={busy} onClick={() => edit(entry)}>{t("taskEvidence.memoryRevise")}</Button>
          <Button size="small" type="button" variant="ghost" disabled={busy} onClick={() => void change(() => revokeProjectMemory(projectRoot, entry.id))}>{t("taskEvidence.memoryRevoke")}</Button>
        </div>}
      </section>)}
      <label className="agents-task-field">{t("taskEvidence.memoryKindLabel")}
        <select className="ds-select" value={kind} disabled={busy} onChange={event => setKind(event.target.value as ProjectMemoryKind)}>
          {PROJECT_MEMORY_KINDS.map(value => <option key={value} value={value}>{t(`taskEvidence.memoryKind.${value}`)}</option>)}
        </select>
      </label>
      <label className="agents-task-field">{t("taskEvidence.memoryText")}
        <textarea rows={2} required maxLength={280} disabled={busy} value={text} onChange={event => setText(event.target.value)} />
      </label>
      <label className="agents-task-field">{t("taskEvidence.memoryPath")}
        <input value={path} maxLength={160} disabled={busy} onChange={event => setPath(event.target.value)} />
      </label>
      <label className="agents-task-field">{t("taskEvidence.memoryTags")}
        <input value={tags} maxLength={80} disabled={busy} onChange={event => setTags(event.target.value)} />
      </label>
      {error && <p role="alert" className="agents-task-error">{error}</p>}
      <div className="agents-task-actions">
        <Button type="button" variant="ghost" disabled={busy} onClick={onDismiss}>{t("codeReview.cancel")}</Button>
        <Button type="submit" variant="primary" busy={busy} disabled={!text.trim()}>{t(editing ? "taskEvidence.memorySaveRevision" : "taskEvidence.memoryConfirm")}</Button>
      </div>
      <DialogGrip windowKey="project-memory" />
    </form>
  </ModalSurface>;
}
