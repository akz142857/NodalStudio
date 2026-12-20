import { createContext, useContext } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CodeProjectLibrary } from "../../platform/code-review";
import { docs, type TaskSource, type LinkChange } from "../../platform/docs";
import type { Session } from "./session";
import { DOCS_CONTEXT_LIMIT, capture, checkSources, type Source } from "./sources";

export interface DocSource extends Source {
  id: string;
  rootId: string;
  folder: string;
  repo: string;
  epoch: number;
}
export interface DocOffer {
  source: DocSource;
  kind: "task" | "chat";
  draft?: { message: string; conversation?: import("../../platform/local-agent-sessions").LocalAgentSession };
}
export interface DocTaskReturnTarget {
  repo: string;
  taskId: string;
  revision: number;
  title?: string;
}
export interface DocUpdate {
  text: string;
  findRelated?: string;
  returnToTask?: () => void;
  evidence?: {
    repo: string;
    task: string;
    revision: number;
    fingerprint: string;
    summary: string;
    check: () => Promise<void>;
  };
}
export const DocsContext = createContext<{
  repo?: string;
  project?: string;
  projectRoot?: string;
  savedProjectId?: string | null;
  library?: Pick<CodeProjectLibrary, "list" | "open">;
  canTask: boolean;
  session?: Session;
  register: (session?: Session) => void;
  offer?: DocOffer;
  forward: (offer: DocOffer) => boolean;
  clear: (id: string) => void;
  updateDocument?: (input: DocUpdate) => void;
  openCode: () => void;
  openDocs: (source?: TaskSource, returnTo?: DocTaskReturnTarget) => void;
  returnTask?: DocTaskReturnTarget;
  returnToTask?: (target: DocTaskReturnTarget) => void;
  locate?: TaskSource;
  located: () => void;
} | null>(null);

const linksKey = ["docs-local-links"];
// Invalidates even one-off attachments on unlink, including after a re-link.
const epochs = new Map<string, number>();
const pair = (folder: string, repo: string) => JSON.stringify([folder, repo]);
export function useDocLinks(enabled = true) {
  const bridge = useContext(DocsContext);
  const client = useQueryClient();
  const query = useQuery({
    queryKey: linksKey,
    queryFn: () => docs.links(),
    enabled: !!bridge && enabled,
    networkMode: "always",
    retry: false,
    staleTime: Infinity,
  });
  const mutation = useMutation({
    mutationFn: async (change: LinkChange) => {
      await client.cancelQueries({ queryKey: linksKey });
      const links = await docs.links(change);
      if (change.kind === "unlink") {
        const key = pair(change.folder, change.repo);
        epochs.set(key, (epochs.get(key) ?? 0) + 1);
      }
      client.setQueryData(linksKey, links);
    },
    networkMode: "always",
    scope: { id: "docs-local-links" },
  });
  return { data: query.data, update: mutation.mutateAsync, pending: mutation.isPending };
}

export async function snapshotDoc(
  session: Session,
  repo: string,
  path: string,
  selection?: string | Source,
  line?: number,
  range?: Source["range"],
): Promise<DocSource> {
  const root = session.root;
  if (!root || session.busy) throw new Error("changed");
  const epoch = epochs.get(pair(root.key, repo)) ?? 0;
  const section = typeof selection === "object" ? selection : undefined;
  const file =
    section ?? (await capture(session, [path], typeof selection === "string" ? selection : undefined))[0];
  if (section) {
    if (section.path !== path) throw new Error("changed");
    await checkSources(session, root, [file]);
  }
  if (root !== session.root || !file.text.trim()) throw new Error("changed");
  if (file.text.length > DOCS_CONTEXT_LIMIT) throw new Error("limit");
  const startLine = file.line ?? line;
  return {
    ...file,
    id: crypto.randomUUID(),
    repo,
    folder: root.key,
    rootId: root.id,
    epoch,
    line: startLine,
    endLine: file.endLine ?? (startLine ? startLine + file.text.replace(/\n$/, "").split("\n").length - 1 : undefined),
    range: file.range ?? range,
  };
}

export function taskLink(
  file: DocSource,
  task: { id: string; revision: number },
  previous?: TaskSource,
): LinkChange {
  const { repo, folder, path, version, line, range, rootId } = file;
  return {
    kind: "bind",
    id: rootId,
    previous,
    source: { repo, folder, path, version, line, range, task: task.id, revision: task.revision },
  };
}

export async function matchesTaskSource(source: TaskSource, disk: { text: string; version: string }) {
  if (source.version !== disk.version) return false;
  if (!source.range) return !source.excerptDigest;
  const { from, to } = source.range;
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to <= from ||
    to > disk.text.length
  )
    return false;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(disk.text.slice(from, to)));
  return (
    Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("") === source.excerptDigest
  );
}

export async function checkDocs(session: Session | undefined, repo: string, files: DocSource[]) {
  const root = session?.root;
  if (!session || !root || session.busy) throw new Error("changed");
  const stale = () =>
    files.some(
      (file) =>
        file.repo !== repo ||
        file.folder !== root.key ||
        file.rootId !== root.id ||
        file.epoch !== (epochs.get(pair(root.key, repo)) ?? 0),
    );
  if (stale()) throw new Error("changed");
  await checkSources(session, root, files);
  if (stale() || session.busy) throw new Error("changed");
}

export function taskFields(source: Pick<DocSource, "text" | "selection">) {
  const lines = source.text.split(/\r?\n/);
  let title = "";
  const criteria: string[] = [];
  const body: string[] = [];
  let accepting = false;
  let appendixDepth = 0;
  for (const raw of lines) {
    const line = raw.trim();
    const heading = /^(#{1,6})\s+(.+)/.exec(line);
    // A nested heading (even "Acceptance criteria") is still inside the private section.
    if (appendixDepth && (!heading || heading[1].length > appendixDepth)) continue;
    if (heading) {
      const name = heading[2].trim();
      appendixDepth = /^(?:附录|私人备注|appendix|private notes)(?:\s|[:：]|$)/i.test(name)
        ? heading[1].length
        : 0;
      accepting = /^(?:验收(?:条件|标准|要求)|acceptance criteria)\s*[:：]?$/i.test(name);
      if (!title && !appendixDepth && !accepting) title = name;
      continue;
    }
    const item = /^[-*+]\s+(?:\[[ xX]\]\s*)?(.+)/.exec(line);
    if (item && accepting) criteria.push(item[1]);
    else if (/^[-*+]\s+\[[ xX]\]/.test(line)) continue;
    else if (line && !accepting) body.push(line);
  }
  // Full documents can include private appendices. Only suggest the first short goal.
  const goal = source.selection ? body.join("\n") : body[0]?.length <= 300 ? body[0] : "";
  return { title: title || goal.split("\n")[0]?.slice(0, 80) || "", goal, criteria: criteria.join("\n") };
}
