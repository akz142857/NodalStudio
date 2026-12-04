import { isTauri } from "@tauri-apps/api/core";
import { useQuery } from "@tanstack/react-query";
import { invoke } from "./desktop-invoke";

export interface CodeTableLink {
  tableKey: string;
  filePath: string;
  terms: string[];
  symbol?: string | null;
}

export const codeTableLinksKey = (projectId?: string, sourceId?: string, snapshotId?: string) =>
  ["code-table-links", projectId ?? "", sourceId ?? "", snapshotId ?? ""] as const;

const emptyCodeTableLinks: readonly CodeTableLink[] = [];

export function useCodeTableLinks(
  projectId: string | undefined,
  sourceId: string | undefined,
  snapshotId: string | undefined,
  enabled = true,
): readonly CodeTableLink[] {
  const active = Boolean(enabled && projectId && sourceId && snapshotId && isTauri());
  const query = useQuery({
    queryKey: codeTableLinksKey(projectId, sourceId, snapshotId),
    queryFn: async () => {
      try {
        const result = await invoke<CodeTableLink[]>("index_code_table_links", {
          input: { projectId, sourceId, snapshotId },
        });
        return Array.isArray(result) ? result : [];
      } catch {
        return [];
      }
    },
    enabled: active,
    staleTime: 60_000,
    retry: false,
    networkMode: "always",
  });
  return active ? (query.data ?? emptyCodeTableLinks) : emptyCodeTableLinks;
}
