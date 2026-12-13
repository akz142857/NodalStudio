import { createContext, useContext } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
  canTask: boolean;
  session?: Session;
  register: (session?: Session) => void;
  offer?: DocOffer;
  forward: (offer: DocOffer) => boolean;
  clear: (id: string) => void;
  updateDocument?: (input: DocUpdate) => void;
  openCode: () => void;
  openDocs: (source?: TaskSource) => void;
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
): Promise<DocSource> {
  const root = session.root;
  if (!root || session.busy) throw new Error("changed");
  const epoch = epochs.get(pair(root.key, repo)) ?? 0;
  const section = typeof selection === "object" ? selection : undefined;
  const file = section ?? (await capture(session, [path], typeof selection === "string" ? selection : undefined))[0];
  if (section) {
    if (section.path !== path) throw new Error("changed");
    await checkSources(session, root, [file]);
  }
  if (root !== session.root || !file.text.trim()) throw new Error("changed");
  if (file.text.length > DOCS_CONTEXT_LIMIT) throw new Error("limit");
  return { ...file, id: crypto.randomUUID(), repo, folder: root.key, rootId: root.id, epoch, line: file.line ?? line };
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
  const title =
    lines
      .find((l) => /^#{1,6}\s+/.test(l))
      ?.replace(/^#+\s+/, "")
      .trim() ?? "";
  const criteria: string[] = [];
  const body: string[] = [];
  let accepting = false;
  let appendix = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#+\s/.test(line)) {
      appendix = /^#+\s*(?:附录|appendix|private notes)(?:\s|[:：]|$)/i.test(line);
      accepting = /^#+\s*(?:验收(?:条件|标准|要求)|acceptance criteria)\s*[:：]?$/i.test(line);
      continue;
    }
    if (appendix) continue;
    const item = /^[-*+]\s+(?:\[[ xX]\]\s*)?(.+)/.exec(line);
    if (item && accepting) criteria.push(item[1]);
    else if (/^[-*+]\s+\[[ xX]\]/.test(line)) continue;
    else if (line && !accepting) body.push(line);
  }
  // Full documents can include private appendices. Only suggest the first short goal.
  const goal = source.selection ? body.join("\n") : body[0]?.length <= 300 ? body[0] : "";
  return { title: title || goal.split("\n")[0]?.slice(0, 80) || "", goal, criteria: criteria.join("\n") };
}
