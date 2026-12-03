import { createContext, useContext } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { useQuery } from "@tanstack/react-query";
import { normalizeSearchText } from "../graph/snapshot-search-index";
import type { SearchAliasMatch } from "../graph/schema-search";
import { invoke } from "./desktop-invoke";

export interface PersonalAlias extends SearchAliasMatch {
  recordKey: string;
  sourceDisplayName: string;
}

export interface SavePersonalAlias {
  sourceId: string;
  snapshotId: string;
  alias: string;
  tableKey: string;
  enabled: boolean;
  replaceKey?: string;
}

export const aliasQueryKey = (sourceId?: string) => ["personal-search-aliases", sourceId] as const;
const emptyAliases: readonly PersonalAlias[] = [];

export function usePersonalAliases(sourceId: string | undefined, active: boolean, revision?: string) {
  return useQuery({
    queryKey: [...aliasQueryKey(sourceId), revision],
    queryFn: () => invoke<PersonalAlias[]>("list_search_aliases", { sourceId }),
    enabled: active && Boolean(sourceId) && isTauri(),
    networkMode: "always",
    staleTime: 30_000,
    retry: false,
  });
}

export const SearchAliasesContext = createContext<{ sourceId: string; records: readonly PersonalAlias[] } | undefined>(undefined);

export function useAliasesFor(sourceId: string | undefined, active = true) {
  const aliases = useContext(SearchAliasesContext);
  return active && aliases?.sourceId === sourceId ? aliases?.records ?? emptyAliases : emptyAliases;
}

export function savePersonalAlias(input: SavePersonalAlias) {
  if (!isTauri()) return Promise.reject(new Error("Personal aliases require the desktop app."));
  return invoke<PersonalAlias>("save_search_alias", { input });
}

export function deletePersonalAlias(sourceId: string, recordKey: string) {
  if (!isTauri()) return Promise.reject(new Error("Personal aliases require the desktop app."));
  return invoke<void>("delete_search_alias", { sourceId, recordKey });
}

export function copyPersonalAliases(fromSourceId: string, toSourceId: string, snapshotId: string, recordKeys: string[]) {
  if (!isTauri()) return Promise.reject(new Error("Personal aliases require the desktop app."));
  return invoke<number>("copy_search_aliases", { input: { fromSourceId, toSourceId, snapshotId, recordKeys } });
}

function containsAlias(question: string, alias: string) {
  if (!alias) return false;
  if (/^[a-z0-9_ ]+$/.test(alias)) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, "u").test(question);
  }
  return question.includes(alias);
}

export function matchingPersonalAliases(question: string, aliases: readonly PersonalAlias[]) {
  const normalized = normalizeSearchText(question);
  if (!normalized) return [];
  return aliases.flatMap((record) => {
    if (!record.enabled) return [];
    if (containsAlias(normalized, record.normalizedAlias)) return [record];
    if (!record.normalizedAlias.startsWith(normalized)) return [];
    // Remember the exact prefix used for this turn so follow-up briefs redact it too.
    return [{ ...record, normalizedAlias: normalized }];
  });
}

export function redactPersonalAliasText(question: string, aliases: readonly PersonalAlias[], replacement: string) {
  const normalized = normalizeSearchText(question);
  if (!normalized) return question;
  const matches = aliases.filter((record) => containsAlias(normalized, record.normalizedAlias));
  const terms = new Set(matches.map((record) => record.normalizedAlias));
  if (aliases.some((record) => record.enabled && record.normalizedAlias.startsWith(normalized))) terms.add(normalized);
  if (!terms.size) return question;
  const safeReplacement = aliases.some((record) => containsAlias(normalizeSearchText(replacement), record.normalizedAlias)) ? " " : replacement;
  let result = question.normalize("NFKC");
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+");
    const pattern = /^[a-z0-9_ ]+$/.test(term) ? `(?<![a-z0-9_])${escaped}(?![a-z0-9_])` : escaped;
    result = result.replace(new RegExp(pattern, "giu"), () => safeReplacement);
  }
  if (result.trim()) return result;
  return ["[…]", "◌", "…", "◇"].find((placeholder) =>
    aliases.every((record) => !containsAlias(placeholder, record.normalizedAlias))) ?? "�";
}
